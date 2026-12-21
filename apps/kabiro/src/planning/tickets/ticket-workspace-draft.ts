import { createMemo, createSignal, onCleanup, onSettled, untrack } from "solid-js";
import {
  parseRequirementMarkdown,
  type RequirementContent,
  ticketDocumentInput,
} from "#domain/requirement";
import { t } from "../../app/i18n/client";
import { createChangeEffect } from "../../shared/change-effect";
import { createAutosave } from "../document-draft";
import type { TicketDocumentSave } from "./contracts";
import {
  canEditTicketSpecification,
  normalizedRequirement,
  parseRequirement,
  type RequirementRevisionView,
  sameRequirement,
  type TicketWorkspaceProps,
} from "./ticket-workspace-types";

export { parseRequirementMarkdown };

type Fields = { title: string; description: string; body: string };
type Base = {
  expectedVersion: number;
  expectedDocumentId: string | null;
  requirementRevisionId: string | null;
};

const mdList = (h: string, p: string, xs: readonly string[]) => {
  const items = xs.map((i) => i.trim()).filter(Boolean);
  return items.length
    ? `${h}\n\n${items.map((x) => `${p}${x.replace(/\r\n?/g, "\n").replaceAll("\n", "\n  ")}`).join("\n")}`
    : "";
};
export const formatRequirementMarkdown = (r: RequirementContent): string =>
  [
    r.summary.trim(),
    mdList("## Acceptance criteria", "- [ ] ", r.acceptanceCriteria),
    mdList("## Out of scope", "- ", r.nonGoals),
  ]
    .filter(Boolean)
    .join("\n\n");

const parseBody = (md: string) =>
  parseRequirementMarkdown(md, { includeStandaloneCheckboxes: false });
const savedBase = (s: TicketDocumentSave): Base => ({
  expectedVersion: s.ticketVersion,
  expectedDocumentId: s.id,
  requirementRevisionId: s.requirementRevisionId,
});

