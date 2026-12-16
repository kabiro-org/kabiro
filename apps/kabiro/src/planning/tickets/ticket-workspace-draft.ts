import { createMemo, createSignal, flush, onCleanup, onSettled, untrack } from "solid-js";
import {
  parseRequirementMarkdown,
  type RequirementContent,
  ticketDocumentInput,
} from "#domain/requirement";
import { type TranslationKey, t } from "../../app/i18n/client";
import { createChangeEffect } from "../../app/realtime/reads";
import type { TicketDocumentSave, TicketDraft } from "../../coding/change/contracts";
import { createDocumentSaveStatus } from "../document-draft";
import { ticketLifecycleSnapshot } from "./ticket-section-state";
import {
  canEditTicketSpecification,
  normalizedRequirement,
  parseRequirement,
  type RequirementRevisionView,
  sameRequirement,
  type TicketWorkspaceProps,
} from "./ticket-workspace-types";

export { parseRequirementMarkdown };

type DraftSnapshot = { title: string; description: string; requirement: RequirementContent };

const isDraftDirtyAgainst = (draft: TicketDraft, source: DraftSnapshot) =>
  draft.title.trim() !== source.title ||
  draft.description.trim() !== source.description ||
  !sameRequirement(draft.requirement, source.requirement);

function isUnchangedSavedBaseDraft(
  draft: TicketDraft | undefined,
  documents: TicketWorkspaceProps["current"]["documentRevisions"],
  proposalID: string | undefined,
): boolean {
  if (!draft || proposalID || draft.proposalEntryId) return false;
  const savedBase = documents.find((revision) => revision.id === draft.expectedDocumentId);
  const savedRequirement = savedBase ? parseRequirement(savedBase) : undefined;
  return Boolean(
    savedBase &&
      savedRequirement &&
      draft.title.trim() === savedBase.title &&
      draft.description.trim() === savedBase.description &&
      sameRequirement(draft.requirement, savedRequirement),
  );
}

