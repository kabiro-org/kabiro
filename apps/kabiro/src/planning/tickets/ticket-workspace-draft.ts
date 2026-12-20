import { createMemo, onSettled, untrack } from "solid-js";
import {
  parseRequirementMarkdown,
  type RequirementContent,
  ticketDocumentInput,
} from "#domain/requirement";
import { t } from "../../app/i18n/client";
import type { TicketDocumentSave, TicketDraft } from "../../coding/change/contracts";
import { createChangeEffect } from "../../shared/change-effect";
import { createVersionedDraft, type VersionedDraft } from "../document-draft";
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
type DraftFields = { title: string; description: string; body: string };
type DraftBase = { version: number; documentID: string | null; revisionID: string | null };

const formatListSection = (heading: string, prefix: string, items: readonly string[]): string => {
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
};

export const formatRequirementMarkdown = (requirement: RequirementContent): string =>
  [
    requirement.summary.trim(),
    formatListSection("## Acceptance criteria", "- [ ] ", requirement.acceptanceCriteria),
    formatListSection("## Out of scope", "- ", requirement.nonGoals),
  ]
    .filter(Boolean)
    .join("\n\n");

const parseBody = (md: string) =>
  parseRequirementMarkdown(md, { includeStandaloneCheckboxes: false });
const baseFromSaved = (saved: TicketDocumentSave): DraftBase => ({
  version: saved.ticketVersion,
  documentID: saved.id,
  revisionID: saved.requirementRevisionId,
});
const snapshotFromFields = (f: DraftFields): DraftSnapshot => ({
  title: f.title.trim(),
  description: f.description.trim(),
  requirement: normalizedRequirement(parseBody(f.body)),
});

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
  const liveBase = (): DraftBase => ({
    version: p.current.ticket.version,
    documentID: currentDocument()?.id ?? null,
    revisionID: p.latestRevision?.id ?? null,
  });

  const initialSource = untrack(draftSource);
  const initialProposalID = untrack(() => proposal()?.id);
  const retained = untrack(() => p.drafts.get(ownerTicketID));
  const savedBase =
    retained && !initialProposalID && !retained.proposalEntryId
      ? untrack(() => p.current.documentRevisions).find((r) => r.id === retained.expectedDocumentId)
      : undefined;
  const savedBaseReq = savedBase ? parseRequirement(savedBase) : undefined;
  const matchesSnapshot = (d: TicketDraft, s: DraftSnapshot) =>
    d.title.trim() === s.title &&
    d.description.trim() === s.description &&
    sameRequirement(d.requirement, s.requirement);
  const restoreRetained = Boolean(
    retained &&
      !(
        savedBase &&
        savedBaseReq &&
        matchesSnapshot(retained, {
          title: savedBase.title,
          description: savedBase.description,
          requirement: savedBaseReq,
        })
      ) &&
      retained.proposalEntryId === initialProposalID &&
      !matchesSnapshot(retained, initialSource),
  );
  if (retained && !restoreRetained) p.drafts.delete(ownerTicketID);

  const sourceFields = createMemo<DraftFields>(() => {
    const src = draftSource();
    return {
      title: src.title,
      description: src.description,
      body: formatRequirementMarkdown(src.requirement),
    };
  });

  const draft: VersionedDraft<DraftFields | undefined, DraftBase> = createVersionedDraft<
    DraftFields | undefined,
    DraftBase,
    TicketDocumentSave | undefined
  >({
    initialPhase: restoreRetained ? "dirty" : "idle",
    autosaveMs: 650,
    activeKey: () => (ownsEditor() ? ownerTicketID : undefined),
    initialValue:
      restoreRetained && retained
        ? {
            title: retained.title,
            description: retained.description,
            body: formatRequirementMarkdown(retained.requirement),
          }
        : undefined,
    initialBase:
      restoreRetained && retained
        ? {
            version: retained.expectedVersion ?? untrack(() => p.current.ticket.version),
            documentID: retained.expectedDocumentId ?? null,
            revisionID: retained.requirementRevisionId ?? null,
          }
        : untrack(liveBase),
    canAutosave: () => !proposal() && !draft.conflict(),
    canSave: () => !draft.saving() && !proposal() && !draft.conflict() && hasChanges(),
    persistLocal: () => retainDraft(),
    onDispose: () => {
      disposed = true;
      retainDraft();
    },
    validate: (val) =>
      (val ?? untrack(sourceFields)).title.trim() ? undefined : t("tickets.saveTitleRequired"),
    save: (val, curBase) =>
      p.onSaveDocument(
        {
          ...snapshotFromFields(val ?? untrack(sourceFields)),
          expectedVersion: curBase.version,
          expectedDocumentId: curBase.documentID,
          requirementRevisionId: curBase.revisionID,
        },
        ownerTicketID,
      ),
    onSaved: (saved, { value: submittedVal, base: submittedBase }, isActive) => {
      if (!isActive) {
        const prev = saved ? p.drafts.get(ownerTicketID) : undefined;
        if (
          saved &&
          prev &&
          prev.expectedVersion === submittedBase.version &&
          prev.expectedDocumentId === submittedBase.documentID &&
          prev.requirementRevisionId === submittedBase.revisionID
        )
          p.drafts.set(ownerTicketID, {
            ...prev,
            expectedVersion: saved.ticketVersion,
            expectedDocumentId: saved.id,
            requirementRevisionId: saved.requirementRevisionId,
          });
        return;
      }
      if (!saved) {
        const curBase = untrack(draft.base);
        const stale =
          curBase.version !== p.current.ticket.version ||
          curBase.documentID !== (currentDocument()?.id ?? null);
        return stale
          ? { conflict: t("tickets.saveConflictError") }
          : { error: t("tickets.saveFailedError"), phase: "dirty" };
      }
      const nextBase = baseFromSaved(saved);
      const submittedSnap = snapshotFromFields(submittedVal ?? untrack(sourceFields));
      if (JSON.stringify(submittedSnap) !== JSON.stringify(currentSnapshot()))
        return { base: nextBase, phase: "dirty", reschedule: true };
      p.drafts.delete(ownerTicketID);
      return { base: nextBase, value: undefined, phase: "saved", reschedule: false };
    },
  });

  const fields = () => draft.value() ?? sourceFields();
  const title = () => fields().title;
  const description = () => fields().description;
  const bodyMarkdown = () => fields().body;
  const parsedRequirement = createMemo(() => parseBody(bodyMarkdown()));
  const summary = () => parsedRequirement().summary;
  const separateSummary = () =>
    Boolean((p.latestRevision || proposal()) && summary() !== description());
  const currentRequirement = (): RequirementContent => normalizedRequirement(parsedRequirement());
  const currentSnapshot = (): DraftSnapshot => ({
    title: title().trim(),
    description: description().trim(),
    requirement: currentRequirement(),
  });
  const hasChanges = () =>
    title().trim() !== p.current.ticket.title ||
    description().trim() !== p.current.ticket.description ||
    (canEditSpecification() && !sameRequirement(currentRequirement(), originalRequirement()));

  const { editing, saving, conflict, saved: savedDocument } = draft;
  const editorError = () => (saving() ? "" : draft.error());

  function retainDraft() {
    if (untrack(editing)) {
      const curBase = untrack(draft.base);
      p.drafts.set(ownerTicketID, {
        title: untrack(title),
        description: untrack(description),
        expectedVersion: curBase.version,
        expectedDocumentId: curBase.documentID,
        requirementRevisionId: curBase.revisionID,
        ...(untrack(proposal) ? { proposalEntryId: untrack(proposal)?.id } : {}),
        requirement: untrack(parsedRequirement),
      });
    } else p.drafts.delete(ownerTicketID);
  }

  if (restoreRetained && !initialProposalID) onSettled(() => draft.schedule());

  createChangeEffect(
    () => ({ ...liveBase(), proposalID: proposal()?.id }),
    (current, previous) => {
      const nextBase: DraftBase = {
        version: current.version,
        documentID: current.documentID,
        revisionID: current.revisionID,
      };
      if (previous && current.proposalID !== previous.proposalID) {
        const stored = p.drafts.get(ownerTicketID);
        if (stored?.proposalEntryId === current.proposalID) return;
        if (untrack(editing) && !current.proposalID) return;
        draft.replace(undefined, nextBase, "idle");
        return;
      }
      if (untrack(() => saving() || conflict() || (editing() && hasChanges()))) return;
      if (current.version >= untrack(draft.base).version) draft.setBase(nextBase);
    },
    { defer: true },
  );

  async function confirmProposal() {
    if (!ownsEditor()) return;
    draft.cancel();
    const parsed = ticketDocumentInput.safeParse({
      commandId: crypto.randomUUID(),
      expectedVersion: proposal()?.base.version,
      expectedDocumentId: proposal()?.base.documentId,
      requirementRevisionId: proposal()?.base.revisionId,
      title: title().trim(),
      description: description().trim(),
      requirement: currentRequirement(),
    });
    if (!parsed.success) {
      if (["dirty", "failed", "idle", "saved"].includes(draft.phase()))
        draft.setError(t("tickets.proposalValidationError"));
      return;
    }
    const wasEditing = editing();
    draft.markSaving(wasEditing);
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
        const nextBase = baseFromSaved(saved);
        const submittedSnap = {
          title: parsed.data.title,
          description: parsed.data.description,
          requirement: parsed.data.requirement,
        };
        if (JSON.stringify(submittedSnap) !== JSON.stringify(currentSnapshot())) {
          draft.rebase(nextBase, "dirty");
          draft.schedule();
        } else {
          p.drafts.delete(ownerTicketID);
          draft.replace(undefined, nextBase, "saved");
        }
      }
    } finally {
      if (!settled && ownsEditor()) draft.resetPhase(wasEditing ? "dirty" : "idle");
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
    title,
    setTitle: (next: string) =>
      draft.setValue({ ...untrack(fields), title: next }, { schedule: false, markDirty: false }),
    description,
    summary,
    bodyMarkdown,
    updateBody(markdown: string) {
      const wasSeparate = separateSummary();
      draft.setValue(
        {
          ...untrack(fields),
          body: markdown,
          ...(!wasSeparate ? { description: parseBody(markdown).summary } : {}),
        },
        { schedule: false },
      );
    },
    updateDescription(next: string) {
      const cur = untrack(fields);
      draft.setValue(
        !p.latestRevision && !proposal()
          ? {
              ...cur,
              description: next,
              body: formatRequirementMarkdown({ ...parsedRequirement(), summary: next }),
            }
          : { ...cur, description: next },
        { schedule: false, markDirty: false },
      );
    },
    retainDraft,
    scheduleAutosave: () => draft.schedule(),
    keepMyDraft: () => {
      draft.rebase(liveBase(), "dirty");
      queueMicrotask(() => void draft.save());
    },
    useSavedVersion: () => {
      p.drafts.delete(ownerTicketID);
      draft.replace(undefined, liveBase(), "idle");
    },
    beginEditing: () => draft.markDirty(),
    saveChanges: async () => {
      await draft.save();
    },
    confirmProposal,
    restoreRevision: async (revision: RequirementRevisionView) => {
      if (!ownsEditor() || !canEditSpecification()) return;
      draft.cancel();
      const nextDesc = revision.description ?? p.current.ticket.description;
      draft.setValue(
        {
          title: revision.title ?? p.current.ticket.title,
          description: nextDesc,
          body: formatRequirementMarkdown(
            parseRequirement(revision) ?? {
              summary: nextDesc,
              acceptanceCriteria: [],
              nonGoals: [],
            },
          ),
        },
        { schedule: false },
      );
      await Promise.resolve();
      if (ownsEditor()) await draft.save();
    },
  };
}

export type TicketDraftController = ReturnType<typeof createTicketDraft>;
