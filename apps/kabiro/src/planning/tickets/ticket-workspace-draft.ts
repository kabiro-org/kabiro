import { createMemo, createSignal, onCleanup, onSettled, untrack } from "solid-js";
import { type RequirementContent, ticketDocumentInput } from "#domain/requirement";
import { type TranslationKey, t } from "../../app/i18n/client";
import { createChangeEffect } from "../../app/realtime/reads";
import type { TicketDocumentSave, TicketDraft } from "../../coding/change/contracts";
import {
  canEditTicketSpecification,
  createDraftBlock,
  type DraftBlock,
  normalizedRequirement,
  parseRequirement,
  type RequirementRevisionView,
  sameRequirement,
  type TicketWorkspaceProps,
} from "./ticket-workspace-types";

export type DraftSaveState =
  | { kind: "pristine"; saved: boolean; error?: string | undefined }
  | { kind: "dirty"; error?: string | undefined }
  | { kind: "saving"; wasEditing: boolean }
  | { kind: "conflict"; error: string };

type DraftSnapshot = {
  title: string;
  description: string;
  requirement: RequirementContent;
};

function isDraftDirtyAgainst(draft: TicketDraft, source: DraftSnapshot): boolean {
  return (
    draft.title.trim() !== source.title ||
    draft.description.trim() !== source.description ||
    !sameRequirement(draft.requirement, source.requirement)
  );
}