export function createTicketDraft(options: { props: TicketWorkspaceProps }) {
  const p = options.props;
  const ownerTicketID = untrack(() => p.current.ticket.id);
  let disposed = false;

  const ownsEditor = () => !disposed && p.current.ticket.id === ownerTicketID;
  const canEditSpecification = () => canEditTicketSpecification(p.current.ticket);
  const proposal = () =>
    p.current.proposal?.base.version === p.current.ticket.version ? p.current.proposal : undefined;
  const currentDocument = () => p.current.documentRevisions[0];
  const originalRequirement = (): RequirementContent => {
    const doc = currentDocument();
    return (
      (doc ? parseRequirement(doc) : p.latestRequirement) ?? {
        summary: p.current.ticket.description,
        acceptanceCriteria: [],
        nonGoals: [],
      }
    );
  };
  const draftSource = (): DraftSnapshot => {
    const active = proposal();
    return {
      title: active?.ticket.title ?? p.current.ticket.title,
      description: active?.ticket.description ?? p.current.ticket.description,
      requirement: active?.requirement ?? originalRequirement(),
    };
  };

  const initialSource = untrack(draftSource);
  const initialProposalID = untrack(() => proposal()?.id);
  const retained = untrack(() => p.drafts.get(ownerTicketID));
  const unchangedSavedBase = isUnchangedSavedBaseDraft(
    retained,
    untrack(() => p.current.documentRevisions),
    initialProposalID,
  );
  const restoreRetained = Boolean(
    retained &&
      !unchangedSavedBase &&
      retained.proposalEntryId === initialProposalID &&
      isDraftDirtyAgainst(retained, initialSource),
  );
  if (retained && !restoreRetained) p.drafts.delete(ownerTicketID);

  const initial = restoreRetained && retained ? retained : initialSource;
  const base = {
    version:
      (restoreRetained ? retained?.expectedVersion : undefined) ??
      untrack(() => p.current.ticket.version),
    documentID:
      restoreRetained && retained?.expectedDocumentId !== undefined
        ? retained.expectedDocumentId
        : untrack(() => currentDocument()?.id ?? null),
    revisionID:
      restoreRetained && retained?.requirementRevisionId !== undefined
        ? retained.requirementRevisionId
        : untrack(() => p.latestRevision?.id ?? null),
  };

  const syncBase = (version: number, documentID: string | null, revisionID: string | null) => {
    base.version = version;
    base.documentID = documentID;
    base.revisionID = revisionID;
  };

  const saveStatus = createDocumentSaveStatus({
    initialPhase: restoreRetained ? "dirty" : "idle",
    delayMs: 650,
    onAutosave: () => saveChanges(),
  });
  const autosave = saveStatus.timer;
  const editing = saveStatus.editing;
  const saving = saveStatus.saving;
  const conflict = saveStatus.conflict;
  const savedDocument = saveStatus.saved;
  const editorError = () => (saveStatus.saving() ? "" : saveStatus.error());

  // Keep user edits in a plain override signal and derive untouched fields directly from
  // draftSource() so fresh hydration commits in the same flush (zero effect relay tear)
  // and works identically under both browser and server Solid runtimes.
  type DraftFields = { title: string; description: string; body: string };
  const [editedFields, setEditedFields] = createSignal<DraftFields | undefined>(
    restoreRetained
      ? {
          title: initial.title,
          description: initial.description,
          body: formatRequirementMarkdown(initial.requirement),
        }
      : undefined,
  );
  const hydratedFields = createMemo<DraftFields>((previous) => {
    const source = draftSource();
    if (previous && p.current.ticket.version < base.version) return previous;
    const body =
      previous &&
      sameRequirement(
        parseRequirementMarkdown(previous.body, { includeStandaloneCheckboxes: false }),
        source.requirement,
      )
        ? previous.body
        : formatRequirementMarkdown(source.requirement);
    return { title: source.title, description: source.description, body };
  });
  const currentFields = () => editedFields() ?? hydratedFields();
  const draftTitle = () => currentFields().title;
  const draftDescription = () => currentFields().description;
  const draftBody = () => currentFields().body;
  const setDraftTitle = (title: string) => setEditedFields({ ...untrack(currentFields), title });
  const setDraftDescription = (description: string) =>
    setEditedFields({ ...untrack(currentFields), description });

  const parsedRequirement = createMemo(() =>
    parseRequirementMarkdown(draftBody(), { includeStandaloneCheckboxes: false }),
  );
  const draftSummary = () => parsedRequirement().summary;
  const separateSummary = () =>
    Boolean((p.latestRevision || proposal()) && draftSummary() !== draftDescription());
  const currentRequirement = (): RequirementContent => normalizedRequirement(parsedRequirement());
  const currentSnapshot = (): DraftSnapshot => ({
    title: draftTitle().trim(),
    description: draftDescription().trim(),
    requirement: currentRequirement(),
  });
  const hasChanges = () =>
    draftTitle().trim() !== p.current.ticket.title ||
    draftDescription().trim() !== p.current.ticket.description ||
    (canEditSpecification() && !sameRequirement(currentRequirement(), originalRequirement()));

  function applyDraftFields(source: DraftSnapshot, preserveEquivalentMarkdown = false) {
    const prevBody = untrack(draftBody);
    const body =
      preserveEquivalentMarkdown &&
      sameRequirement(
        parseRequirementMarkdown(prevBody, { includeStandaloneCheckboxes: false }),
        source.requirement,
      )
        ? prevBody
        : formatRequirementMarkdown(source.requirement);
    setEditedFields({ title: source.title, description: source.description, body });
  }

  function updateDescription(description: string) {
    const baseFields = untrack(currentFields);
    if (!p.latestRevision && !proposal()) {
      setEditedFields({
        ...baseFields,
        description,
        body: formatRequirementMarkdown({ ...parsedRequirement(), summary: description }),
      });
    } else {
      setEditedFields({ ...baseFields, description });
    }
  }

  function updateBody(markdown: string) {
    const wasSeparate = separateSummary();
    beginEditing();
    const baseFields = untrack(currentFields);
    setEditedFields({
      ...baseFields,
      body: markdown,
      ...(!wasSeparate
        ? {
            description: parseRequirementMarkdown(markdown, {
              includeStandaloneCheckboxes: false,
            }).summary,
          }
        : {}),
    });
  }

  function retainDraft() {
    if (editing()) {
      p.drafts.set(ownerTicketID, {
        title: draftTitle(),
        description: draftDescription(),
        expectedVersion: base.version,
        expectedDocumentId: base.documentID,
        requirementRevisionId: base.revisionID,
        ...(proposal() ? { proposalEntryId: proposal()?.id } : {}),
        requirement: parsedRequirement(),
      });
    } else p.drafts.delete(ownerTicketID);
  }

  function scheduleAutosave() {
    if (!ownsEditor()) return;
    retainDraft();
    autosave.cancel();
    if (!proposal() && !conflict()) autosave.schedule();
  }

  if (restoreRetained && !initialProposalID) onSettled(scheduleAutosave);

  onCleanup(() => {
    disposed = true;
    autosave.cancel();
    retainDraft();
  });

  createChangeEffect(
    () => ({
      version: p.current.ticket.version,
      documentID: currentDocument()?.id ?? null,
      revisionID: p.latestRevision?.id ?? null,
      proposalID: proposal()?.id,
      source: draftSource(),
    }),
    (current, previous) => {
      if (!previous) return;
      if (current.proposalID !== previous.proposalID) {
        const stored = p.drafts.get(ownerTicketID);
        if (stored?.proposalEntryId === current.proposalID) return;
        if (untrack(editing) && !current.proposalID) return;
        autosave.cancel();
        syncBase(current.version, current.documentID, current.revisionID);
        saveStatus.reset("idle");
        setEditedFields(undefined);
        return;
      }
      if (untrack(() => saving() || conflict() || (editing() && hasChanges()))) return;
      if (current.version >= base.version) {
        syncBase(current.version, current.documentID, current.revisionID);
      }
    },
  );

  const rebaseOnSaved = (nextPhase: "dirty" | "idle") => {
    syncBase(p.current.ticket.version, currentDocument()?.id ?? null, p.latestRevision?.id ?? null);
    saveStatus.reset(nextPhase);
  };

  const beginEditing = () => saveStatus.markDirty();

  function settleConfirmedSave(
    saved: TicketDocumentSave,
    snapshot: { title: string; description: string; requirement: RequirementContent | null },
  ) {
    syncBase(saved.ticketVersion, saved.id, saved.requirementRevisionId);
    if (JSON.stringify(snapshot) !== JSON.stringify(currentSnapshot())) {
      saveStatus.reset("dirty");
      scheduleAutosave();
      return;
    }
    p.drafts.delete(ownerTicketID);
    setEditedFields(undefined);
    saveStatus.reset("saved");
  }

  function settleDisposedSave(
    saved: TicketDocumentSave | undefined,
    requestBase: {
      expectedVersion: number;
      expectedDocumentId: string | null;
      requirementRevisionId: string | null;
    },
  ) {
    const retainedDraft = saved ? p.drafts.get(ownerTicketID) : undefined;
    if (
      !saved ||
      !retainedDraft ||
      retainedDraft.expectedVersion !== requestBase.expectedVersion ||
      retainedDraft.expectedDocumentId !== requestBase.expectedDocumentId ||
      retainedDraft.requirementRevisionId !== requestBase.requirementRevisionId
    )
      return;
    p.drafts.set(ownerTicketID, {
      ...retainedDraft,
      expectedVersion: saved.ticketVersion,
      expectedDocumentId: saved.id,
      requirementRevisionId: saved.requirementRevisionId,
    });
  }

  async function saveChanges() {
    if (!ownsEditor() || saving() || proposal() || conflict() || !hasChanges()) return;
    autosave.cancel();
    const title = draftTitle().trim();
    if (!title) {
      saveStatus.reset("dirty", t("tickets.saveTitleRequired"));
      return;
    }
    const snapshot: DraftSnapshot = {
      title,
      description: draftDescription().trim(),
      requirement: currentRequirement(),
    };
    const wasEditing = editing();
    const requestBase = {
      expectedVersion: base.version,
      expectedDocumentId: base.documentID,
      requirementRevisionId: base.revisionID,
    };
    saveStatus.markSaving(wasEditing);
    let saved: TicketDocumentSave | undefined;
    try {
      saved = await p.onSaveDocument({ ...snapshot, ...requestBase }, ownerTicketID);
    } catch (cause) {
      if (ownsEditor()) saveStatus.reset(wasEditing ? "dirty" : "idle");
      throw cause;
    }
    if (!ownsEditor()) {
      settleDisposedSave(saved, requestBase);
      return;
    }
    if (!saved) {
      const stale =
        base.version !== p.current.ticket.version ||
        base.documentID !== (currentDocument()?.id ?? null);
      if (stale) saveStatus.markConflict(t("tickets.saveConflictError"));
      else saveStatus.reset("dirty", t("tickets.saveFailedError"));
      retainDraft();
      return;
    }
    settleConfirmedSave(saved, snapshot);
  }

  async function confirmProposal() {
    if (!ownsEditor()) return;
    autosave.cancel();
    const parsed = ticketDocumentInput.safeParse({
      commandId: crypto.randomUUID(),
      expectedVersion: proposal()?.base.version,
      expectedDocumentId: proposal()?.base.documentId,
      requirementRevisionId: proposal()?.base.revisionId,
      title: draftTitle().trim(),
      description: draftDescription().trim(),
      requirement: currentRequirement(),
    });
    if (!parsed.success) {
      const phase = saveStatus.phase();
      if (phase === "dirty" || phase === "failed" || phase === "idle" || phase === "saved") {
        saveStatus.setError(t("tickets.proposalValidationError"));
      }
      return;
    }
    const wasEditing = editing();
    saveStatus.markSaving(wasEditing);
    let settled = false;
    try {
      const saved = await p.onConfirmRequirements(
        {
          title: parsed.data.title,
          description: parsed.data.description,
          requirement: currentRequirement(),
        },
        ownerTicketID,
      );
      if (saved && ownsEditor()) {
        settled = true;
        settleConfirmedSave(saved, {
          title: parsed.data.title,
          description: parsed.data.description,
          requirement: parsed.data.requirement,
        });
      }
    } finally {
      if (!settled && ownsEditor()) saveStatus.reset(wasEditing ? "dirty" : "idle");
    }
  }

  return {
    ownsEditor,
    editing,
    editorError,
    conflict,
    saving,
    savedDocument,
    proposal,
    currentDocument,
    separateSummary,
    hasChanges,
    title: draftTitle,
    setTitle: setDraftTitle,
    description: draftDescription,
    setDescription: setDraftDescription,
    summary: draftSummary,
    bodyMarkdown: draftBody,
    updateBody,
    updateDescription,
    retainDraft,
    scheduleAutosave,
    keepMyDraft: () => {
      rebaseOnSaved("dirty");
      flush();
      void saveChanges();
    },
    useSavedVersion: () => {
      autosave.cancel();
      rebaseOnSaved("idle");
      p.drafts.delete(ownerTicketID);
      setEditedFields(undefined);
    },
    beginEditing,
    saveChanges,
    confirmProposal,
    restoreRevision: async (revision: RequirementRevisionView) => {
      if (!ownsEditor() || !canEditSpecification()) return;
      autosave.cancel();
      const description = revision.description ?? p.current.ticket.description;
      beginEditing();
      applyDraftFields({
        title: revision.title ?? p.current.ticket.title,
        description,
        requirement: parseRequirement(revision) ?? {
          summary: description,
          acceptanceCriteria: [],
          nonGoals: [],
        },
      });
      flush();
      if (ownsEditor()) await saveChanges();
    },
  };
}

