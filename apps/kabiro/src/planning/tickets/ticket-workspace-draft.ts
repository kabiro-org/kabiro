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

function toDraftBlocks(items: readonly string[]): DraftBlock[] {
  return items.map(createDraftBlock);
}

export function insertStructuredItem<T>(items: readonly T[], item: T, afterIndex?: number): T[] {
  if (afterIndex === undefined || afterIndex < 0 || afterIndex >= items.length) {
    return [...items, item];
  }
  return [...items.slice(0, afterIndex + 1), item, ...items.slice(afterIndex + 1)];
}

export function removeStructuredItem<T extends { id: string }>(
  items: readonly T[],
  id: string,
): { next: T[]; focusId: string | undefined } | undefined {
  const index = items.findIndex((item) => item.id === id);
  if (index < 0) return undefined;
  const next = items.filter((item) => item.id !== id);
  return { next, focusId: next[Math.max(0, index - 1)]?.id };
}

export function moveStructuredItem<T extends { id: string }>(
  items: readonly T[],
  id: string,
  direction: -1 | 1,
): T[] | undefined {
  const index = items.findIndex((item) => item.id === id);
  const target = index + direction;
  if (index < 0 || target < 0 || target >= items.length) return undefined;
  const next = [...items];
  const current = next[index];
  const swap = next[target];
  if (!current || !swap) return undefined;
  next[index] = swap;
  next[target] = current;
  return next;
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
    ) {
      return {
        ...value,
        requirement: migrateLegacyRequirement(value.requirement, value.description),
      };
    }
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
  const parsedSaved = savedBase ? parseRequirement(savedBase) : undefined;
  const savedRequirement =
    savedBase && parsedSaved
      ? migrateLegacyRequirement(parsedSaved, savedBase.description)
      : undefined;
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

