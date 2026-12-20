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

const formatList = (heading: string, prefix: string, items: readonly string[]) => {
  const clean = items.map((i) => i.trim()).filter(Boolean);
  if (!clean.length) return "";
  return `${heading}\n\n${clean
    .map((item) =>
      item
        .replace(/\r\n?/g, "\n")
        .split("\n")
        .map((line, i) => (i === 0 ? `${prefix}${line}` : `  ${line}`))
        .join("\n"),
    )
    .join("\n")}`;
};

export const formatRequirementMarkdown = (req: RequirementContent): string =>
  [
    req.summary.trim(),
    formatList("## Acceptance criteria", "- [ ] ", req.acceptanceCriteria),
    formatList("## Out of scope", "- ", req.nonGoals),
  ]
    .filter(Boolean)
    .join("\n\n");

const parseBody = (md: string) =>
  parseRequirementMarkdown(md, { includeStandaloneCheckboxes: false });
const baseFromSaved = (s: TicketDocumentSave): DraftBase => ({
  version: s.ticketVersion,
  documentID: s.id,
  revisionID: s.requirementRevisionId,
});
const snapOf = (f: DraftFields): DraftSnapshot => ({
  title: f.title.trim(),
  description: f.description.trim(),
  requirement: normalizedRequirement(parseBody(f.body)),
});
const matchesSnap = (d: TicketDraft, s: DraftSnapshot) =>
  d.title.trim() === s.title &&
  d.description.trim() === s.description &&
  sameRequirement(d.requirement, s.requirement);

