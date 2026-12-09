import { createEffect, createSignal, onCleanup, onSettled, untrack } from "solid-js";
import { type RequirementContent, ticketDocumentInput } from "#domain/requirement";
import { t } from "../../app/i18n/client";
import type { TicketDocumentSave, TicketDraft } from "../../coding/change/contracts";
import {
  canEditTicketSpecification,
  createDraftBlock,
  normalizedRequirement,
  parseRequirement,
  sameRequirement,
  type TicketWorkspaceProps,
} from "./ticket-workspace-types";

export type DraftSaveState =
  | { kind: "pristine"; saved: boolean; error?: string | undefined }
  | { kind: "dirty"; error?: string | undefined }
  | { kind: "saving"; wasEditing: boolean }
  | { kind: "conflict"; error: string };

function toDraftBlocks(items: readonly string[]) {
  return (items.length ? items : [""]).map(createDraftBlock);
}

function syncStoredTicketDraft(storageKey: string | undefined, draft: TicketDraft | undefined) {
  if (!storageKey) return;
  try {
    if (draft) localStorage.setItem(storageKey, JSON.stringify(draft));
    else localStorage.removeItem(storageKey);
  } catch {
    /* In-memory draft remains available if browser storage is unavailable. */
  }
}

function readStoredTicketDraft(storageKey: string): TicketDraft | undefined {
  try {
    const value = JSON.parse(localStorage.getItem(storageKey) ?? "null") as TicketDraft | null;
    if (
      value &&
      typeof value.title === "string" &&
      typeof value.description === "string" &&
      value.requirement &&
      Array.isArray(value.requirement.acceptanceCriteria) &&
      Array.isArray(value.requirement.nonGoals)
    )
      return value;
  } catch {
    /* Ignore invalid user-local draft storage without affecting saved work. */
  }
  return undefined;
}

function isUnchangedSavedBaseDraft(
  draft: TicketDraft | undefined,
  documents: TicketWorkspaceProps["current"]["documentRevisions"],
  proposalID: string | undefined,
): boolean {
  if (!draft || proposalID || draft.proposalEntryId) return false;
  const savedBase = documents.find((revision) => revision.id === draft.expectedDocumentId);
  const savedRequirement = savedBase && parseRequirement(savedBase);
  return Boolean(
    savedBase &&
      savedRequirement &&
      draft.title.trim() === savedBase.title &&
      draft.description.trim() === savedBase.description &&
      sameRequirement(draft.requirement, savedRequirement),
  );
}

function settleDisposedSaveIntoDraft(params: {
  ownerDrafts: Map<string, TicketDraft>;
  retainedOnDispose: TicketDraft | undefined;
  ticketID: string;
  storageKey: string | undefined;
  saved: TicketDocumentSave | undefined;
  input: {
    expectedVersion: number;
    expectedDocumentId: string | null;
    requirementRevisionId: string | null;
  };
  snapshot: { title: string; description: string; requirement: RequirementContent };
}) {
  const { ownerDrafts, retainedOnDispose, ticketID, storageKey, saved, input, snapshot } = params;
  const retained = ownerDrafts.get(ticketID);
  if (
    !saved ||
    retained !== retainedOnDispose ||
    retained?.expectedVersion !== input.expectedVersion ||
    retained.expectedDocumentId !== input.expectedDocumentId ||
    retained.requirementRevisionId !== input.requirementRevisionId
  )
    return;
  const unchanged =
    JSON.stringify(snapshot) ===
    JSON.stringify({
      title: retained.title.trim(),
      description: retained.description.trim(),
      requirement: normalizedRequirement(retained.requirement),
    });
  const next = unchanged
    ? undefined
    : {
        ...retained,
        expectedVersion: saved.ticketVersion,
        expectedDocumentId: saved.id,
        requirementRevisionId: saved.requirementRevisionId,
      };
  if (next) ownerDrafts.set(ticketID, next);
  else ownerDrafts.delete(ticketID);
  syncStoredTicketDraft(storageKey, next);
}