export function createTicketDraft(options: { props: TicketWorkspaceProps }) {
  const ownerTicketID = untrack(() => options.props.current.ticket.id);
  let disposed = false;
  let autosaveTimer: ReturnType<typeof setTimeout> | undefined;

  const ownsEditor = () => !disposed && options.props.current.ticket.id === ownerTicketID;
  const canEditSpecification = () => canEditTicketSpecification(options.props.current.ticket);
  const proposal = () =>
    options.props.current.proposal?.base.version === options.props.current.ticket.version
      ? options.props.current.proposal
      : undefined;
  const currentDocument = () => options.props.current.documentRevisions[0];
  const originalRequirement = (): RequirementContent => {
    const document = currentDocument();
    return (
      (document ? parseRequirement(document) : options.props.latestRequirement) ?? {
        summary: options.props.current.ticket.description,
        acceptanceCriteria: [],
        nonGoals: [],
      }
    );
  };
  const draftSource = (): DraftSnapshot => {
    const activeProposal = proposal();
    return {
      title: activeProposal?.ticket.title ?? options.props.current.ticket.title,
      description: activeProposal?.ticket.description ?? options.props.current.ticket.description,
      requirement: activeProposal?.requirement ?? originalRequirement(),
    };
  };

  const initialSource = untrack(draftSource);
  const initialProposalID = untrack(() => proposal()?.id);
  const retained = untrack(() => options.props.drafts.get(ownerTicketID));
  const restoreRetained = Boolean(
    retained &&
      retained.proposalEntryId === initialProposalID &&
      isDraftDirtyAgainst(retained, initialSource),
  );
  if (retained && !restoreRetained) options.props.drafts.delete(ownerTicketID);

  const initial = restoreRetained && retained ? retained : initialSource;
  const base = {
    version:
      (restoreRetained ? retained?.expectedVersion : undefined) ??
      untrack(() => options.props.current.ticket.version),
    documentID:
      restoreRetained && retained?.expectedDocumentId !== undefined
        ? retained.expectedDocumentId
        : untrack(() => currentDocument()?.id ?? null),
    revisionID:
      restoreRetained && retained?.requirementRevisionId !== undefined
        ? retained.requirementRevisionId
        : untrack(() => options.props.latestRevision?.id ?? null),
  };

  function syncBase(version: number, documentID: string | null, revisionID: string | null) {
    base.version = version;
    base.documentID = documentID;
    base.revisionID = revisionID;
  }

  const [saveState, setSaveState] = createSignal<DraftSaveState>(
    restoreRetained ? { kind: "dirty" } : { kind: "pristine", saved: false },
  );
  const editing = () => {
    const state = saveState();
    return (
      state.kind === "dirty" ||
      state.kind === "conflict" ||
      (state.kind === "saving" && state.wasEditing)
    );
  };
  const saving = () => saveState().kind === "saving";
  const conflict = () => saveState().kind === "conflict";
  const savedDocument = () => {
    const state = saveState();
    return state.kind === "pristine" && state.saved;
  };
  const editorError = () => {
    const state = saveState();
    return state.kind === "saving" ? "" : (state.error ?? "");
  };

  const [draftTitle, setDraftTitle] = createSignal(initial.title);
  const [draftDescription, setDraftDescription] = createSignal(initial.description);
  const [draftBody, setDraftBody] = createSignal(formatRequirementMarkdown(initial.requirement));

  const parsedRequirement = createMemo(() =>
    parseRequirementMarkdown(draftBody(), { includeStandaloneCheckboxes: false }),
  );
  const draftSummary = () => parsedRequirement().summary;
  const draftAcceptance = createMemo<DraftBlock[]>(() =>
    parsedRequirement().acceptanceCriteria.map(createDraftBlock),
  );
  const draftNonGoals = createMemo<DraftBlock[]>(() =>
    parsedRequirement().nonGoals.map(createDraftBlock),
  );
  const separateSummary = () =>
    Boolean((options.props.latestRevision || proposal()) && draftSummary() !== draftDescription());

  const currentRequirement = (): RequirementContent => normalizedRequirement(parsedRequirement());
  const currentSnapshot = (): DraftSnapshot => ({
    title: draftTitle().trim(),
    description: draftDescription().trim(),
    requirement: currentRequirement(),
  });
  const hasChanges = () =>
    draftTitle().trim() !== options.props.current.ticket.title ||
    draftDescription().trim() !== options.props.current.ticket.description ||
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
    if (!options.props.latestRevision && !proposal()) {
      setDraftBody(formatRequirementMarkdown({ ...parsedRequirement(), summary: description }));
    }
  }

  function updateBody(markdown: string) {
    const wasSeparate = separateSummary();
    beginEditing();
    setDraftBody(markdown);
    if (!wasSeparate) {
      setDraftDescription(
        parseRequirementMarkdown(markdown, { includeStandaloneCheckboxes: false }).summary,
      );
    }
  }

  function retainDraft() {
    if (editing()) {
      options.props.drafts.set(ownerTicketID, {
        title: draftTitle(),
        description: draftDescription(),
        expectedVersion: base.version,
        expectedDocumentId: base.documentID,
        requirementRevisionId: base.revisionID,
        ...(proposal() ? { proposalEntryId: proposal()?.id } : {}),
        requirement: parsedRequirement(),
      });
    } else {
      options.props.drafts.delete(ownerTicketID);
    }
  }

  function scheduleAutosave() {
    if (!ownsEditor()) return;
    retainDraft();
    clearTimeout(autosaveTimer);
    if (proposal() || conflict()) return;
    autosaveTimer = setTimeout(() => void saveChanges(), 650);
  }

  if (restoreRetained && !initialProposalID) onSettled(scheduleAutosave);

  onCleanup(() => {
    disposed = true;
    clearTimeout(autosaveTimer);
    retainDraft();
  });

  createChangeEffect(
    () => ({
      version: options.props.current.ticket.version,
      documentID: currentDocument()?.id ?? null,
      revisionID: options.props.latestRevision?.id ?? null,
      proposalID: proposal()?.id,
      source: draftSource(),
    }),
    (current, previous) => {
      if (!previous) return;
      if (current.proposalID !== previous.proposalID) {
        const stored = options.props.drafts.get(ownerTicketID);
        if (stored?.proposalEntryId === current.proposalID) return;
        if (untrack(editing) && !current.proposalID) return;
        clearTimeout(autosaveTimer);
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

  function rebaseOnSaved(next: DraftSaveState) {
    syncBase(
      options.props.current.ticket.version,
      currentDocument()?.id ?? null,
      options.props.latestRevision?.id ?? null,
    );
    setSaveState(next);
  }

  function keepMyDraft() {
    rebaseOnSaved({ kind: "dirty" });
    onSettled(() => void saveChanges());
  }

  function useSavedVersion() {
    clearTimeout(autosaveTimer);
    rebaseOnSaved({ kind: "pristine", saved: false });
    options.props.drafts.delete(ownerTicketID);
    applyDraftFields(draftSource());
  }

  function beginEditing() {
    setSaveState((prev) => {
      if (prev.kind === "conflict") return prev;
      if (prev.kind === "saving") return { kind: "saving", wasEditing: true };
      return { kind: "dirty" };
    });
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
    options.props.drafts.delete(ownerTicketID);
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
      saved = await options.props.onSaveDocument(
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
        base.version !== options.props.current.ticket.version ||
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
    clearTimeout(autosaveTimer);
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
      const message = t("tickets.proposalValidationError");
      setSaveState((prev) =>
        prev.kind === "dirty"
          ? { kind: "dirty", error: message }
          : prev.kind === "pristine"
            ? { kind: "pristine", saved: prev.saved, error: message }
            : prev,
      );
      return;
    }
    const wasEditing = editing();
    setSaveState({ kind: "saving", wasEditing });
    let settled = false;
    try {
      const saved = await options.props.onConfirmRequirements(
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

  async function restoreRevision(revision: RequirementRevisionView) {
    if (!ownsEditor() || !canEditSpecification()) return;
    clearTimeout(autosaveTimer);
    const description = revision.description ?? options.props.current.ticket.description;
    beginEditing();
    applyDraftFields({
      title: revision.title ?? options.props.current.ticket.title,
      description,
      requirement: parseRequirement(revision) ?? {
        summary: description,
        acceptanceCriteria: [],
        nonGoals: [],
      },
    });
    await new Promise<void>((resolve) => onSettled(resolve));
    if (ownsEditor()) await saveChanges();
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
    acceptance: draftAcceptance,
    nonGoals: draftNonGoals,
    updateDescription,
    retainDraft,
    scheduleAutosave,
    keepMyDraft,
    useSavedVersion,
    beginEditing,
    saveChanges,
    confirmProposal,
    restoreRevision,
  };
}

export type TicketDraftController = ReturnType<typeof createTicketDraft>;

const ACCEPTANCE_HEADING = /^#{1,3}\s+(?:acceptance\s+criteri(?:a|on)|akzeptanzkriterien)\s*$/i;
const NON_GOAL_HEADING =
  /^#{1,3}\s+(?:out\s+of\s+scope|non[-\s]?goals?|exclusions?|nicht\s+im\s+umfang|außerhalb\s+des\s+umfangs|abgrenzung)\s*$/i;
const ANY_SECTION_HEADING = /^#{1,3}\s+/;
const EMPTY_LIST_MARKER = /^(?:[-*+]|\d+[.)]|[-*+]\s+\[[ xX]\]|\[[ xX]\])$/;
const LIST_ITEM_PREFIX = /^(?:[-*+]\s+\[[ xX]\](?:\s+|$)|[-*+]\s+|\d+[.)]\s+|\[[ xX]\](?:\s+|$))/;
const LIST_LINE_START = /^(?:[-*+]|\d+[.)]|\[[ xX]\])(?:\s|$)/;
const INDENTED_CONTINUATION = /^(?:[ ]{2,}|\t)\S/;
const CHECKBOX_ITEM = /^[-*+]\s+\[[ xX]\]\s+(.+)$/;

function formatListSection(heading: string, prefix: string, items: readonly string[]): string {
  const clean = items.map((item) => item.trim()).filter(Boolean);
  if (!clean.length) return "";
  const formatted = clean.map((item) =>
    item
      .replace(/\r\n?/g, "\n")
      .split("\n")
      .map((line, index) => (index === 0 ? `${prefix}${line}` : `  ${line}`))
      .join("\n"),
  );
  return `${heading}\n\n${formatted.join("\n")}`;
}

export function formatRequirementMarkdown(requirement: RequirementContent): string {
  return [
    requirement.summary.trim(),
    formatListSection("## Acceptance criteria", "- [ ] ", requirement.acceptanceCriteria),
    formatListSection("## Out of scope", "- ", requirement.nonGoals),
  ]
    .filter(Boolean)
    .join("\n\n");
}

function normalizeLineItem(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || EMPTY_LIST_MARKER.test(trimmed)) return "";
  const stripped = trimmed.replace(LIST_ITEM_PREFIX, "").trim();
  return !stripped || EMPTY_LIST_MARKER.test(stripped) ? "" : stripped;
}

function appendSummaryLine(summaryLines: string[], rawLine: string) {
  if (summaryLines.length > 0 && summaryLines.at(-1)?.trim() !== "") summaryLines.push("");
  summaryLines.push(rawLine);
}

type ParseState = {
  section: "summary" | "acceptance" | "non-goals";
  sawAcceptanceHeading: boolean;
  sawList: boolean;
  sawBlankAfterList: boolean;
  summaryLines: string[];
  acceptanceCriteria: string[];
  nonGoals: string[];
};

function setSection(state: ParseState, next: ParseState["section"]) {
  state.section = next;
  state.sawList = false;
  state.sawBlankAfterList = false;
}

function consumeSectionLine(state: ParseState, rawLine: string, trimmed: string) {
  if (!trimmed) {
    if (state.sawList) state.sawBlankAfterList = true;
    return;
  }
  const isList = LIST_LINE_START.test(trimmed);
  if (!isList && state.sawBlankAfterList) {
    setSection(state, "summary");
    appendSummaryLine(state.summaryLines, rawLine);
    return;
  }
  const target = state.section === "acceptance" ? state.acceptanceCriteria : state.nonGoals;
  if (
    !isList &&
    state.sawList &&
    !state.sawBlankAfterList &&
    INDENTED_CONTINUATION.test(rawLine) &&
    target.length > 0
  ) {
    target[target.length - 1] = `${target[target.length - 1]}\n${trimmed}`;
    return;
  }
  if (isList) {
    state.sawList = true;
    state.sawBlankAfterList = false;
  }
  const item = normalizeLineItem(rawLine);
  if (item) target.push(item);
}

function collectStandaloneCheckboxes(lines: readonly string[]): string[] {
  const items: string[] = [];
  for (const line of lines) {
    const match = CHECKBOX_ITEM.exec(line.trim());
    const normalized = match?.[1] ? normalizeLineItem(match[1]) : "";
    if (normalized) items.push(normalized);
  }
  return items;
}

export function parseRequirementMarkdown(
  markdown: string,
  options?: { includeStandaloneCheckboxes?: boolean | undefined },
): RequirementContent {
  const state: ParseState = {
    section: "summary",
    sawAcceptanceHeading: false,
    sawList: false,
    sawBlankAfterList: false,
    summaryLines: [],
    acceptanceCriteria: [],
    nonGoals: [],
  };

  for (const rawLine of markdown.replace(/\r\n?/g, "\n").split("\n")) {
    const trimmed = rawLine.trim();
    if (ACCEPTANCE_HEADING.test(trimmed)) {
      setSection(state, "acceptance");
      state.sawAcceptanceHeading = true;
    } else if (NON_GOAL_HEADING.test(trimmed)) {
      setSection(state, "non-goals");
    } else if (state.section !== "summary" && ANY_SECTION_HEADING.test(trimmed)) {
      setSection(state, "summary");
      appendSummaryLine(state.summaryLines, rawLine);
    } else if (state.section === "summary") {
      state.summaryLines.push(rawLine);
    } else {
      consumeSectionLine(state, rawLine, trimmed);
    }
  }

  if ((options?.includeStandaloneCheckboxes ?? true) && !state.sawAcceptanceHeading) {
    state.acceptanceCriteria.push(...collectStandaloneCheckboxes(state.summaryLines));
  }

  return {
    summary: state.summaryLines.join("\n").trim(),
    acceptanceCriteria: state.acceptanceCriteria,
    nonGoals: state.nonGoals,
  };
}

type WorkflowStep = {
  id: "ideas" | "requirements" | "implementation" | "review" | "delivered";
  labelKey: TranslationKey;
  state: "done" | "current" | "upcoming";
  complete?: boolean;
};

const WORKFLOW_STEPS = [
  { id: "ideas", labelKey: "tickets.workflowIdeas" },
  { id: "requirements", labelKey: "tickets.workflowRequirements" },
  { id: "implementation", labelKey: "tickets.workflowImplementation" },
  { id: "review", labelKey: "tickets.workflowReview" },
  { id: "delivered", labelKey: "tickets.workflowDelivered" },
] as const satisfies ReadonlyArray<{ id: WorkflowStep["id"]; labelKey: TranslationKey }>;

export function resolveTicketWorkflowSteps(options: {
  workspace: TicketWorkspaceProps;
  implementationBusy: boolean;
}): readonly WorkflowStep[] | undefined {
  const { workspace, implementationBusy } = options;
  const ticket = workspace.current.ticket;
  const change = workspace.change;
  if (
    ticket.trashedAt ||
    ticket.convertedToEpicId ||
    ticket.state === "cancelled" ||
    change?.state === "cancelled"
  )
    return undefined;
  if (change?.state === "delivered" || ticket.state === "done") {
    return WORKFLOW_STEPS.map((step, index) => ({
      ...step,
      state: index === WORKFLOW_STEPS.length - 1 ? "current" : "done",
      complete: true,
    }));
  }
  const correcting = ["pending", "dispatching", "running"].includes(
    workspace.delivery?.correctionState ?? "",
  );
  const currentIndex =
    change?.state === "delivering"
      ? 4
      : change
        ? implementationBusy || correcting || change.implementationState !== "committed"
          ? 2
          : 3
        : ticket.state === "in-progress"
          ? 2
          : ticket.state === "ready" || workspace.latestRevision || workspace.current.proposal
            ? 1
            : 0;
  return WORKFLOW_STEPS.map((step, index) => ({
    ...step,
    state: index < currentIndex ? "done" : index === currentIndex ? "current" : "upcoming",
  }));
}