export type TicketDraftController = ReturnType<typeof createTicketDraft>;

function formatListSection(heading: string, prefix: string, items: readonly string[]): string {
  const clean = items.map((i) => i.trim()).filter(Boolean);
  if (!clean.length) return "";
  const formatted = clean.map((item) =>
    item
      .replace(/\r\n?/g, "\n")
      .split("\n")
      .map((line, idx) => (idx === 0 ? `${prefix}${line}` : `  ${line}`))
      .join("\n"),
  );
  return `${heading}\n\n${formatted.join("\n")}`;
}

export const formatRequirementMarkdown = (requirement: RequirementContent): string =>
  [
    requirement.summary.trim(),
    formatListSection("## Acceptance criteria", "- [ ] ", requirement.acceptanceCriteria),
    formatListSection("## Out of scope", "- ", requirement.nonGoals),
  ]
    .filter(Boolean)
    .join("\n\n");

type WorkflowStep = {
  id: "ideas" | "requirements" | "implementation" | "review" | "delivered";
  labelKey: TranslationKey;
  state: "done" | "current" | "upcoming";
  complete?: boolean;
};

const WORKFLOW_STEPS = [
  { id: "ideas", labelKey: "common.ideas" },
  { id: "requirements", labelKey: "common.specs" },
  { id: "implementation", labelKey: "common.building" },
  { id: "review", labelKey: "common.review" },
  { id: "delivered", labelKey: "common.published" },
] as const satisfies ReadonlyArray<{ id: WorkflowStep["id"]; labelKey: TranslationKey }>;

export function resolveTicketWorkflowSteps(options: {
  workspace: TicketWorkspaceProps;
  implementationBusy: boolean;
}): readonly WorkflowStep[] | undefined {
  const { workspace, implementationBusy } = options;
  const ticket = workspace.current.ticket;
  const change = workspace.change;
  const lifecycle = ticketLifecycleSnapshot(workspace);
  if (lifecycle.trashed || lifecycle.converted || lifecycle.cancelled) return undefined;
  if (lifecycle.delivered) {
    return WORKFLOW_STEPS.map((step, i) => ({
      ...step,
      state: i === WORKFLOW_STEPS.length - 1 ? "current" : "done",
      complete: true,
    }));
  }
  const currentIndex =
    change?.state === "delivering"
      ? 4
      : change
        ? implementationBusy ||
          lifecycle.correctionActive ||
          change.implementationState !== "committed"
          ? 2
          : 3
        : ticket.state === "in-progress"
          ? 2
          : ticket.state === "ready" || workspace.latestRevision || workspace.current.proposal
            ? 1
            : 0;
  return WORKFLOW_STEPS.map((step, i) => ({
    ...step,
    state: i < currentIndex ? "done" : i === currentIndex ? "current" : "upcoming",
  }));
}
