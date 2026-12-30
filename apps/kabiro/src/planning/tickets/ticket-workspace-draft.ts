import { createMemo, untrack } from "solid-js";
import { parseRequirementMarkdown, type RequirementContent } from "#domain/requirement";
import { t } from "../../app/i18n/client";
import { createDocumentSync } from "../document-draft";
import { requirementContent } from "../projects/contracts";
import type { TicketDocumentSave, TicketDraft } from "./contracts";
import {
  canEditTicketSpecification,
  normalizedRequirement,
  sameRequirement,
  type TicketView,
} from "./ticket-section-state";

export { parseRequirementMarkdown };

type Fields = { title: string; description: string; body: string };
type Base = { expectedVersion: number };

export type TicketDraftInput = {
  ticket: () => TicketView;
  editOpts?: () => { changeState?: string | undefined; inReview?: boolean | undefined };
  requirement: () => RequirementContent | null | undefined;
  drafts: Map<string, TicketDraft>;
  onSaveDocument: (input: TicketDraft, ticketID: string) => Promise<TicketDocumentSave | undefined>;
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

const sameFields = (a: Fields, b: Fields) =>
  a.title.trim() === b.title.trim() &&
  a.description.trim() === b.description.trim() &&
  sameRequirement(parseBody(a.body), parseBody(b.body));

const toPayload = (f: Fields, b: Base): TicketDraft => ({
  title: f.title.trim(),
  description: f.description.trim(),
  requirement: normalizedRequirement(parseBody(f.body)),
  ...b,
});

export function createTicketDraft(input: TicketDraftInput) {
  const canEdit = () => canEditTicketSpecification(input.ticket(), input.editOpts?.());
  const originalReq = (): RequirementContent => {
    const tk = input.ticket();
    return (
      input.requirement() ??
      requirementContent(tk.currentContent, true) ?? {
        summary: tk.description,
        acceptanceCriteria: [],
        nonGoals: [],
      }
    );
  };
  const sourceFields = createMemo<Fields>(() => {
    const tk = input.ticket();
    return {
      title: tk.title,
      description: tk.description,
      body: formatRequirementMarkdown(originalReq()),
    };
  });
  const liveBase = (): Base => ({ expectedVersion: input.ticket().version });

  const sync = createDocumentSync<Fields, Base>({
    delayMs: 650,
    key: () => input.ticket().id,
    source: () => ({ value: sourceFields(), base: liveBase() }),
    isEqual: sameFields,
    isNewerBase: (next, cur) => next.expectedVersion > cur.expectedVersion,
    sameBase: (a, b) => a.expectedVersion === b.expectedVersion,
    canAutoSave: () => true,
    validate: (f) => (!f.title.trim() ? t("tickets.saveTitleRequired") : undefined),
    loadRetained: (id) => {
      const r = input.drafts.get(id);
      if (!r) return undefined;
      return {
        value: {
          title: r.title,
          description: r.description,
          body: formatRequirementMarkdown(r.requirement),
        },
        base: { expectedVersion: r.expectedVersion ?? untrack(liveBase).expectedVersion },
      };
    },
    saveRetained: (id, snap) => {
      if (!snap) return void input.drafts.delete(id);
      input.drafts.set(id, {
        title: snap.value.title,
        description: snap.value.description,
        ...snap.base,
        requirement: parseBody(snap.value.body),
      });
    },
    save: async (id, val, b) => {
      const saved = await input.onSaveDocument(toPayload(val, b), id);
      if (!saved) {
        const conflict = b.expectedVersion !== untrack(liveBase).expectedVersion;
        return {
          ok: false,
          conflict,
          error: t(conflict ? "tickets.saveConflictError" : "tickets.saveFailedError"),
        };
      }
      return { ok: true, base: { expectedVersion: saved.ticketVersion } };
    },
  });

  const fields = () => sync.value() ?? sourceFields();
  const parsedReq = createMemo(() => parseBody(fields().body));
  const separateSummary = () =>
    Boolean(input.requirement() && parsedReq().summary !== fields().description);
  const hasChanges = () => {
    const [f, tk] = [fields(), input.ticket()];
    return (
      f.title.trim() !== tk.title ||
      f.description.trim() !== tk.description ||
      (canEdit() && !sameRequirement(parsedReq(), originalReq()))
    );
  };

  return {
    sync,
    separateSummary,
    hasChanges,
    fields,
    editField(field: keyof Fields, value: string, schedule = true) {
      if (!sync.owns()) return;
      const cur = untrack(fields);
      const next: Fields =
        field === "title"
          ? { ...cur, title: value }
          : field === "body"
            ? {
                ...cur,
                body: value,
                ...(!separateSummary() ? { description: parseBody(value).summary } : {}),
              }
            : {
                ...cur,
                description: value,
                ...(!input.requirement()
                  ? { body: formatRequirementMarkdown({ ...parsedReq(), summary: value }) }
                  : {}),
              };
      sync.edit(next, schedule);
    },
  };
}

export type TicketDraftController = ReturnType<typeof createTicketDraft>;
