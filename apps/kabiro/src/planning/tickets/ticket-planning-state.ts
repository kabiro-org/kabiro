import { z } from "zod";
import { type TechnicalDesignContent, technicalDesignContentInput } from "#domain/requirement";
import { technicalDesignProblem } from "../../agents/conversations/client";
import type { TechnicalDesignRevision } from "../../coding/change/contracts";
import { markdownHTML } from "../editor/client";

const PROTECTED_OR_FOOTNOTE =
  /(<pre\b[^>]*>[\s\S]*?<\/pre>|<code\b[^>]*>[\s\S]*?<\/code>|<[^>]+>)|\[\^(\d{1,2})\]/gi;

export function formatTechnicalDesignHTML(
  markdown: string,
  citations: readonly TechnicalDesignRevision["citations"][number][] = [],
): string {
  const references = citations.map((c, i) => ({
    reference: c.reference ?? i + 1,
    label:
      c.source === "code" && c.path
        ? `${c.path}${c.commitSha ? ` · ${c.commitSha.slice(0, 8)}` : ""}`
        : c.label,
  }));
  return markdownHTML(markdown, true, references).replace(
    PROTECTED_OR_FOOTNOTE,
    (match, protectedSegment: string | undefined, reference: string | undefined) =>
      protectedSegment || !reference
        ? match
        : `&#8288;<sup class="ticket-citation-ref" aria-label="Reference ${reference}">${reference}</sup>`,
  );
}

// Private drafts may be incomplete or contain a syntax error. Only the stronger
// domain schema can authorize a save or a render.
const technicalDraftInput = technicalDesignContentInput.extend({
  context: z.string().max(12_000),
  proposedChanges: z.string().max(12_000),
  validation: z
    .array(
      z.strictObject({ criterion: z.number().int().min(1).max(100), check: z.string().max(2_000) }),
    )
    .max(100),
  diagrams: z
    .array(
      z.strictObject({
        title: z.string().max(160),
        description: z.string().max(2_000),
        source: z.string().max(16_000),
      }),
    )
    .max(2),
});

export type TechnicalDesignEditorState =
  | { kind: "viewing" }
  | { kind: "editing"; baseID: string; draft: TechnicalDesignContent; error?: string | undefined }
  | { kind: "saving"; baseID: string; draft: TechnicalDesignContent };

export function beginTechnicalDesignEdit(
  storageKey: string,
  revision: TechnicalDesignRevision,
): TechnicalDesignEditorState {
  let draft = revision.content;
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) ?? "null");
    const content = technicalDraftInput.safeParse(saved?.content);
    if (saved?.id === revision.id && content.success) draft = content.data;
  } catch {
    /* A corrupt draft never replaces the saved design. */
  }
  return { kind: "editing", baseID: revision.id, draft };
}

export function validateTechnicalDesignForSave(
  state: Extract<TechnicalDesignEditorState, { kind: "editing" }>,
  currentRevisionID: string,
): { ok: true; data: TechnicalDesignContent } | { ok: false; error: string } {
  const clean = (lines: readonly string[]) => lines.map((l) => l.trim()).filter(Boolean);
  const parsed = technicalDesignContentInput.safeParse({
    ...state.draft,
    decisions: clean(state.draft.decisions),
    assumptions: clean(state.draft.assumptions),
    risks: clean(state.draft.risks),
  });
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return {
      ok: false,
      error: issue ? technicalDesignProblem(issue) : "Complete the technical design before saving.",
    };
  }
  return state.baseID !== currentRevisionID
    ? { ok: false, error: "The technical design changed elsewhere. Your draft is retained." }
    : { ok: true, data: parsed.data };
}