export function createTicketDraft(options: { props: TicketWorkspaceProps }) {
  const p = options.props;
  const ownerID = untrack(() => p.current.ticket.id);
  let disposed = false;

  const ownsEditor = () => !disposed && p.current.ticket.id === ownerID;
  const canEdit = () => canEditTicketSpecification(p.current.ticket);
  const proposal = () =>
    p.current.proposal?.base.version === p.current.ticket.version ? p.current.proposal : undefined;
  const currentDocument = () => p.current.documentRevisions[0];
  const originalReq = (): RequirementContent => {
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
      requirement: active?.requirement ?? originalReq(),
    };
  };
  const liveBase = (): DraftBase => ({
    version: p.current.ticket.version,
    documentID: currentDocument()?.id ?? null,
    revisionID: p.latestRevision?.id ?? null,
  });

  const initialProposalID = untrack(() => proposal()?.id);
  const retained = untrack(() => p.drafts.get(ownerID));
  const restoreRetained = Boolean(
    retained &&
      retained.proposalEntryId === initialProposalID &&
      !matchesSnap(retained, untrack(draftSource)),
  );
  if (retained && !restoreRetained) p.drafts.delete(ownerID);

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
    activeKey: () => (ownsEditor() ? ownerID : undefined),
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
    save: (val, b) =>
      p.onSaveDocument(
        {
          ...snapOf(val ?? untrack(sourceFields)),
          expectedVersion: b.version,
          expectedDocumentId: b.documentID,
          requirementRevisionId: b.revisionID,
        },
        ownerID,
      ),
    onSaved: (saved, { value: subVal, base: subBase }, isActive) => {
      if (!isActive) {
        const prev = saved ? p.drafts.get(ownerID) : undefined;
        if (
          saved &&
          prev &&
          prev.expectedVersion === subBase.version &&
          prev.expectedDocumentId === subBase.documentID &&
          prev.requirementRevisionId === subBase.revisionID
        )
          p.drafts.set(ownerID, {
            ...prev,
            expectedVersion: saved.ticketVersion,
            expectedDocumentId: saved.id,
            requirementRevisionId: saved.requirementRevisionId,
          });
        return;
      }
      if (!saved) {
        const b = untrack(draft.base);
        return b.version !== p.current.ticket.version ||
          b.documentID !== (currentDocument()?.id ?? null)
          ? { conflict: t("tickets.saveConflictError") }
          : { error: t("tickets.saveFailedError"), phase: "dirty" };
      }
      const nextBase = baseFromSaved(saved);
      if (
        JSON.stringify(snapOf(subVal ?? untrack(sourceFields))) !==
        JSON.stringify(currentSnapshot())
      )
        return { base: nextBase, phase: "dirty", reschedule: true };
      p.drafts.delete(ownerID);
      return { base: nextBase, value: undefined, phase: "saved", reschedule: false };
    },
  });

  const fields = () => draft.value() ?? sourceFields();
  const parsedReq = createMemo(() => parseBody(fields().body));
  const separateSummary = () =>
    Boolean((p.latestRevision || proposal()) && parsedReq().summary !== fields().description);
  const currentReq = (): RequirementContent => normalizedRequirement(parsedReq());
  const currentSnapshot = (): DraftSnapshot => ({
    title: fields().title.trim(),
    description: fields().description.trim(),
    requirement: currentReq(),
  });
  const hasChanges = () =>
    fields().title.trim() !== p.current.ticket.title ||
    fields().description.trim() !== p.current.ticket.description ||
    (canEdit() && !sameRequirement(currentReq(), originalReq()));

  function retainDraft() {
    if (!untrack(draft.editing)) return void p.drafts.delete(ownerID);
    const [b, f] = [untrack(draft.base), untrack(fields)];
    p.drafts.set(ownerID, {
      title: f.title,
      description: f.description,
      expectedVersion: b.version,
      expectedDocumentId: b.documentID,
      requirementRevisionId: b.revisionID,
      ...(untrack(proposal) ? { proposalEntryId: untrack(proposal)?.id } : {}),
      requirement: untrack(parsedReq),
    });
  }

  if (restoreRetained && !initialProposalID) onSettled(() => draft.schedule());

  createChangeEffect(
    () => ({ ...liveBase(), proposalID: proposal()?.id }),
    (cur, prev) => {
      const nextBase: DraftBase = {
        version: cur.version,
        documentID: cur.documentID,
        revisionID: cur.revisionID,
      };
      if (prev && cur.proposalID !== prev.proposalID) {
        if (
          p.drafts.get(ownerID)?.proposalEntryId === cur.proposalID ||
          (untrack(draft.editing) && !cur.proposalID)
        )
          return;
        return draft.replace(undefined, nextBase, "idle");
      }
      if (untrack(() => draft.saving() || draft.conflict() || (draft.editing() && hasChanges())))
        return;
      if (cur.version >= untrack(draft.base).version) draft.setBase(nextBase);
    },
    { defer: true },
  );

  async function confirmProposal() {
    if (!ownsEditor()) return;
    draft.cancel();
    const prop = proposal();
    const parsed = ticketDocumentInput.safeParse({
      commandId: crypto.randomUUID(),
      expectedVersion: prop?.base.version,
      expectedDocumentId: prop?.base.documentId,
      requirementRevisionId: prop?.base.revisionId,
      title: fields().title.trim(),
      description: fields().description.trim(),
      requirement: currentReq(),
    });
    if (!parsed.success) return draft.setError(t("tickets.proposalValidationError"));
    const wasEditing = draft.editing();
    draft.markSaving(wasEditing);
    let settled = false;
    try {
      const saved = await p.onConfirmRequirements(
        {
          title: parsed.data.title,
          description: parsed.data.description,
          requirement: currentReq(),
        },
        ownerID,
      );
      if (saved && ownsEditor()) {
        settled = true;
        const nextBase = baseFromSaved(saved);
        if (
          JSON.stringify({
            title: parsed.data.title,
            description: parsed.data.description,
            requirement: parsed.data.requirement,
          }) !== JSON.stringify(currentSnapshot())
        ) {
          draft.rebase(nextBase, "dirty");
          draft.schedule();
        } else {
          p.drafts.delete(ownerID);
          draft.replace(undefined, nextBase, "saved");
        }
      }
    } finally {
      if (!settled && ownsEditor()) draft.resetPhase(wasEditing ? "dirty" : "idle");
    }
  }

  return {
    ownsEditor,
    editing: draft.editing,
    editorError: () => (draft.saving() ? "" : draft.error()),
    conflict: draft.conflict,
    saving: draft.saving,
    savedDocument: draft.saved,
    proposal,
    currentDocument,
    separateSummary,
    hasChanges,
    title: () => fields().title,
    setTitle: (title: string) =>
      draft.setValue({ ...untrack(fields), title }, { schedule: false, markDirty: false }),
    description: () => fields().description,
    summary: () => parsedReq().summary,
    bodyMarkdown: () => fields().body,
    updateBody: (body: string) =>
      draft.setValue(
        {
          ...untrack(fields),
          body,
          ...(!separateSummary() ? { description: parseBody(body).summary } : {}),
        },
        { schedule: false },
      ),
    updateDescription: (description: string) => {
      const cur = untrack(fields);
      draft.setValue(
        !p.latestRevision && !proposal()
          ? {
              ...cur,
              description,
              body: formatRequirementMarkdown({ ...parsedReq(), summary: description }),
            }
          : { ...cur, description },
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
      p.drafts.delete(ownerID);
      draft.replace(undefined, liveBase(), "idle");
    },
    beginEditing: () => draft.markDirty(),
    saveChanges: async () => {
      await draft.save();
    },
    confirmProposal,
    restoreRevision: async (rev: RequirementRevisionView) => {
      if (!ownsEditor() || !canEdit()) return;
      draft.cancel();
      const nextDesc = rev.description ?? p.current.ticket.description;
      draft.setValue(
        {
          title: rev.title ?? p.current.ticket.title,
          description: nextDesc,
          body: formatRequirementMarkdown(
            parseRequirement(rev) ?? { summary: nextDesc, acceptanceCriteria: [], nonGoals: [] },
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