export function createTicketDraft(options: { props: TicketWorkspaceProps }) {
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
    const raw = (document ? parseRequirement(document) : options.props.latestRequirement) ?? {
      summary: options.props.current.ticket.description,
      acceptanceCriteria: [],
      nonGoals: [],
    };
    return migrateLegacyRequirement(raw, options.props.current.ticket.description);
  };
  const draftSource = () => {
    const activeProposal = proposal();
    const description =
      activeProposal?.ticket.description ?? options.props.current.ticket.description;
    const rawRequirement = activeProposal?.requirement ?? originalRequirement();
    return {
      requirement: migrateLegacyRequirement(rawRequirement, description),
      title: activeProposal?.ticket.title ?? options.props.current.ticket.title,
      description,
    };
  };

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
  const [draftBody, setDraftBody] = createSignal<string>((previous) => {
    const source = draftSource();
    const version = options.props.current.ticket.version;
    if (previous !== undefined && (editing() || version < baseVersion)) {
      return previous;
    }
    if (
      previous !== undefined &&
      sameRequirement(
        parseRequirementMarkdown(previous, { includeStandaloneCheckboxes: false }),
        source.requirement,
      )
    ) {
      return previous;
    }
    return formatRequirementMarkdown(source.requirement);
  });

  const parsedRequirement = createMemo(() =>
    parseRequirementMarkdown(draftBody(), { includeStandaloneCheckboxes: false }),
  );
  const draftSummary = () => parsedRequirement().summary;
  const draftAcceptance = createMemo<DraftBlock[]>(() =>
    toDraftBlocks(parsedRequirement().acceptanceCriteria),
  );
  const draftNonGoals = createMemo<DraftBlock[]>(() => toDraftBlocks(parsedRequirement().nonGoals));

  const separateSummary = () =>
    Boolean((options.props.latestRevision || proposal()) && draftSummary() !== draftDescription());
  // Until requirements exist the description is the only visible summary, so the
  // requirement summary follows it. Later edits may deliberately diverge. The summary is
  // written with the description, so no effect relays one signal into the other.
  function updateDescription(description: string) {
    setDraftDescription(description);
    if (!options.props.latestRevision && !proposal()) {
      const current = parsedRequirement();
      setDraftBody(formatRequirementMarkdown({ ...current, summary: description }));
    }
  }

  function updateBody(markdown: string) {
    const wasSeparate = separateSummary();
    beginEditing();
    setDraftBody(markdown);
    if (!wasSeparate) {
      const nextSummary = parseRequirementMarkdown(markdown, {
        includeStandaloneCheckboxes: false,
      }).summary;
      setDraftDescription(nextSummary);
    }
  }

  const currentRequirement = (): RequirementContent => normalizedRequirement(parsedRequirement());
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

  function applyDraftFields(source: {
    title: string;
    description: string;
    requirement: RequirementContent;
  }) {
    const migrated = migrateLegacyRequirement(source.requirement, source.description);
    setDraftTitle(source.title);
    setDraftDescription(source.description);
    setDraftBody(formatRequirementMarkdown(migrated));
  }

  function resetDrafts(source = draftSource()) {
    applyDraftFields(source);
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
        requirement: parsedRequirement(),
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

  createChangeEffect(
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
        if (draft) applyDraftFields(draft);
      }
      if (draft && !mismatchedProposal && !proposalID) onSettled(scheduleAutosave);
    },
  );

  createChangeEffect(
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

  createChangeEffect(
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
            error: t("tickets.saveConflictError"),
          }
        : {
            kind: "dirty",
            error: t("tickets.saveFailedError"),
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
      setSaveState({ kind: "dirty", error: t("tickets.saveTitleRequired") });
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

  async function restoreRevision(revision: RequirementRevisionView) {
    if (!ownsEditor() || !canEditSpecification()) return;
    clearTimeout(autosaveTimer);
    const description = revision.description ?? options.props.current.ticket.description;
    const raw = parseRequirement(revision) ?? {
      summary: description,
      acceptanceCriteria: [],
      nonGoals: [],
    };
    beginEditing();
    applyDraftFields({
      title: revision.title ?? options.props.current.ticket.title,
      description,
      requirement: migrateLegacyRequirement(raw, description),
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

function formatMarkdownListItem(prefix: string, item: string): string {
  const lines = item.replace(/\r\n?/g, "\n").split("\n");
  return lines.map((line, index) => (index === 0 ? `${prefix}${line}` : `  ${line}`)).join("\n");
}

/**
 * Serializes structured `RequirementContent` into a single unified Markdown document
 * for the shared `DocumentEditor` (summary + Acceptance criteria + Out of scope blocks).
 */
export function formatRequirementMarkdown(requirement: RequirementContent): string {
  const parts: string[] = [];
  const summary = requirement.summary.trim();
  if (summary) parts.push(summary);

  const criteria = requirement.acceptanceCriteria.map((item) => item.trim()).filter(Boolean);
  if (criteria.length > 0) {
    parts.push(
      `## Acceptance criteria\n\n${criteria.map((item) => formatMarkdownListItem("- [ ] ", item)).join("\n")}`,
    );
  }

  const nonGoals = requirement.nonGoals.map((item) => item.trim()).filter(Boolean);
  if (nonGoals.length > 0) {
    parts.push(
      `## Out of scope\n\n${nonGoals.map((item) => formatMarkdownListItem("- ", item)).join("\n")}`,
    );
  }

  return parts.join("\n\n");
}

function normalizeLineItem(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || EMPTY_LIST_MARKER.test(trimmed)) return "";
  const stripped = trimmed.replace(LIST_ITEM_PREFIX, "").trim();
  if (!stripped || EMPTY_LIST_MARKER.test(stripped)) return "";
  return stripped;
}

function hasLegacyRequirementHeadings(markdown: string): boolean {
  for (const rawLine of markdown.replace(/\r\n?/g, "\n").split("\n")) {
    const trimmed = rawLine.trim();
    if (ACCEPTANCE_HEADING.test(trimmed) || NON_GOAL_HEADING.test(trimmed)) return true;
  }
  return false;
}

/**
 * Migrates legacy drafts that stored `## Acceptance criteria` or `## Out of scope` inside
 * markdown summary text into structured arrays once, without ever turning empty `[ ]`
 * checkboxes into valid criteria.
 */
export function migrateLegacyRequirement(
  requirement: RequirementContent,
  fallbackDescription = "",
): RequirementContent {
  const summary = requirement.summary || fallbackDescription;
  if (
    requirement.acceptanceCriteria.length > 0 ||
    requirement.nonGoals.length > 0 ||
    !hasLegacyRequirementHeadings(summary)
  ) {
    return {
      summary,
      acceptanceCriteria: requirement.acceptanceCriteria,
      nonGoals: requirement.nonGoals,
    };
  }
  return parseRequirementMarkdown(summary);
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
    const normalized = match?.[1] ? normalizeLineItem(match[1]) : "";
    if (normalized) items.push(normalized);
  }
  return items;
}

type RequirementParseState = {
  section: "summary" | "acceptance" | "non-goals";
  sawAcceptanceHeading: boolean;
  sectionSawListItem: boolean;
  sectionSawBlankAfterList: boolean;
  summaryLines: string[];
  acceptanceCriteria: string[];
  nonGoals: string[];
};

function appendSummaryParagraphLine(summaryLines: string[], rawLine: string) {
  if (summaryLines.length > 0 && summaryLines.at(-1)?.trim() !== "") summaryLines.push("");
  summaryLines.push(rawLine);
}

function resetParseSection(
  state: RequirementParseState,
  next: RequirementParseState["section"],
): void {
  state.section = next;
  state.sectionSawListItem = false;
  state.sectionSawBlankAfterList = false;
}

function consumeRequirementSectionLine(
  state: RequirementParseState,
  rawLine: string,
  trimmed: string,
): void {
  if (!trimmed) {
    if (state.sectionSawListItem) state.sectionSawBlankAfterList = true;
    return;
  }
  const isListLine = LIST_LINE_START.test(trimmed);
  if (!isListLine && state.sectionSawBlankAfterList) {
    resetParseSection(state, "summary");
    appendSummaryParagraphLine(state.summaryLines, rawLine);
    return;
  }
  const target = state.section === "acceptance" ? state.acceptanceCriteria : state.nonGoals;
  const isContinuation =
    !isListLine &&
    state.sectionSawListItem &&
    !state.sectionSawBlankAfterList &&
    INDENTED_CONTINUATION.test(rawLine) &&
    target.length > 0;
  if (isContinuation) {
    target[target.length - 1] = `${target[target.length - 1]}\n${trimmed}`;
    return;
  }
  if (isListLine) {
    state.sectionSawListItem = true;
    state.sectionSawBlankAfterList = false;
  }
  const item = normalizeLineItem(rawLine);
  if (item) target.push(item);
}

/**
 * Parses a unified or legacy Markdown Ticket document into structured `summary`,
 * `acceptanceCriteria`, and `nonGoals` fields, safely ignoring empty checkbox
 * placeholders like `- [ ]` and keeping prose after a spec block in `summary`.
 */
export function parseRequirementMarkdown(
  markdown: string,
  options?: { includeStandaloneCheckboxes?: boolean | undefined },
): RequirementContent {
  const includeStandaloneCheckboxes = options?.includeStandaloneCheckboxes ?? true;
  const state: RequirementParseState = {
    section: "summary",
    sawAcceptanceHeading: false,
    sectionSawListItem: false,
    sectionSawBlankAfterList: false,
    summaryLines: [],
    acceptanceCriteria: [],
    nonGoals: [],
  };

  for (const rawLine of markdown.replace(/\r\n?/g, "\n").split("\n")) {
    const trimmed = rawLine.trim();
    const heading = classifyRequirementHeading(trimmed, state.section);
    if (heading === "acceptance" || heading === "non-goals") {
      resetParseSection(state, heading);
      if (heading === "acceptance") state.sawAcceptanceHeading = true;
      continue;
    }
    if (heading === "reset-summary") {
      resetParseSection(state, "summary");
      appendSummaryParagraphLine(state.summaryLines, rawLine);
      continue;
    }
    if (state.section === "summary") {
      state.summaryLines.push(rawLine);
      continue;
    }
    consumeRequirementSectionLine(state, rawLine, trimmed);
  }

  if (includeStandaloneCheckboxes && !state.sawAcceptanceHeading) {
    state.acceptanceCriteria.push(...extractStandaloneCheckboxes(state.summaryLines));
  }

  return {
    summary: state.summaryLines.join("\n").trim(),
    acceptanceCriteria: state.acceptanceCriteria,
    nonGoals: state.nonGoals,
  };
}

type WorkflowStepState = "done" | "current" | "upcoming";
type WorkflowStep = {
  id: "ideas" | "requirements" | "implementation" | "review" | "delivered";
  labelKey: TranslationKey;
  state: WorkflowStepState;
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
  if (ticket.trashedAt || ticket.convertedToEpicId || ticket.state === "cancelled") {
    return undefined;
  }
  const change = workspace.change;
  if (change?.state === "cancelled") {
    return undefined;
  }
  const lastIndex = WORKFLOW_STEPS.length - 1;
  if (change?.state === "delivered" || ticket.state === "done") {
    return WORKFLOW_STEPS.map((step, index) => ({
      ...step,
      state: index === lastIndex ? "current" : "done",
      complete: true,
    }));
  }
  let currentIndex = 0;
  if (change?.state === "delivering") {
    currentIndex = 4;
  } else if (change) {
    const correcting = ["pending", "dispatching", "running"].includes(
      workspace.delivery?.correctionState ?? "",
    );
    const inBuild = implementationBusy || correcting || change.implementationState !== "committed";
    currentIndex = inBuild ? 2 : 3;
  } else if (ticket.state === "in-progress") {
    currentIndex = 2;
  } else if (ticket.state === "ready" || workspace.latestRevision || workspace.current.proposal) {
    currentIndex = 1;
  }
  return WORKFLOW_STEPS.map((step, index) => ({
    ...step,
    state: index < currentIndex ? "done" : index === currentIndex ? "current" : "upcoming",
  }));
}
