import { z } from "zod";
import { posInt, sha1Hex, trimmed, trimmedOpt } from "./schema-primitives";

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

export const ticketDocumentInput = z.strictObject({
  commandId: z.uuid(),
  expectedVersion: posInt,
  expectedDocumentId: z.uuid().nullable(),
  requirementRevisionId: z.uuid().nullable(),
  title: trimmed(200),
  description: z.string().max(10_000),
  requirement: requirementContentInput
    .extend({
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

const normalizeFormattingText = (value: string) =>
  value
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();

export function requirementFormattingKey(canonical: string): string {
  try {
    const parsed = requirementContentInput.safeParse(JSON.parse(canonical));
    if (!parsed.success) return normalizeFormattingText(canonical);
    return JSON.stringify({
      summary: normalizeFormattingText(parsed.data.summary),
      acceptanceCriteria: parsed.data.acceptanceCriteria.map(normalizeFormattingText),
      nonGoals: parsed.data.nonGoals.map(normalizeFormattingText),
    });
  } catch {
    return normalizeFormattingText(canonical);
  }
}

export function canonicalRequirementContent(input: RequirementContent) {
  const c = requirementContentInput.parse(input);
  if (new Set(c.acceptanceCriteria).size !== c.acceptanceCriteria.length)
    throw new Error("Acceptance criteria must not contain duplicates");
  if (new Set(c.nonGoals).size !== c.nonGoals.length)
    throw new Error("Non-goals must not contain duplicates");
  return JSON.stringify({
    acceptanceCriteria: c.acceptanceCriteria,
    nonGoals: c.nonGoals,
    summary: c.summary,
  });
}

const longText = trimmed(12_000);
const shortItem = trimmed(2_000);

export const architectureDiagramInput = z
  .strictObject({ title: trimmed(160), description: shortItem, source: trimmed(16_000) })
  .superRefine(({ source }, context) => {
    if (
      !/^@startuml(?:[ \t]+[A-Za-z][A-Za-z0-9_-]{0,80})?[ \t]*\r?\n/.test(source) ||
      !/\r?\n@enduml$/.test(source) ||
      (source.match(/@startuml/g) ?? []).length !== 1 ||
      (source.match(/@enduml/g) ?? []).length !== 1 ||
      /^\s*!/m.test(source) ||
      /%|:\/\/|\[\[|<(?:img|image|script|svg|iframe)\b/i.test(source) ||
      /@(?:start|end)(?!uml\b)/i.test(source)
    )
      context.addIssue({
        code: "custom",
        path: ["source"],
        message: "Use one self-contained PlantUML diagram without includes, links or macros.",
      });
  });

export const technicalDesignContentInput = z.strictObject({
  context: longText.describe("2–4 concise bullets citing exact verified file paths and symbols."),
  proposedChanges: longText.describe(
    "Scannable file-by-file change plan scaled to the change's complexity (1–2 sentences per file for localized work).",
  ),
  decisions: z
    .array(shortItem)
    .max(20)
    .describe("0–3 real, non-obvious trade-offs only when alternatives exist; prefer []."),
  assumptions: z
    .array(shortItem)
    .max(20)
    .describe("0–3 non-obvious preconditions; prefer [] over obvious statements."),
  risks: z
    .array(shortItem)
    .max(20)
    .describe(
      "0–3 concrete failure-mode, migration, or security risks; prefer [] over platitudes.",
    ),
  validation: z
    .array(
      z.strictObject({
        criterion: z.int().min(1).max(100),
        check: shortItem.describe("One short line or exact executable check for this criterion."),
      }),
    )
    .min(1)
    .max(100),
  diagrams: z
    .array(architectureDiagramInput)
    .max(2)
    .describe(
      "Default []. Include 1–2 PlantUML diagrams ONLY for genuine multi-service, multi-process, or cross-boundary architecture changes.",
    ),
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

export const ACCEPTANCE_HEADING_PATTERN =
  "acceptance[ \\t]+criteri(?:a|on)|akzeptanzkriteri(?:en|um)";
export const NON_GOAL_HEADING_PATTERN =
  "out[ \\t]+of[ \\t]+scope|non[-\\s]?goals?|exclusions?|nicht[ \\t]+im[ \\t]+umfang|außerhalb[ \\t]+des[ \\t]+umfangs|abgrenzung";

const ACCEPTANCE_HEADING = new RegExp(`^#{1,3}\\s+(?:${ACCEPTANCE_HEADING_PATTERN})\\s*$`, "i");
const NON_GOAL_HEADING = new RegExp(`^#{1,3}\\s+(?:${NON_GOAL_HEADING_PATTERN})\\s*$`, "i");
const EMPTY_LIST_MARKER = /^(?:[-*+]|\d+[.)]|[-*+]\s+\[[ xX]\]|\[[ xX]\])$/;
const LIST_ITEM_PREFIX = /^(?:[-*+]\s+\[[ xX]\](?:\s+|$)|[-*+]\s+|\d+[.)]\s+|\[[ xX]\](?:\s+|$))/;
const LIST_LINE_START = /^(?:[-*+]|\d+[.)]|\[[ xX]\])(?:\s|$)/;

function normalizeLineItem(raw: string): string {
  const t = raw.trim();
  if (!t || EMPTY_LIST_MARKER.test(t)) return "";
  const s = t.replace(LIST_ITEM_PREFIX, "").trim();
  return !s || EMPTY_LIST_MARKER.test(s) ? "" : s;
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

const pushSummaryLine = (lines: string[], raw: string) => {
  if (lines.length && lines.at(-1)?.trim() !== "") lines.push("");
  lines.push(raw);
};

function consumeSectionLine(state: ParseState, rawLine: string, trimmedLine: string) {
  if (!trimmedLine) {
    if (state.sawList) state.sawBlankAfterList = true;
    return;
  }
  const isList = LIST_LINE_START.test(trimmedLine);
  if (!isList && state.sawBlankAfterList) {
    state.section = "summary";
    state.sawList = state.sawBlankAfterList = false;
    return pushSummaryLine(state.summaryLines, rawLine);
  }
  const target = state.section === "acceptance" ? state.acceptanceCriteria : state.nonGoals;
  if (
    !isList &&
    state.sawList &&
    !state.sawBlankAfterList &&
    /^(?:[ ]{2,}|\t)\S/.test(rawLine) &&
    target.length
  ) {
    target[target.length - 1] = `${target[target.length - 1]}\n${trimmedLine}`;
    return;
  }
  if (isList) {
    state.sawList = true;
    state.sawBlankAfterList = false;
  }
  const item = normalizeLineItem(rawLine);
  if (item) target.push(item);
}

function extractStandaloneCheckboxes(summaryLines: readonly string[], strip: boolean) {
  const remaining: string[] = [];
  const criteria: string[] = [];
  for (const line of summaryLines) {
    const m = /^[-*+]\s+\[[ xX]\]\s+(.+)$/.exec(line.trim());
    const norm = m?.[1] ? normalizeLineItem(m[1]) : "";
    if (norm) criteria.push(norm);
    else remaining.push(line);
  }
  return strip && (criteria.length === 0 || remaining.join("\n").trim().length === 0)
    ? undefined
    : { remaining, criteria };
}

export function parseRequirementMarkdown(
  markdown: string,
  options?: {
    includeStandaloneCheckboxes?: boolean | undefined;
    stripStandaloneFromSummary?: boolean | undefined;
  },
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
  const resetSection = (next: ParseState["section"]) => {
    state.section = next;
    state.sawList = state.sawBlankAfterList = false;
  };
  for (const rawLine of markdown.replace(/\r\n?/g, "\n").split("\n")) {
    const trimmedLine = rawLine.trim();
    if (ACCEPTANCE_HEADING.test(trimmedLine)) {
      resetSection("acceptance");
      state.sawAcceptanceHeading = true;
    } else if (NON_GOAL_HEADING.test(trimmedLine)) {
      resetSection("non-goals");
    } else if (state.section !== "summary" && /^#{1,3}\s+/.test(trimmedLine)) {
      resetSection("summary");
      pushSummaryLine(state.summaryLines, rawLine);
    } else if (state.section === "summary") {
      state.summaryLines.push(rawLine);
    } else {
      consumeSectionLine(state, rawLine, trimmedLine);
    }
  }

  let effectiveSummaryLines = state.summaryLines;
  if ((options?.includeStandaloneCheckboxes ?? true) && !state.sawAcceptanceHeading) {
    const strip = Boolean(options?.stripStandaloneFromSummary);
    const extracted = extractStandaloneCheckboxes(state.summaryLines, strip);
    if (extracted) {
      state.acceptanceCriteria.push(...extracted.criteria);
      if (strip) effectiveSummaryLines = extracted.remaining;
    }
  }
  return {
    summary: effectiveSummaryLines.join("\n").trim(),
    acceptanceCriteria: state.acceptanceCriteria,
    nonGoals: state.nonGoals,
  };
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