export function createTicketDraft(options: {
  props: TicketWorkspaceProps;
  onResetPopovers: () => void;
}) {
  const ownerTicketID = untrack(() => options.props.current.ticket.id);
  const ownerDrafts = untrack(() => options.props.drafts);
  let disposed = false;
  let retainedOnDispose: TicketDraft | undefined;
  const ownsEditor = () => !disposed && options.props.current.ticket.id === ownerTicketID;
  const canEditSpecification = () => canEditTicketSpecification(options.props.current.ticket);

  const [saveState, setSaveState] = createSignal<DraftSaveState>({
    kind: "pristine",
    saved: false,
  });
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
  let autosaveTimer: ReturnType<typeof setTimeout> | undefined;
  let baseVersion = untrack(() => options.props.current.ticket.version);
  let baseDocumentID: string | null = untrack(
    () => options.props.current.documentRevisions[0]?.id ?? null,
  );
  let baseRequirementRevisionID: string | null = untrack(
    () => options.props.latestRevision?.id ?? null,
  );
  let draftKey: string | undefined;
  let draftStorageKey: string | undefined;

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
  const draftSource = () => ({
    requirement: proposal()?.requirement ?? originalRequirement(),
    title: proposal()?.ticket.title ?? options.props.current.ticket.title,
    description: proposal()?.ticket.description ?? options.props.current.ticket.description,
  });

  // Saved hydration is the default, not an edit. Only input or a genuinely changed
  // restored draft freezes it; an exact save ACK can stay ahead of a delayed read.
  function draftSignal<T>(value: (source: ReturnType<typeof draftSource>) => T) {
    return createSignal<T>((previous) => {
      const source = draftSource();
      const version = options.props.current.ticket.version;
      return previous !== undefined && (editing() || version < baseVersion)
        ? previous
        : value(source);
    });
  }

  const [draftTitle, setDraftTitle] = draftSignal((source) => source.title);
  const [draftDescription, setDraftDescription] = draftSignal((source) => source.description);
  const [draftSummary, setDraftSummary] = draftSignal((source) => source.requirement.summary);
  const [draftAcceptance, setDraftAcceptance] = draftSignal((source) =>
    toDraftBlocks(source.requirement.acceptanceCriteria),
  );
  const [draftNonGoals, setDraftNonGoals] = draftSignal((source) =>
    toDraftBlocks(source.requirement.nonGoals),
  );
  const requirementHeadings = () => ({
    acceptanceCriteria: t("tickets.acceptanceCriteria"),
    outOfScope: t("tickets.outOfScope"),
  });
  const composeBody = (requirement: RequirementContent, description: string) =>
    composeRequirementMarkdown(requirement, description, untrack(requirementHeadings));
  const [draftBodyMarkdown, setDraftBodyMarkdown] = draftSignal((source) =>
    composeBody(source.requirement, source.description),
  );

  const separateSummary = () =>
    Boolean((options.props.latestRevision || proposal()) && draftSummary() !== draftDescription());
  // Until requirements exist the description is the only visible summary, so the
  // requirement summary follows it. Later edits may deliberately diverge. The summary is
  // written with the description, so no effect relays one signal into the other.
  function updateDescription(description: string) {
    setDraftDescription(description);
    if (!options.props.latestRevision && !proposal()) setDraftSummary(description);
  }

  function updateUnifiedMarkdown(markdown: string) {
    setDraftBodyMarkdown(markdown);
    const parsed = parseRequirementMarkdown(markdown);
    setDraftSummary(parsed.summary);
    setDraftAcceptance(toDraftBlocks(parsed.acceptanceCriteria));
    setDraftNonGoals(toDraftBlocks(parsed.nonGoals));
    if (!separateSummary()) {
      setDraftDescription(parsed.summary);
    }
  }

  function insertSectionMarkdown(section: "acceptance" | "non-goal"): string {
    const next = appendRequirementSectionMarkdown(draftBodyMarkdown(), section);
    beginEditing();
    updateUnifiedMarkdown(next);
    onSettled(() => {
      if (ownsEditor()) scheduleAutosave();
    });
    return next;
  }

  const currentRequirement = (): RequirementContent =>
    normalizedRequirement({
      summary: draftSummary(),
      acceptanceCriteria: draftAcceptance().map((block) => block.value()),
      nonGoals: draftNonGoals().map((block) => block.value()),
    });
  const currentSnapshot = () => ({
    title: draftTitle().trim(),
    description: draftDescription().trim(),
    requirement: currentRequirement(),
  });
  const planningChanged = () =>
    draftTitle().trim() !== options.props.current.ticket.title ||
    draftDescription().trim() !== options.props.current.ticket.description;
  const specificationChanged = () =>
    canEditSpecification() && !sameRequirement(currentRequirement(), originalRequirement());
  const hasChanges = () => planningChanged() || specificationChanged();

  function applyDraftFields(
    source: { title: string; description: string; requirement: RequirementContent },
    padEmpty: boolean,
  ) {
    setDraftTitle(source.title);
    setDraftDescription(source.description);
    setDraftSummary(source.requirement.summary);
    setDraftAcceptance(
      padEmpty
        ? toDraftBlocks(source.requirement.acceptanceCriteria)
        : source.requirement.acceptanceCriteria.map(createDraftBlock),
    );
    setDraftNonGoals(
      padEmpty
        ? toDraftBlocks(source.requirement.nonGoals)
        : source.requirement.nonGoals.map(createDraftBlock),
    );
    setDraftBodyMarkdown(composeBody(source.requirement, source.description));
  }

  function resetDrafts(source = draftSource()) {
    applyDraftFields(source, true);
    setSaveState((prev) =>
      prev.kind === "pristine"
        ? { kind: "pristine", saved: prev.saved }
        : prev.kind === "dirty"
          ? { kind: "dirty" }
          : prev,
    );
  }

  function retainDraft() {
    if (!draftKey) return;
    if (editing())
      options.props.drafts.set(draftKey, {
        title: draftTitle(),
        description: draftDescription(),
        expectedVersion: baseVersion,
        expectedDocumentId: baseDocumentID,
        requirementRevisionId: baseRequirementRevisionID,
        ...(proposal() ? { proposalEntryId: proposal()?.id } : {}),
        requirement: {
          summary: draftSummary(),
          acceptanceCriteria: draftAcceptance().map((block) => block.value()),
          nonGoals: draftNonGoals().map((block) => block.value()),
        },
      });
    else options.props.drafts.delete(draftKey);
    syncStoredTicketDraft(draftStorageKey, options.props.drafts.get(draftKey));
  }

  onCleanup(() => {
    disposed = true;
    clearTimeout(autosaveTimer);
    retainDraft();
    retainedOnDispose = ownerDrafts.get(ownerTicketID);
  });

  createEffect(
    () => ({
      key: options.props.current.ticket.id,
      version: options.props.current.ticket.version,
      documentID: currentDocument()?.id ?? null,
      documents: options.props.current.documentRevisions,
      revisionID: options.props.latestRevision?.id ?? null,
      storageKey: options.props.storageKey,
      drafts: options.props.drafts,
      proposalID: proposal()?.id,
      source: draftSource(),
    }),
    ({
      key,
      version,
      documentID,
      documents,
      revisionID,
      storageKey,
      drafts,
      proposalID,
      source,
    }) => {
      if (key === draftKey) return;
      // Persist the previous local draft once, not as a keystroke subscription.
      untrack(retainDraft);
      draftKey = key;
      draftStorageKey = storageKey;
      let draft = drafts.get(key) ?? readStoredTicketDraft(storageKey);
      // Older clients retained unchanged focused text. Compare it with its exact
      // saved base, not just today's document, before calling it a human edit.
      if (isUnchangedSavedBaseDraft(draft, documents, proposalID)) {
        drafts.delete(key);
        draft = undefined;
        onSettled(retainDraft);
      }
      baseVersion = draft?.expectedVersion ?? version;
      baseDocumentID =
        draft?.expectedDocumentId === undefined ? documentID : draft.expectedDocumentId;
      baseRequirementRevisionID =
        draft?.requirementRevisionId === undefined ? revisionID : draft.requirementRevisionId;
      const mismatchedProposal = Boolean(draft && draft.proposalEntryId !== proposalID);
      if (mismatchedProposal) {
        drafts.delete(key);
        setSaveState({ kind: "pristine", saved: false });
        resetDrafts(source);
      } else {
        const isDirty = Boolean(
          draft &&
            (draft.title.trim() !== source.title ||
              draft.description.trim() !== source.description ||
              !sameRequirement(draft.requirement, source.requirement)),
        );
        setSaveState(isDirty ? { kind: "dirty" } : { kind: "pristine", saved: false });
        if (draft) applyDraftFields(draft, false);
      }
      if (draft && !mismatchedProposal && !proposalID) onSettled(scheduleAutosave);
      options.onResetPopovers();
    },
  );

  createEffect(
    () => ({
      ticketID: options.props.current.ticket.id,
      proposalID: proposal()?.id,
      drafts: options.props.drafts,
      source: draftSource(),
    }),
    (current, previous) => {
      // The Ticket effect owns initial restoration. Solid 2 batches its draft
      // writes, so these effects must not replace them during the same settle.
      if (
        !previous ||
        current.ticketID !== previous.ticketID ||
        current.proposalID === previous.proposalID
      )
        return;
      const retained = draftKey ? current.drafts.get(draftKey) : undefined;
      if (retained && retained.proposalEntryId === current.proposalID) return;
      if (untrack(editing) && !current.proposalID) return;
      clearTimeout(autosaveTimer);
      setSaveState({ kind: "pristine", saved: false });
      resetDrafts(current.source);
    },
  );

  createEffect(
    () => ({
      ticketID: options.props.current.ticket.id,
      version: options.props.current.ticket.version,
      documentID: currentDocument()?.id ?? null,
      revisionID: options.props.latestRevision?.id ?? null,
      source: draftSource(),
    }),
    (current, previous) => {
      if (
        !previous ||
        current.ticketID !== previous.ticketID ||
        current.version === previous.version
      )
        return;
      if (untrack(() => saving() || conflict() || (editing() && hasChanges()))) return;
      baseVersion = current.version;
      baseDocumentID = current.documentID;
      baseRequirementRevisionID = current.revisionID;
    },
  );

  function scheduleAutosave() {
    if (!ownsEditor()) return;
    retainDraft();
    clearTimeout(autosaveTimer);
    if (proposal() || conflict()) return;
    autosaveTimer = setTimeout(() => void saveChanges(), 650);
  }

  // A save is stale when the saved Ticket moved on after this draft's base. The draft is kept
  // either way; the person chooses whether it replaces the newer version or is dropped.
  function rebaseOnSaved(next: DraftSaveState) {
    baseVersion = options.props.current.ticket.version;
    baseDocumentID = currentDocument()?.id ?? null;
    baseRequirementRevisionID = options.props.latestRevision?.id ?? null;
    setSaveState(next);
  }

  function keepMyDraft() {
    rebaseOnSaved({ kind: "dirty" });
    // Solid 2 commits the conflict reset after this event. Let the save guard
    // observe that reset before saving the retained draft against its new base.
    onSettled(() => void saveChanges());
  }

  function useSavedVersion() {
    clearTimeout(autosaveTimer);
    rebaseOnSaved({ kind: "pristine", saved: false });
    if (draftKey) options.props.drafts.delete(draftKey);
    resetDrafts();
    retainDraft();
  }

  function beginEditing() {
    setSaveState((prev) => {
      // A stale draft stays blocked until the person chooses, so its recovery must stay visible.
      if (prev.kind === "conflict") return prev;
      if (prev.kind === "saving") return { kind: "saving", wasEditing: true };
      return { kind: "dirty" };
    });
  }

  function handleUnconfirmedSave() {
    const stale =
      baseVersion !== options.props.current.ticket.version ||
      baseDocumentID !== (currentDocument()?.id ?? null);
    setSaveState(
      stale
        ? {
            kind: "conflict",
            error: "This Ticket was changed after you started editing. Your draft is retained.",
          }
        : {
            kind: "dirty",
            error: "Could not save. Your draft is retained; check the connection and retry.",
          },
    );
    retainDraft();
  }

  function settleConfirmedSnapshot(
    saved: TicketDocumentSave,
    snapshot: { title: string; description: string; requirement: RequirementContent | null },
    key?: string,
  ) {
    baseVersion = saved.ticketVersion;
    baseDocumentID = saved.id;
    baseRequirementRevisionID = saved.requirementRevisionId;
    if (JSON.stringify(snapshot) !== JSON.stringify(currentSnapshot())) {
      setSaveState({ kind: "dirty" });
      scheduleAutosave();
      return;
    }
    if (key !== undefined) {
      if (key) options.props.drafts.delete(key);
      if (draftKey !== key) return;
    }
    setSaveState({ kind: "pristine", saved: true });
    retainDraft();
  }

  async function saveChanges() {
    if (!ownsEditor() || saving() || proposal() || conflict() || !hasChanges()) return;
    const key = draftKey;
    const ticketID = options.props.current.ticket.id;
    const title = draftTitle().trim();
    if (!title) {
      setSaveState({ kind: "dirty", error: "A ticket title is required." });
      return;
    }
    const requirement = currentRequirement();
    const snapshot = { title, description: draftDescription().trim(), requirement };
    const storageKey = draftStorageKey;
    const input = {
      ...snapshot,
      expectedVersion: baseVersion,
      expectedDocumentId: baseDocumentID,
      requirementRevisionId: baseRequirementRevisionID,
    };
    const wasEditing = editing();
    setSaveState({ kind: "saving", wasEditing });
    let saved: TicketDocumentSave | undefined;
    let threw = false;
    try {
      saved = await options.props.onSaveDocument(input, ticketID);
    } catch (cause) {
      threw = true;
      throw cause;
    } finally {
      if (threw && ownsEditor())
        setSaveState(wasEditing ? { kind: "dirty" } : { kind: "pristine", saved: false });
    }
    if (!ownsEditor()) {
      // Admitted saves may settle into their retained draft. Never reschedule a
      // disposed editor or replace a reopened editor's draft.
      settleDisposedSaveIntoDraft({
        ownerDrafts,
        retainedOnDispose,
        ticketID,
        storageKey,
        saved,
        input,
        snapshot,
      });
      return;
    }
    if (!saved) {
      handleUnconfirmedSave();
      return;
    }
    settleConfirmedSnapshot(saved, snapshot, key ?? "");
  }

  async function confirmProposal() {
    if (!ownsEditor()) return;
    clearTimeout(autosaveTimer);
    const ticketID = options.props.current.ticket.id;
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
      const message = "Give the Ticket a title and keep its content within the supported limits.";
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
    const snapshot = {
      title: parsed.data.title,
      description: parsed.data.description,
      requirement: parsed.data.requirement,
    };
    let settled = false;
    try {
      const saved = await options.props.onConfirmRequirements(
        {
          title: parsed.data.title,
          description: parsed.data.description,
          requirement: currentRequirement(),
        },
        ticketID,
      );
      if (saved && options.props.current.ticket.id === ticketID) {
        settled = true;
        settleConfirmedSnapshot(saved, snapshot);
      }
    } finally {
      if (!settled && ownsEditor())
        setSaveState(wasEditing ? { kind: "dirty" } : { kind: "pristine", saved: false });
    }
  }

  function appendAcceptance() {
    const nextIndex = draftAcceptance().length;
    setDraftAcceptance((items) => [...items, createDraftBlock("")]);
    return nextIndex;
  }

  function appendNonGoal() {
    const nextIndex = draftNonGoals().length;
    setDraftNonGoals((items) => [...items, createDraftBlock("")]);
    return nextIndex;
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
    setSummary: setDraftSummary,
    bodyMarkdown: draftBodyMarkdown,
    updateUnifiedMarkdown,
    insertSectionMarkdown,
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
    appendAcceptance,
    appendNonGoal,
  };
}

