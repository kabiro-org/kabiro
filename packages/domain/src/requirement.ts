import { z } from "zod";
import { hasUnique, posInt, sha1Hex, trimmed, trimmedOpt } from "./schema-primitives";

export const requirementContentInput = z.strictObject({
  summary: trimmed(10_000),
  acceptanceCriteria: z
    .array(trimmed(2_000))
    .min(1)
    .max(100)
    .describe(
      "Typically 3–6 concise, verifiable acceptance criteria proportional to the settled scope (max 8 unless the user explicitly specified more distinct requirements). Never pad with unasked edge cases or micro-criteria.",
    ),
  nonGoals: z
    .array(trimmed(2_000))
    .max(100)
    .default([])
    .describe("0–3 concrete exclusions only when needed to prevent likely scope creep; prefer []."),
});
export type RequirementContent = z.infer<typeof requirementContentInput>;

export function isCompleteRequirement(raw: string): boolean {
  try {
    return requirementContentInput.safeParse(JSON.parse(raw)).success;
  } catch {
    return false;
  }
}

export const ticketDocumentInput = z.strictObject({
  commandId: z.uuid(),
  expectedVersion: posInt,
  expectedDocumentId: z.uuid().nullable(),
  requirementRevisionId: z.uuid().nullable(),
  title: trimmed(200),
  description: z.string().max(10_000),
  requirement: z
    .strictObject({
      summary: trimmedOpt(10_000),
      acceptanceCriteria: z.array(trimmedOpt(2_000)).max(100),
      nonGoals: z.array(trimmedOpt(2_000)).max(100),
    })
    .nullable(),
  proposalEntryId: z.uuid().optional(),
});
export type TicketDocumentInput = z.infer<typeof ticketDocumentInput>;

export const ticketFollowUpInput = z.strictObject({
  commandId: z.uuid(),
  expectedDocumentId: z.uuid().nullable(),
  requirementRevisionId: z.uuid(),
});
export type TicketFollowUpInput = z.infer<typeof ticketFollowUpInput>;

const normText = (v: string) =>
  v
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();

export function requirementFormattingKey(canonical: string): string {
  try {
    const p = requirementContentInput.safeParse(JSON.parse(canonical));
    if (!p.success) return normText(canonical);
    return JSON.stringify({
      summary: normText(p.data.summary),
      acceptanceCriteria: p.data.acceptanceCriteria.map(normText),
      nonGoals: p.data.nonGoals.map(normText),
    });
  } catch {
    return normText(canonical);
  }
}

export function canonicalRequirementContent(input: RequirementContent) {
  const c = requirementContentInput.parse(input);
  if (!hasUnique(c.acceptanceCriteria))
    throw new Error("Acceptance criteria must not contain duplicates");
  if (!hasUnique(c.nonGoals)) throw new Error("Non-goals must not contain duplicates");
  return JSON.stringify({
    acceptanceCriteria: c.acceptanceCriteria,
    nonGoals: c.nonGoals,
    summary: c.summary,
  });
}

const shortList = (desc: string) => z.array(trimmed(2_000)).max(20).describe(desc);
export const technicalDesignContentInput = z.strictObject({
  context: trimmed(12_000).describe(
    "2–4 concise bullets citing exact verified file paths and symbols.",
  ),
  proposedChanges: trimmed(12_000).describe(
    "Scannable file-by-file change plan scaled to the change's complexity (1–2 sentences per file for localized work).",
  ),
  decisions: shortList("0–3 real, non-obvious trade-offs only when alternatives exist; prefer []."),
  assumptions: shortList("0–3 non-obvious preconditions; prefer [] over obvious statements."),
  risks: shortList(
    "0–3 concrete failure-mode, migration, or security risks; prefer [] over platitudes.",
  ),
  validation: z
    .array(
      z.strictObject({
        criterion: z.int().min(1).max(100),
        check: trimmed(2_000).describe(
          "One short line or exact executable check for this criterion.",
        ),
      }),
    )
    .min(1)
    .max(100),
});
export type TechnicalDesignContent = z.infer<typeof technicalDesignContentInput>;

export const technicalPlanningBaseInput = z.strictObject({
  requestId: z.uuid().optional(),
  requirementRevisionId: z.uuid(),
  documentId: z.uuid().nullable(),
  previousDesignId: z.uuid().nullable(),
  sourceCommit: sha1Hex,
});
export type TechnicalPlanningBase = z.infer<typeof technicalPlanningBaseInput>;
export const saveTechnicalDesignInput = z.strictObject({
  commandId: z.uuid(),
  expectedRevisionId: z.uuid(),
  content: technicalDesignContentInput,
});

export function validateTechnicalDesignCoverage(
  content: TechnicalDesignContent,
  acceptanceCriteria: readonly string[],
) {
  const covered = new Set(content.validation.map((i) => i.criterion));
  if (
    content.validation.some((i) => i.criterion > acceptanceCriteria.length) ||
    acceptanceCriteria.some((_, idx) => !covered.has(idx + 1))
  )
    throw new Error("Map every acceptance criterion to a concrete validation step.");
}

