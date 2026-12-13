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

function unique(values: readonly string[], field: string) {
  if (new Set(values).size !== values.length)
    throw new Error(`${field} must not contain duplicates`);
}

function normalizeFormattingText(value: string): string {
  return value
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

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
  const content = requirementContentInput.parse(input);
  unique(content.acceptanceCriteria, "Acceptance criteria");
  unique(content.nonGoals, "Non-goals");
  return JSON.stringify({
    acceptanceCriteria: content.acceptanceCriteria,
    nonGoals: content.nonGoals,
    summary: content.summary,
  });
}

const longText = trimmed(12_000);

const shortItem = trimmed(2_000);

// A deliberately small, self-contained diagram vocabulary. Rendering is a
// Kabiro adapter; sources must not load files, URLs, macros or other diagrams.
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
  const covered = new Set(content.validation.map((item) => item.criterion));
  if (
    content.validation.some((item) => item.criterion > acceptanceCriteria.length) ||
    acceptanceCriteria.some((_, index) => !covered.has(index + 1))
  )
    throw new Error("Map every acceptance criterion to a concrete validation step.");
}

// Autonomous Delivery is deliberately narrower than ordinary human-approved
// work. Unlisted paths require a human decision, not a broader model verdict.
export function applicationFixPath(path: string) {
  if (
    !path ||
    path.startsWith("/") ||
    path.includes("\\") ||
    path.split("/").some((part) => part === ".." || part.startsWith(".")) ||
    /(?:^|\/)(?:node_modules|vendor|dist|build|deploy|infra|infrastructure|terraform|helm|k8s|kubernetes|migrations|scripts|policies|policy|secrets|credentials)(?:\/|$)/i.test(
      path,
    ) ||
    /(?:^|\/)(?:AGENTS|SKILL|CONTEXT|README|Dockerfile|Containerfile)(?:\.|$)/i.test(path) ||
    /(?:^|\/)(?:[^/]*\.)?(?:config|setup)\.[^/]+$/i.test(path) ||
    /(?:secret|credential|private[-_]?key|auth[-_]?policy)/i.test(path)
  )
    return false;
  return /\.(?:tsx?|jsx?|mjs|cjs|go|py|rs|java|kt|cs|html|css|scss|sass|less|pcss|svelte|vue|astro|rb|php|exs?|swift|dart|zig|scala|c|h|cc|cpp|hpp|templ|erb|hbs|jinja2?|twig)$/i.test(
    path,
  );
}

export const ACCEPTANCE_HEADING_PATTERN =
  "acceptance[ \\t]+criteri(?:a|on)|akzeptanzkriteri(?:en|um)";
export const NON_GOAL_HEADING_PATTERN =
  "out[ \\t]+of[ \\t]+scope|non[-\\s]?goals?|exclusions?|nicht[ \\t]+im[ \\t]+umfang|außerhalb[ \\t]+des[ \\t]+umfangs|abgrenzung";

const ACCEPTANCE_HEADING = new RegExp(`^#{1,3}\\s+(?:${ACCEPTANCE_HEADING_PATTERN})\\s*$`, "i");
const NON_GOAL_HEADING = new RegExp(`^#{1,3}\\s+(?:${NON_GOAL_HEADING_PATTERN})\\s*$`, "i");
const ANY_SECTION_HEADING = /^#{1,3}\s+/;
const EMPTY_LIST_MARKER = /^(?:[-*+]|\d+[.)]|[-*+]\s+\[[ xX]\]|\[[ xX]\])$/;
const LIST_ITEM_PREFIX = /^(?:[-*+]\s+\[[ xX]\](?:\s+|$)|[-*+]\s+|\d+[.)]\s+|\[[ xX]\](?:\s+|$))/;
const LIST_LINE_START = /^(?:[-*+]|\d+[.)]|\[[ xX]\])(?:\s|$)/;
const INDENTED_CONTINUATION = /^(?:[ ]{2,}|\t)\S/;
const CHECKBOX_ITEM = /^[-*+]\s+\[[ xX]\]\s+(.+)$/;

function normalizeRequirementLineItem(raw: string): string {
  const trimmedValue = raw.trim();
  if (!trimmedValue || EMPTY_LIST_MARKER.test(trimmedValue)) return "";
  const stripped = trimmedValue.replace(LIST_ITEM_PREFIX, "").trim();
  return !stripped || EMPTY_LIST_MARKER.test(stripped) ? "" : stripped;
}