export type TicketDraftController = ReturnType<typeof createTicketDraft>;

const ACCEPTANCE_HEADING = /^#{1,3}\s+(?:acceptance\s+criteri(?:a|on)|akzeptanzkriterien)\s*$/i;
const NON_GOAL_HEADING =
  /^#{1,3}\s+(?:out\s+of\s+scope|non[-\s]?goals?|exclusions?|nicht\s+im\s+umfang|außerhalb\s+des\s+umfangs|abgrenzung)\s*$/i;
const ANY_SECTION_HEADING = /^#{1,3}\s+/;
const LIST_ITEM_PREFIX = /^(?:[-*+]\s+\[[ xX]\]\s+|[-*+]\s+|\d+[.)]\s+)/;
const CHECKBOX_ITEM = /^[-*+]\s+\[[ xX]\]\s+(.+)$/;

function normalizeLineItem(raw: string): string {
  return raw.trim().replace(LIST_ITEM_PREFIX, "").trim();
}

/**
 * Composes a structured Ticket requirement (`summary`, `acceptanceCriteria`, `nonGoals`)
 * into a single continuous Markdown document for the unified Linear-style Ticket editor.
 */
export function composeRequirementMarkdown(
  requirement: RequirementContent,
  fallbackDescription = "",
  headings?: { acceptanceCriteria?: string; outOfScope?: string },
): string {
  const parts: string[] = [];
  const summary = requirement.summary.trim() || fallbackDescription.trim();
  if (summary) parts.push(summary);

  const acceptance = requirement.acceptanceCriteria.map((item) => item.trim()).filter(Boolean);
  if (acceptance.length > 0) {
    const heading = headings?.acceptanceCriteria ?? "Acceptance criteria";
    parts.push(`## ${heading}\n${acceptance.map((item) => `- [ ] ${item}`).join("\n")}`);
  }

  const nonGoals = requirement.nonGoals.map((item) => item.trim()).filter(Boolean);
  if (nonGoals.length > 0) {
    const heading = headings?.outOfScope ?? "Out of scope";
    parts.push(`## ${heading}\n${nonGoals.map((item) => `- ${item}`).join("\n")}`);
  }

  return parts.join("\n\n");
}