const ACCEPTANCE_HEADING =
  /^#{1,3}\s+(?:acceptance[ \t]+criteri(?:a|on)|akzeptanzkriteri(?:en|um))\s*$/i;
const NON_GOAL_HEADING =
  /^#{1,3}\s+(?:out[ \t]+of[ \t]+scope|non[-\s]?goals?|exclusions?|nicht[ \t]+im[ \t]+umfang|außerhalb[ \t]+des[ \t]+umfangs|abgrenzung)\s*$/i;
const EMPTY_MARKER = /^(?:[-*+]|\d+[.)]|[-*+]\s+\[[ xX]\]|\[[ xX]\])$/;
const LIST_PREFIX = /^(?:[-*+]\s+\[[ xX]\](?:\s+|$)|[-*+]\s+|\d+[.)]\s+|\[[ xX]\](?:\s+|$))/;
const LIST_START = /^(?:[-*+]|\d+[.)]|\[[ xX]\])(?:\s|$)/;

const cleanItem = (raw: string) => {
  const t = raw.trim();
  if (!t || EMPTY_MARKER.test(t)) return "";
  const s = t.replace(LIST_PREFIX, "").trim();
  return !s || EMPTY_MARKER.test(s) ? "" : s;
};

function extractCheckboxes(lines: string[], target: string[], strip: boolean): string[] {
  const [remaining, extracted]: [string[], string[]] = [[], []];
  for (const line of lines) {
    const m = /^[-*+]\s+\[[ xX]\]\s+(.+)$/.exec(line.trim());
    const item = m?.[1] ? cleanItem(m[1]) : "";
    if (item) extracted.push(item);
    else remaining.push(line);
  }
  if (!strip || (extracted.length && remaining.join("\n").trim())) {
    target.push(...extracted);
    if (strip) return remaining;
  }
  return lines;
}

export function parseRequirementMarkdown(
  markdown: string,
  options?: {
    includeStandaloneCheckboxes?: boolean | undefined;
    stripStandaloneFromSummary?: boolean | undefined;
  },
): RequirementContent {
  let section: "summary" | "acceptance" | "non-goals" = "summary";
  let [sawHeading, sawList, blankAfterList] = [false, false, false];
  const [summaryLines, acceptanceCriteria, nonGoals]: [string[], string[], string[]] = [[], [], []];
  const toSummary = (line: string) => {
    if (summaryLines.length && summaryLines.at(-1)?.trim() !== "") summaryLines.push("");
    summaryLines.push(line);
  };
  const reset = (next: typeof section) => {
    [section, sawList, blankAfterList] = [next, false, false];
  };
  const consumeSection = (raw: string, t: string) => {
    if (!t) {
      if (sawList) blankAfterList = true;
      return;
    }
    const isList = LIST_START.test(t);
    if (!isList && blankAfterList) {
      reset("summary");
      return toSummary(raw);
    }
    const target = section === "acceptance" ? acceptanceCriteria : nonGoals;
    if (!isList && sawList && !blankAfterList && /^(?: {2,}|\t)\S/.test(raw) && target.length) {
      target[target.length - 1] = `${target[target.length - 1]}\n${t}`;
      return;
    }
    if (isList) [sawList, blankAfterList] = [true, false];
    const item = cleanItem(raw);
    if (item) target.push(item);
  };

  for (const raw of markdown.replace(/\r\n?/g, "\n").split("\n")) {
    const t = raw.trim();
    if (ACCEPTANCE_HEADING.test(t)) {
      sawHeading = true;
      reset("acceptance");
    } else if (NON_GOAL_HEADING.test(t)) reset("non-goals");
    else if (section !== "summary" && /^#{1,3}\s+/.test(t)) {
      reset("summary");
      toSummary(raw);
    } else if (section === "summary") summaryLines.push(raw);
    else consumeSection(raw, t);
  }
  const effective =
    (options?.includeStandaloneCheckboxes ?? true) && !sawHeading
      ? extractCheckboxes(
          summaryLines,
          acceptanceCriteria,
          Boolean(options?.stripStandaloneFromSummary),
        )
      : summaryLines;
  return { summary: effective.join("\n").trim(), acceptanceCriteria, nonGoals };
}

export function parseInitialRequirementMarkdown(markdown: string) {
  const parsed = requirementContentInput.safeParse(
    parseRequirementMarkdown(markdown, {
      includeStandaloneCheckboxes: true,
      stripStandaloneFromSummary: true,
    }),
  );
  if (!parsed.success) return undefined;
  try {
    return { requirement: parsed.data, canonicalContent: canonicalRequirementContent(parsed.data) };
  } catch {
    return undefined;
  }
}
