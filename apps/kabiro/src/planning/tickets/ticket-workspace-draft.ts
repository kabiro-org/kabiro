import { createMemo, createSignal, onCleanup, onSettled, untrack } from "solid-js";
import {
  parseRequirementMarkdown,
  type RequirementContent,
  ticketDocumentInput,
} from "#domain/requirement";
import { t } from "../../app/i18n/client";
import { createChangeEffect } from "../../shared/change-effect";
import { createAutosave } from "../document-draft";
import type { TicketDocumentSave, TicketDraft } from "./contracts";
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

  const [value, setValue] = createSignal<DraftFields | undefined>(
    restoreRetained && retained
      ? {
          title: retained.title,
          description: retained.description,
          body: formatRequirementMarkdown(retained.requirement),
        }
      : undefined,
  );
  const [base, setBase] = createSignal<DraftBase>(
    restoreRetained && retained
      ? {
          version: retained.expectedVersion ?? untrack(() => p.current.ticket.version),
          documentID: retained.expectedDocumentId ?? null,
          revisionID: retained.requirementRevisionId ?? null,
        }
      : untrack(liveBase),
  );
  const autosave = createAutosave(650, saveChanges, restoreRetained ? "dirty" : "idle");

  const fields = () => value() ?? sourceFields();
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
    if (!untrack(autosave.editing)) return void p.drafts.delete(ownerID);
    const [b, f, prop] = [untrack(base), untrack(fields), untrack(proposal)];
    p.drafts.set(ownerID, {
      title: f.title,
      description: f.description,
      expectedVersion: b.version,
      expectedDocumentId: b.documentID,
      requirementRevisionId: b.revisionID,
      ...(prop ? { proposalEntryId: prop.id } : {}),
      requirement: untrack(parsedReq),
    });
  }

  onCleanup(() => {
    disposed = true;
    retainDraft();
  });

  const scheduleAutosave = () => {
    autosave.cancel();
    if (!ownsEditor()) return;
    retainDraft();
    if (!proposal() && !autosave.conflict()) autosave.schedule();
  };

  function applySaved(saved: TicketDocumentSave, submitted: DraftSnapshot): boolean {
    setBase(baseFromSaved(saved));
    if (JSON.stringify(submitted) !== JSON.stringify(currentSnapshot())) {
      autosave.setPhase("dirty");
      retainDraft();
      return true;
    }
    p.drafts.delete(ownerID);
    setValue(undefined);
    autosave.setPhase("saved");
    return false;
  }

  function updateDetachedDraft(saved: TicketDocumentSave | undefined, subBase: DraftBase) {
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
  }

  function handleUnsavedResult() {
    const b = untrack(base);
    const conflict =
      b.version !== p.current.ticket.version || b.documentID !== (currentDocument()?.id ?? null);
    autosave.setPhase(
      conflict ? "conflict" : "dirty",
      t(conflict ? "tickets.saveConflictError" : "tickets.saveFailedError"),
    );
    retainDraft();
  }

  async function saveChanges(): Promise<void> {
    if (!ownsEditor() || autosave.saving() || proposal() || autosave.conflict() || !hasChanges())
      return;
    const [subVal, subBase] = [untrack(fields), untrack(base)];
    if (!subVal.title.trim()) return autosave.setPhase("dirty", t("tickets.saveTitleRequired"));
    const submitted = snapOf(subVal);
    let reschedule = false;
    await autosave.run(ownerID, subVal, async (wasEditing) => {
      try {
        const saved = await p.onSaveDocument(
          {
            ...submitted,
            expectedVersion: subBase.version,
            expectedDocumentId: subBase.documentID,
            requirementRevisionId: subBase.revisionID,
          },
          ownerID,
        );
        if (!ownsEditor()) return updateDetachedDraft(saved, subBase);
        if (!saved) return handleUnsavedResult();
        reschedule = applySaved(saved, submitted);
      } catch (cause) {
        if (ownsEditor()) autosave.setPhase(wasEditing ? "dirty" : "idle");
        throw cause;
      }
    });
    if (reschedule && ownsEditor()) scheduleAutosave();
  }

  if (restoreRetained && !initialProposalID) onSettled(scheduleAutosave);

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
          (untrack(autosave.editing) && !cur.proposalID)
        )
          return;
        setBase(nextBase);
        setValue(undefined);
        autosave.setPhase("idle");
        return retainDraft();
      }
      if (
        untrack(
          () => autosave.saving() || autosave.conflict() || (autosave.editing() && hasChanges()),
        )
      )
        return;
      if (cur.version >= untrack(base).version) setBase(nextBase);
    },
    { defer: true },
  );

  async function confirmProposal() {
    if (!ownsEditor()) return;
    autosave.cancel();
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
    if (!parsed.success) return autosave.setError(t("tickets.proposalValidationError"));
    const submittedReq = currentReq();
    const wasEditing = autosave.editing();
    autosave.markSaving(wasEditing);
    let settled = false;
    try {
      const saved = await p.onConfirmRequirements(
        {
          title: parsed.data.title,
          description: parsed.data.description,
          requirement: submittedReq,
        },
        ownerID,
      );
      if (saved && ownsEditor()) {
        settled = true;
        if (
          applySaved(saved, {
            title: parsed.data.title,
            description: parsed.data.description,
            requirement: submittedReq,
          })
        )
          scheduleAutosave();
      }
    } finally {
      if (!settled && ownsEditor()) autosave.setPhase(wasEditing ? "dirty" : "idle");
    }
  }

  const setFields = (next: DraftFields, markDirty = false) => {
    setValue(next);
    if (markDirty) autosave.markDirty();
    retainDraft();
  };

  return {
    ownsEditor,
    editing: autosave.editing,
    editorError: () => (autosave.saving() ? "" : autosave.error()),
    conflict: autosave.conflict,
    saving: autosave.saving,
    savedDocument: autosave.saved,
    proposal,
    currentDocument,
    separateSummary,
    hasChanges,
    title: () => fields().title,
    setTitle: (title: string) => setFields({ ...untrack(fields), title }),
    description: () => fields().description,
    summary: () => parsedReq().summary,
    bodyMarkdown: () => fields().body,
    updateBody: (body: string) =>
      setFields(
        {
          ...untrack(fields),
          body,
          ...(!separateSummary() ? { description: parseBody(body).summary } : {}),
        },
        true,
      ),
    updateDescription: (description: string) => {
      const cur = untrack(fields);
      setFields(
        !p.latestRevision && !proposal()
          ? {
              ...cur,
              description,
              body: formatRequirementMarkdown({ ...parsedReq(), summary: description }),
            }
          : { ...cur, description },
      );
    },
    retainDraft,
    scheduleAutosave,
    keepMyDraft: () => {
      setBase(liveBase());
      autosave.setPhase("dirty");
      retainDraft();
      queueMicrotask(() => void saveChanges());
    },
    useSavedVersion: () => {
      p.drafts.delete(ownerID);
      setBase(liveBase());
      setValue(undefined);
      autosave.setPhase("idle");
    },
    beginEditing: () => autosave.markDirty(),
    saveChanges,
    confirmProposal,
    restoreRevision: async (rev: RequirementRevisionView) => {
      if (!ownsEditor() || !canEdit()) return;
      autosave.cancel();
      const nextDesc = rev.description ?? p.current.ticket.description;
      setFields(
        {
          title: rev.title ?? p.current.ticket.title,
          description: nextDesc,
          body: formatRequirementMarkdown(
            parseRequirement(rev) ?? { summary: nextDesc, acceptanceCriteria: [], nonGoals: [] },
          ),
        },
        true,
      );
      await Promise.resolve();
      if (ownsEditor()) await saveChanges();
    },
  };
}

export type TicketDraftController = ReturnType<typeof createTicketDraft>;