function classifyRequirementHeading(
  trimmed: string,
  current: "summary" | "acceptance" | "non-goals",
): "acceptance" | "non-goals" | "reset-summary" | null {
  if (ACCEPTANCE_HEADING.test(trimmed)) return "acceptance";
  if (NON_GOAL_HEADING.test(trimmed)) return "non-goals";
  if (current !== "summary" && ANY_SECTION_HEADING.test(trimmed)) return "reset-summary";
  return null;
}

function extractStandaloneCheckboxes(summaryLines: readonly string[]): string[] {
  const items: string[] = [];
  for (const line of summaryLines) {
    const match = CHECKBOX_ITEM.exec(line.trim());
    if (match?.[1]?.trim()) items.push(match[1].trim());
  }
  return items;
}

/**
 * Parses a single continuous Markdown Ticket document back into structured
 * `summary`, `acceptanceCriteria`, and `nonGoals` fields for the Coding Agent and QA.
 */
export function parseRequirementMarkdown(markdown: string): RequirementContent {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const summaryLines: string[] = [];
  const acceptanceCriteria: string[] = [];
  const nonGoals: string[] = [];

  let section: "summary" | "acceptance" | "non-goals" = "summary";
  let sawAcceptanceHeading = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    const heading = classifyRequirementHeading(trimmed, section);
    if (heading === "acceptance") {
      section = "acceptance";
      sawAcceptanceHeading = true;
      continue;
    }
    if (heading === "non-goals") {
      section = "non-goals";
      continue;
    }
    if (heading === "reset-summary") {
      section = "summary";
      summaryLines.push(rawLine);
      continue;
    }
    if (section === "summary") {
      summaryLines.push(rawLine);
      continue;
    }
    if (!trimmed) continue;
    const item = normalizeLineItem(rawLine);
    if (!item) continue;
    if (section === "acceptance") acceptanceCriteria.push(item);
    else nonGoals.push(item);
  }

  if (!sawAcceptanceHeading) {
    acceptanceCriteria.push(...extractStandaloneCheckboxes(summaryLines));
  }

  return {
    summary: summaryLines.join("\n").trim(),
    acceptanceCriteria,
    nonGoals,
  };
}