export function createTicketDraft({ props: p }: { props: TicketWorkspaceProps }) {
  const ownerID = untrack(() => p.current.ticket.id);
  let disposed = false;

  const ownsEditor = () => !disposed && p.current.ticket.id === ownerID;
  const canEdit = () => canEditTicketSpecification(p.current.ticket);
  const proposal = () =>
    p.current.proposal?.base.version === p.current.ticket.version ? p.current.proposal : undefined;
  const currentDocument = () => p.current.documentRevisions[0];
  const originalReq = (): RequirementContent => {
    const raw = p.current.ticket.currentContent;
    const fromCurrent = raw ? parseRequirement({ canonicalContent: raw }) : undefined;
    const doc = currentDocument();
    return (
      fromCurrent ??
      (doc ? parseRequirement(doc) : p.latestRequirement) ?? {
        summary: p.current.ticket.description,
        acceptanceCriteria: [],
        nonGoals: [],
      }
    );
  };
  const liveBase = (): Base => ({
    expectedVersion: p.current.ticket.version,
    expectedDocumentId: currentDocument()?.id ?? null,
    requirementRevisionId: p.latestRevision?.id ?? null,
  });
  const sourceFields = createMemo<Fields>(() => {
    const a = proposal();
    return {
      title: a?.ticket.title ?? p.current.ticket.title,
      description: a?.ticket.description ?? p.current.ticket.description,
      body: formatRequirementMarkdown(a?.requirement ?? originalReq()),
    };
  });

  const retained = untrack(() => {
    const r = p.drafts.get(ownerID);
    const s = r ? sourceFields() : undefined;
    const keep = Boolean(
      r &&
        s &&
        r.proposalEntryId === proposal()?.id &&
        (r.title.trim() !== s.title.trim() ||
          r.description.trim() !== s.description.trim() ||
          !sameRequirement(r.requirement, normalizedRequirement(parseBody(s.body)))),
    );
    if (r && !keep) p.drafts.delete(ownerID);
    return keep ? r : undefined;
  });

  let pinnedBase: Base | undefined = retained
    ? {
        expectedVersion: retained.expectedVersion ?? untrack(liveBase).expectedVersion,
        expectedDocumentId: retained.expectedDocumentId ?? null,
        requirementRevisionId: retained.requirementRevisionId ?? null,
      }
    : undefined;
  let lastFields: Fields | undefined = retained
    ? {
        title: retained.title,
        description: retained.description,
        body: formatRequirementMarkdown(retained.requirement),
      }
    : undefined;
  let lastProposalID: string | undefined = untrack(() => proposal()?.id);

  const [value, setValue] = createSignal<Fields | undefined>(lastFields);
  const autosave = createAutosave(650, saveChanges, retained ? "dirty" : "idle");

  const currentBase = (): Base => {
    const live = untrack(liveBase);
    if (!pinnedBase) return live;
    if (untrack(autosave.editing) || pinnedBase.expectedVersion > live.expectedVersion)
      return pinnedBase;
    pinnedBase = undefined;
    return live;
  };
  const fields = () => value() ?? sourceFields();
  const parsedReq = createMemo(() => parseBody(fields().body));
  const currentReq = () => normalizedRequirement(parsedReq());
  const separateSummary = () =>
    Boolean((p.latestRevision || proposal()) && parsedReq().summary !== fields().description);
  const snapshot = (f = fields()) => ({
    title: f.title.trim(),
    description: f.description.trim(),
    requirement: f === fields() ? currentReq() : normalizedRequirement(parseBody(f.body)),
  });
  const hasChanges = () =>
    fields().title.trim() !== p.current.ticket.title ||
    fields().description.trim() !== p.current.ticket.description ||
    (canEdit() && !sameRequirement(currentReq(), originalReq()));

  function retainDraft(explicitFields?: Fields, forceEditing = false) {
    if (!forceEditing && !untrack(autosave.editing)) return void p.drafts.delete(ownerID);
    const f = explicitFields ?? lastFields;
    if (!f) return;
    pinnedBase ??= currentBase();
    const propID = disposed ? lastProposalID : untrack(() => proposal()?.id);
    lastProposalID = propID;
    p.drafts.set(ownerID, {
      title: f.title,
      description: f.description,
      ...pinnedBase,
      ...(propID ? { proposalEntryId: propID } : {}),
      requirement: parseBody(f.body),
    });
  }
  onCleanup(() => {
    disposed = true;
    retainDraft();
  });

  const scheduleAutosave = () => {
    autosave.cancel();
    if (!ownsEditor()) return;
    retainDraft(undefined, Boolean(lastFields));
    if (!proposal() && !autosave.conflict()) autosave.schedule();
  };

  function handleUnsaved(subBase: Base, wasEditing: boolean, isProposal: boolean) {
    if (isProposal) return autosave.setPhase(wasEditing ? "dirty" : "idle");
    const live = untrack(liveBase);
    const conflict = subBase.expectedVersion !== live.expectedVersion;
    autosave.setPhase(
      conflict ? "conflict" : "dirty",
      t(conflict ? "tickets.saveConflictError" : "tickets.saveFailedError"),
    );
    retainDraft(undefined, true);
  }

  function applySaved(saved: TicketDocumentSave, submitted: ReturnType<typeof snapshot>) {
    pinnedBase = savedBase(saved);
    if (JSON.stringify(submitted) !== JSON.stringify(snapshot())) {
      autosave.setPhase("dirty");
      retainDraft(undefined, true);
      return true;
    }
    p.drafts.delete(ownerID);
    lastFields = undefined;
    setValue(undefined);
    autosave.setPhase("saved");
    return false;
  }

  function updateDetached(saved: TicketDocumentSave | undefined, subBase: Base) {
    const prev = saved ? p.drafts.get(ownerID) : undefined;
    if (saved && prev?.expectedVersion === subBase.expectedVersion)
      p.drafts.set(ownerID, { ...prev, ...savedBase(saved) });
  }

  async function persist(
    run: () => Promise<TicketDocumentSave | undefined>,
    subBase: Base,
    submitted: ReturnType<typeof snapshot>,
    isProposal = false,
  ) {
    let reschedule = false;
    await autosave.run(ownerID, submitted, async (wasEditing) => {
      try {
        const saved = await run();
        if (!ownsEditor()) return updateDetached(saved, subBase);
        if (!saved) return handleUnsaved(subBase, wasEditing, isProposal);
        reschedule = applySaved(saved, submitted);
      } catch (cause) {
        if (ownsEditor()) autosave.setPhase(wasEditing ? "dirty" : "idle");
        throw cause;
      }
    });
    if (reschedule && ownsEditor()) scheduleAutosave();
  }

  async function saveChanges(): Promise<void> {
    if (!ownsEditor() || autosave.saving() || proposal() || autosave.conflict() || !hasChanges())
      return;
    const [subVal, subBase] = [untrack(fields), currentBase()];
    if (!subVal.title.trim()) return autosave.setPhase("dirty", t("tickets.saveTitleRequired"));
    const submitted = snapshot(subVal);
    await persist(
      () => p.onSaveDocument({ ...submitted, ...subBase }, ownerID),
      subBase,
      submitted,
    );
  }

  if (retained && !untrack(() => proposal()?.id)) onSettled(scheduleAutosave);

  createChangeEffect(
    () => proposal()?.id,
    (id) => {
      lastProposalID = id;
      if (p.drafts.get(ownerID)?.proposalEntryId === id || (untrack(autosave.editing) && !id))
        return;
      pinnedBase = undefined;
      lastFields = undefined;
      setValue(undefined);
      autosave.setPhase("idle");
      p.drafts.delete(ownerID);
    },
    { defer: true },
  );

  const setFields = (next: Fields, dirty = false) => {
    pinnedBase ??= currentBase();
    lastFields = next;
    setValue(next);
    if (dirty) autosave.markDirty();
    retainDraft(next, dirty);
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
      setFields({
        ...cur,
        description,
        ...(!p.latestRevision && !proposal()
          ? { body: formatRequirementMarkdown({ ...parsedReq(), summary: description }) }
          : {}),
      });
    },
    retainDraft,
    scheduleAutosave,
    keepMyDraft: () => {
      pinnedBase = untrack(liveBase);
      autosave.setPhase("dirty");
      retainDraft();
      queueMicrotask(() => void saveChanges());
    },
    useSavedVersion: () => {
      p.drafts.delete(ownerID);
      pinnedBase = undefined;
      lastFields = undefined;
      setValue(undefined);
      autosave.setPhase("idle");
    },
    beginEditing: () => autosave.markDirty(),
    saveChanges,
    confirmProposal: async () => {
      if (!ownsEditor()) return;
      autosave.cancel();
      const [prop, submitted] = [proposal(), snapshot()];
      const valid = ticketDocumentInput.safeParse({
        commandId: crypto.randomUUID(),
        expectedVersion: prop?.base.version,
        expectedDocumentId: prop?.base.documentId,
        requirementRevisionId: prop?.base.revisionId,
        ...submitted,
      }).success;
      if (!valid) return autosave.setError(t("tickets.proposalValidationError"));
      await persist(
        () => p.onConfirmRequirements(submitted, ownerID),
        currentBase(),
        submitted,
        true,
      );
    },
    restoreRevision: async (rev: RequirementRevisionView) => {
      if (!ownsEditor() || !canEdit()) return;
      autosave.cancel();
      const d = rev.description ?? p.current.ticket.description;
      setFields(
        {
          title: rev.title ?? p.current.ticket.title,
          description: d,
          body: formatRequirementMarkdown(
            parseRequirement(rev) ?? { summary: d, acceptanceCriteria: [], nonGoals: [] },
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