type RequirementParseState = {
  section: "summary" | "acceptance" | "non-goals";
  sawAcceptanceHeading: boolean;
  sawList: boolean;
  sawBlankAfterList: boolean;
  summaryLines: string[];
  acceptanceCriteria: string[];
  nonGoals: string[];
};

function appendSummaryParagraphLine(summaryLines: string[], rawLine: string) {
  if (summaryLines.length > 0 && summaryLines.at(-1)?.trim() !== "") summaryLines.push("");
  summaryLines.push(rawLine);
}

function setRequirementSection(
  state: RequirementParseState,
  next: RequirementParseState["section"],
) {
  state.section = next;
  state.sawList = false;
  state.sawBlankAfterList = false;
}

function consumeRequirementSectionLine(
  state: RequirementParseState,
  rawLine: string,
  trimmedLine: string,
) {
  if (!trimmedLine) {
    if (state.sawList) state.sawBlankAfterList = true;
    return;
  }
  const isList = LIST_LINE_START.test(trimmedLine);
  if (!isList && state.sawBlankAfterList) {
    setRequirementSection(state, "summary");
    appendSummaryParagraphLine(state.summaryLines, rawLine);
    return;
  }
  const target = state.section === "acceptance" ? state.acceptanceCriteria : state.nonGoals;
  if (
    !isList &&
    state.sawList &&
    !state.sawBlankAfterList &&
    INDENTED_CONTINUATION.test(rawLine) &&
    target.length > 0
  ) {
    target[target.length - 1] = `${target[target.length - 1]}\n${trimmedLine}`;
    return;
  }
  if (isList) {
    state.sawList = true;
    state.sawBlankAfterList = false;
  }
  const item = normalizeRequirementLineItem(rawLine);
  if (item) target.push(item);
}

function extractStandaloneCheckboxes(summaryLines: readonly string[], requireRemaining: boolean) {
  const remaining: string[] = [];
  const criteria: string[] = [];
  for (const line of summaryLines) {
    const match = CHECKBOX_ITEM.exec(line.trim());
    const normalized = match?.[1] ? normalizeRequirementLineItem(match[1]) : "";
    if (normalized) criteria.push(normalized);
    else remaining.push(line);
  }
  if (requireRemaining && (criteria.length === 0 || remaining.join("\n").trim().length === 0)) {
    return undefined;
  }
  return { summaryLines: remaining, criteria };
}

export function parseRequirementMarkdown(
  markdown: string,
  options?: {
    includeStandaloneCheckboxes?: boolean | undefined;
    stripStandaloneFromSummary?: boolean | undefined;
  },
): RequirementContent {
  const state: RequirementParseState = {
    section: "summary",
    sawAcceptanceHeading: false,
    sawList: false,
    sawBlankAfterList: false,
    summaryLines: [],
    acceptanceCriteria: [],
    nonGoals: [],
  };

  for (const rawLine of markdown.replace(/\r\n?/g, "\n").split("\n")) {
    const trimmedLine = rawLine.trim();
    if (ACCEPTANCE_HEADING.test(trimmedLine)) {
      setRequirementSection(state, "acceptance");
      state.sawAcceptanceHeading = true;
    } else if (NON_GOAL_HEADING.test(trimmedLine)) {
      setRequirementSection(state, "non-goals");
    } else if (state.section !== "summary" && ANY_SECTION_HEADING.test(trimmedLine)) {
      setRequirementSection(state, "summary");
      appendSummaryParagraphLine(state.summaryLines, rawLine);
    } else if (state.section === "summary") {
      state.summaryLines.push(rawLine);
    } else {
      consumeRequirementSectionLine(state, rawLine, trimmedLine);
    }
  }

  let effectiveSummaryLines = state.summaryLines;
  if ((options?.includeStandaloneCheckboxes ?? true) && !state.sawAcceptanceHeading) {
    const strip = Boolean(options?.stripStandaloneFromSummary);
    const standalone = extractStandaloneCheckboxes(state.summaryLines, strip);
    if (standalone) {
      state.acceptanceCriteria.push(...standalone.criteria);
      if (strip) effectiveSummaryLines = standalone.summaryLines;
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
    return {
      requirement: parsed.data,
      canonicalContent: canonicalRequirementContent(parsed.data),
    };
  } catch {
    return undefined;
  }
}