/**
 * Appends a clean Markdown section template (`## Acceptance criteria` or `## Out of scope`)
 * into the unified Ticket editor when triggered via quick chips or `/acceptance` / `/out-of-scope`.
 */
export function appendRequirementSectionMarkdown(
  currentMarkdown: string,
  section: "acceptance" | "non-goal",
): string {
  const heading = section === "acceptance" ? "## Acceptance criteria" : "## Out of scope";
  const starterItem = section === "acceptance" ? "- [ ] " : "- ";
  const headingRegex = section === "acceptance" ? ACCEPTANCE_HEADING : NON_GOAL_HEADING;
  const trimmedEnd = currentMarkdown.replace(/\s+$/, "");
  const lines = trimmedEnd.split(/\r?\n/);
  const sectionIdx = lines.findIndex((line) => headingRegex.test(line.trim()));

  if (sectionIdx >= 0) {
    let insertAt = lines.length;
    for (let i = sectionIdx + 1; i < lines.length; i++) {
      if (/^#{1,3}\s+/.test(lines[i]?.trim() ?? "")) {
        insertAt = i;
        break;
      }
    }
    while (insertAt > sectionIdx + 1 && (lines[insertAt - 1]?.trim() ?? "") === "") {
      insertAt--;
    }
    const next = [...lines.slice(0, insertAt), starterItem, ...lines.slice(insertAt)];
    return next.join("\n");
  }
  if (!trimmedEnd) {
    return `${heading}\n${starterItem}`;
  }
  return `${trimmedEnd}\n\n${heading}\n${starterItem}`;
}
