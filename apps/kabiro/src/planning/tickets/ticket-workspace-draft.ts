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

export type DraftSaveState =
  | { kind: "pristine"; saved: boolean; error?: string | undefined }
  | { kind: "dirty"; error?: string | undefined }
  | { kind: "saving"; wasEditing: boolean }
  | { kind: "conflict"; error: string };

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
  const restoreRetained = Boolean(
    retained &&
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
  const saveState = (): DraftSaveState => {
    const s = saveStatus.status();
    if (s.phase === "saving") return { kind: "saving", wasEditing: Boolean(s.wasEditing) };
    if (s.phase === "conflict") return { kind: "conflict", error: s.error };
    if (s.phase === "dirty" || s.phase === "failed")
      return { kind: "dirty", ...(s.error ? { error: s.error } : {}) };
    return { kind: "pristine", saved: s.phase === "saved", ...(s.error ? { error: s.error } : {}) };
  };
  const setSaveState = (next: DraftSaveState | ((prev: DraftSaveState) => DraftSaveState)) => {
    const value = typeof next === "function" ? next(saveState()) : next;
    if (value.kind === "saving") saveStatus.markSaving(value.wasEditing);
    else if (value.kind === "conflict") saveStatus.markConflict(value.error);
    else if (value.kind === "dirty") saveStatus.reset("dirty", value.error ?? "");
    else saveStatus.reset(value.saved ? "saved" : "idle", value.error ?? "");
  };
  const editing = saveStatus.editing;
  const saving = saveStatus.saving;
  const conflict = saveStatus.conflict;
  const savedDocument = saveStatus.saved;
  const editorError = () => (saveStatus.saving() ? "" : saveStatus.error());

  const [draftTitle, setDraftTitle] = createSignal(initial.title);
  const [draftDescription, setDraftDescription] = createSignal(initial.description);
  const [draftBody, setDraftBody] = createSignal(formatRequirementMarkdown(initial.requirement));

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
    setDraftTitle(source.title);
    setDraftDescription(source.description);
    if (
      preserveEquivalentMarkdown &&
      sameRequirement(
        parseRequirementMarkdown(untrack(draftBody), { includeStandaloneCheckboxes: false }),
        source.requirement,
      )
    )
      return;
    setDraftBody(formatRequirementMarkdown(source.requirement));
  }

  function updateDescription(description: string) {
    setDraftDescription(description);
    if (!p.latestRevision && !proposal())
      setDraftBody(formatRequirementMarkdown({ ...parsedRequirement(), summary: description }));
  }

  function updateBody(markdown: string) {
    const wasSeparate = separateSummary();
    beginEditing();
    setDraftBody(markdown);
    if (!wasSeparate)
      setDraftDescription(
        parseRequirementMarkdown(markdown, { includeStandaloneCheckboxes: false }).summary,
      );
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
        setSaveState({ kind: "pristine", saved: false });
        applyDraftFields(current.source);
        return;
      }
      if (untrack(() => saving() || conflict() || (editing() && hasChanges()))) return;
      if (current.version >= base.version) {
        syncBase(current.version, current.documentID, current.revisionID);
        applyDraftFields(current.source, true);
      }
    },
  );

  const rebaseOnSaved = (next: DraftSaveState) => {
    syncBase(p.current.ticket.version, currentDocument()?.id ?? null, p.latestRevision?.id ?? null);
    setSaveState(next);
  };

  function beginEditing() {
    setSaveState((prev) =>
      prev.kind === "conflict"
        ? prev
        : prev.kind === "saving"
          ? { kind: "saving", wasEditing: true }
          : { kind: "dirty" },
    );
  }

  function settleConfirmedSave(
    saved: TicketDocumentSave,
    snapshot: { title: string; description: string; requirement: RequirementContent | null },
  ) {
    syncBase(saved.ticketVersion, saved.id, saved.requirementRevisionId);
    if (JSON.stringify(snapshot) !== JSON.stringify(currentSnapshot())) {
      setSaveState({ kind: "dirty" });
      scheduleAutosave();
      return;
    }
    p.drafts.delete(ownerTicketID);
    setSaveState({ kind: "pristine", saved: true });
  }

  async function saveChanges() {
    if (!ownsEditor() || saving() || proposal() || conflict() || !hasChanges()) return;
    const title = draftTitle().trim();
    if (!title) {
      setSaveState({ kind: "dirty", error: t("tickets.saveTitleRequired") });
      return;
    }
    const snapshot: DraftSnapshot = {
      title,
      description: draftDescription().trim(),
      requirement: currentRequirement(),
    };
    const wasEditing = editing();
    setSaveState({ kind: "saving", wasEditing });
    let saved: TicketDocumentSave | undefined;
    try {
      saved = await p.onSaveDocument(
        {
          ...snapshot,
          expectedVersion: base.version,
          expectedDocumentId: base.documentID,
          requirementRevisionId: base.revisionID,
        },
        ownerTicketID,
      );
    } catch (cause) {
      if (ownsEditor())
        setSaveState(wasEditing ? { kind: "dirty" } : { kind: "pristine", saved: false });
      throw cause;
    }
    if (!ownsEditor()) return;
    if (!saved) {
      const stale =
        base.version !== p.current.ticket.version ||
        base.documentID !== (currentDocument()?.id ?? null);
      setSaveState(
        stale
          ? { kind: "conflict", error: t("tickets.saveConflictError") }
          : { kind: "dirty", error: t("tickets.saveFailedError") },
      );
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
      const error = t("tickets.proposalValidationError");
      setSaveState((prev) =>
        prev.kind === "dirty"
          ? { kind: "dirty", error }
          : prev.kind === "pristine"
            ? { kind: "pristine", saved: prev.saved, error }
            : prev,
      );
      return;
    }
    const wasEditing = editing();
    setSaveState({ kind: "saving", wasEditing });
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
      if (!settled && ownsEditor())
        setSaveState(wasEditing ? { kind: "dirty" } : { kind: "pristine", saved: false });
    }
  }

  return {
    ownsEditor,
    saveState,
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
      rebaseOnSaved({ kind: "dirty" });
      flush();
      void saveChanges();
    },
    useSavedVersion: () => {
      autosave.cancel();
      rebaseOnSaved({ kind: "pristine", saved: false });
      p.drafts.delete(ownerTicketID);
      applyDraftFields(draftSource());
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
