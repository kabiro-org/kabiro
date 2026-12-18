import { createMemo, createSignal, onSettled, untrack } from "solid-js";
import {
  parseRequirementMarkdown,
  type RequirementContent,
  ticketDocumentInput,
} from "#domain/requirement";
import { type TranslationKey, t } from "../../app/i18n/client";
import { createChangeEffect } from "../../app/realtime/reads";
import type { TicketDocumentSave, TicketDraft } from "../../coding/change/contracts";
import { createDocumentAutosave, type DocumentAutosave } from "../document-draft";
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
  const savedBase =
    retained && !initialProposalID && !retained.proposalEntryId
      ? untrack(() => p.current.documentRevisions).find((r) => r.id === retained.expectedDocumentId)
      : undefined;
  const savedBaseReq = savedBase ? parseRequirement(savedBase) : undefined;
  const unchangedSavedBase = Boolean(
    retained &&
      savedBase &&
      savedBaseReq &&
      retained.title.trim() === savedBase.title &&
      retained.description.trim() === savedBase.description &&
      sameRequirement(retained.requirement, savedBaseReq),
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

  type PreparedTicketSave = {
    snapshot: DraftSnapshot;
    requestBase: {
      expectedVersion: number;
      expectedDocumentId: string | null;
      requirementRevisionId: string | null;
    };
  };

  const autosave: DocumentAutosave<PreparedTicketSave> = createDocumentAutosave<
    PreparedTicketSave,
    TicketDocumentSave | undefined
  >({
    initialPhase: restoreRetained ? "dirty" : "idle",
    delayMs: 650,
    activeKey: () => (ownsEditor() ? ownerTicketID : undefined),
    canSchedule: (): boolean => !proposal() && !autosave.conflict(),
    onBeforeSchedule: () => retainDraft(),
    onDispose: () => {
      disposed = true;
      retainDraft();
    },
    prepare: () => {
      if (autosave.saving() || proposal() || autosave.conflict() || !hasChanges()) return undefined;
      const title = draftTitle().trim();
      if (!title) return { validationError: t("tickets.saveTitleRequired") };
      return {
        snapshot: {
          title,
          description: draftDescription().trim(),
          requirement: currentRequirement(),
        },
        requestBase: {
          expectedVersion: base.version,
          expectedDocumentId: base.documentID,
          requirementRevisionId: base.revisionID,
        },
      };
    },
    persist: (prepared) =>
      p.onSaveDocument({ ...prepared.snapshot, ...prepared.requestBase }, ownerTicketID),
    onSaved: (saved, prepared, { isActive }) => {
      if (!isActive) {
        settleDisposedSave(saved, prepared.requestBase);
        return false;
      }
      if (!saved) {
        const stale =
          base.version !== p.current.ticket.version ||
          base.documentID !== (currentDocument()?.id ?? null);
        if (stale) autosave.markConflict(t("tickets.saveConflictError"));
        else autosave.reset("dirty", t("tickets.saveFailedError"));
        retainDraft();
        return false;
      }
      return settleConfirmedSave(saved, prepared.snapshot);
    },
  });
  const { editing, saving, conflict, saved: savedDocument } = autosave;
  const editorError = () => (saving() ? "" : autosave.error());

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
  const setTitle = (title: string) => setEditedFields({ ...untrack(currentFields), title });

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

  function updateDescription(description: string) {
    const baseFields = untrack(currentFields);
    setEditedFields(
      !p.latestRevision && !proposal()
        ? {
            ...baseFields,
            description,
            body: formatRequirementMarkdown({ ...parsedRequirement(), summary: description }),
          }
        : { ...baseFields, description },
    );
  }

  function updateBody(markdown: string) {
    const wasSeparate = separateSummary();
    autosave.markDirty();
    setEditedFields({
      ...untrack(currentFields),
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

  const scheduleAutosave = () => autosave.schedule();

  if (restoreRetained && !initialProposalID) onSettled(scheduleAutosave);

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
        syncBase(current.version, current.documentID, current.revisionID);
        autosave.reset("idle");
        setEditedFields(undefined);
        return;
      }
      if (untrack(() => saving() || conflict() || (editing() && hasChanges()))) return;
      if (current.version >= base.version)
        syncBase(current.version, current.documentID, current.revisionID);
    },
  );

  const rebaseOnSaved = (nextPhase: "dirty" | "idle") => {
    syncBase(p.current.ticket.version, currentDocument()?.id ?? null, p.latestRevision?.id ?? null);
    autosave.reset(nextPhase);
  };

  function settleConfirmedSave(
    saved: TicketDocumentSave,
    snapshot: { title: string; description: string; requirement: RequirementContent | null },
  ): boolean {
    syncBase(saved.ticketVersion, saved.id, saved.requirementRevisionId);
    if (JSON.stringify(snapshot) !== JSON.stringify(currentSnapshot())) {
      autosave.reset("dirty");
      return true;
    }
    p.drafts.delete(ownerTicketID);
    setEditedFields(undefined);
    autosave.reset("saved");
    return false;
  }

  function settleDisposedSave(
    saved: TicketDocumentSave | undefined,
    req: {
      expectedVersion: number;
      expectedDocumentId: string | null;
      requirementRevisionId: string | null;
    },
  ) {
    const retainedDraft = saved ? p.drafts.get(ownerTicketID) : undefined;
    if (
      saved &&
      retainedDraft &&
      retainedDraft.expectedVersion === req.expectedVersion &&
      retainedDraft.expectedDocumentId === req.expectedDocumentId &&
      retainedDraft.requirementRevisionId === req.requirementRevisionId
    )
      p.drafts.set(ownerTicketID, {
        ...retainedDraft,
        expectedVersion: saved.ticketVersion,
        expectedDocumentId: saved.id,
        requirementRevisionId: saved.requirementRevisionId,
      });
  }

  const saveChanges = () => autosave.save();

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
      const phase = autosave.phase();
      if (phase === "dirty" || phase === "failed" || phase === "idle" || phase === "saved")
        autosave.setError(t("tickets.proposalValidationError"));
      return;
    }
    const wasEditing = editing();
    autosave.markSaving(wasEditing);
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
        if (
          settleConfirmedSave(saved, {
            title: parsed.data.title,
            description: parsed.data.description,
            requirement: parsed.data.requirement,
          })
        )
          scheduleAutosave();
      }
    } finally {
      if (!settled && ownsEditor()) autosave.reset(wasEditing ? "dirty" : "idle");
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
    setTitle,
    description: draftDescription,
    summary: draftSummary,
    bodyMarkdown: draftBody,
    updateBody,
    updateDescription,
    retainDraft,
    scheduleAutosave,
    keepMyDraft: () => {
      rebaseOnSaved("dirty");
      queueMicrotask(() => void saveChanges());
    },
    useSavedVersion: () => {
      rebaseOnSaved("idle");
      p.drafts.delete(ownerTicketID);
      setEditedFields(undefined);
    },
    beginEditing: () => autosave.markDirty(),
    saveChanges,
    confirmProposal,
    restoreRevision: async (revision: RequirementRevisionView) => {
      if (!ownsEditor() || !canEditSpecification()) return;
      autosave.cancel();
      const description = revision.description ?? p.current.ticket.description;
      autosave.markDirty();
      setEditedFields({
        title: revision.title ?? p.current.ticket.title,
        description,
        body: formatRequirementMarkdown(
          parseRequirement(revision) ?? {
            summary: description,
            acceptanceCriteria: [],
            nonGoals: [],
          },
        ),
      });
      await Promise.resolve();
      if (ownsEditor()) await saveChanges();
    },
  };
}

export type TicketDraftController = ReturnType<typeof createTicketDraft>;

function formatListSection(heading: string, prefix: string, items: readonly string[]): string {
  const clean = items.map((i) => i.trim()).filter(Boolean);
  if (!clean.length) return "";
  return `${heading}\n\n${clean
    .map((item) =>
      item
        .replace(/\r\n?/g, "\n")
        .split("\n")
        .map((line, idx) => (idx === 0 ? `${prefix}${line}` : `  ${line}`))
        .join("\n"),
    )
    .join("\n")}`;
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
  const { ticket } = workspace.current;
  const { change } = workspace;
  const lifecycle = ticketLifecycleSnapshot(workspace);
  if (lifecycle.trashed || lifecycle.converted || lifecycle.cancelled) return undefined;
  if (lifecycle.delivered)
    return WORKFLOW_STEPS.map((step, i) => ({
      ...step,
      state: i === WORKFLOW_STEPS.length - 1 ? "current" : "done",
      complete: true,
    }));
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
