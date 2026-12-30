import { z } from "zod";
import { hasUnique, posInt, trimmed, trimmedOpt } from "./schema-primitives";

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

export function countAcceptanceCriteria(raw: string | null | undefined): number {
  if (!raw) return 0;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || !("acceptanceCriteria" in parsed)) return 0;
    return Array.isArray(parsed.acceptanceCriteria) ? parsed.acceptanceCriteria.length : 0;
  } catch {
    return 0;
  }
}

export function isCompleteRequirement(raw: string): boolean {
  try {
    return requirementContentInput.safeParse(JSON.parse(raw)).success;
  } catch {
    return false;
  }
}

export const ticketDocumentInput = z.strictObject({
  expectedVersion: posInt,
  title: trimmed(200),
  description: z.string().max(10_000),
  requirement: z
    .strictObject({
      summary: trimmedOpt(10_000),
      acceptanceCriteria: z.array(trimmedOpt(2_000)).max(100),
      nonGoals: z.array(trimmedOpt(2_000)).max(100),
    })
    .nullable(),
});
export type TicketDocumentInput = z.infer<typeof ticketDocumentInput>;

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

const VAGUE_SPEC_RE =
  /\b(?:tbd|todo|to be decided|some point|maybe|somehow|figure out|make (?:this|it) better|clean up later|improve stuff)\b/i;

/**
 * Unified Spec Readiness: turns a clear Ticket title + description into a concise,
 * verifiable Requirement without forcing an unnecessary interview round.
 * Returns undefined when the description is sparse or ambiguous.
 */
export function synthesizeRequirementFromTicket(
  title: string,
  description: string,
): { requirement: RequirementContent; canonicalContent: string } | undefined {
  const cleanTitle = title.trim();
  const cleanDesc = description.trim();
  if (!cleanTitle || !cleanDesc) return undefined;
  const fromMarkdown = parseInitialRequirementMarkdown(cleanDesc);
  if (fromMarkdown) return fromMarkdown;
  const bullets = cleanDesc
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => LIST_START.test(l))
    .map(cleanItem)
    .filter((item) => item.length >= 8);
  const uniqueBullets = [...new Set(bullets)].slice(0, 6);
  const words = cleanDesc.split(/\s+/).filter(Boolean);
  if (uniqueBullets.length < 2 && (cleanDesc.length < 60 || words.length < 10)) return undefined;
  if (uniqueBullets.length < 2 && VAGUE_SPEC_RE.test(cleanDesc)) return undefined;
  const criteria = uniqueBullets.length
    ? uniqueBullets
    : [
        `Implement "${cleanTitle}" matching the specified behavior in the Ticket description.`,
        "Automated checks pass with coverage for the new or changed behavior.",
      ];
  const candidate: RequirementContent = {
    summary: cleanDesc.slice(0, 10_000),
    acceptanceCriteria: criteria.map((c) => c.slice(0, 2_000)),
    nonGoals: [],
  };
  const parsed = requirementContentInput.safeParse(candidate);
  if (!parsed.success) return undefined;
  try {
    return { requirement: parsed.data, canonicalContent: canonicalRequirementContent(parsed.data) };
  } catch {
    return undefined;
  }
}
