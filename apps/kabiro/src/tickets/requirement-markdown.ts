import type { RequirementContent } from "#domain/requirement/content";

const ACCEPTANCE_HEADING = /^#{1,3}\s+(?:acceptance\s+criteri(?:a|on)|akzeptanzkriterien)\s*$/i;
const NON_GOAL_HEADING =
  /^#{1,3}\s+(?:out\s+of\s+scope|non[-\s]?goals?|exclusions?|nicht\s+im\s+umfang|außerhalb\s+des\s+umfangs|abgrenzung)\s*$/i;
const ANY_SECTION_HEADING = /^#{1,3}\s+/;
const LIST_ITEM_PREFIX = /^(?:[-*+]\s+\[[ xX]\]\s+|[-*+]\s+|\d+[.)]\s+)/;
const CHECKBOX_ITEM = /^[-*+]\s+\[[ xX]\]\s+(.+)$/;

function normalizeLineItem(raw: string): string {
  return raw.trim().replace(LIST_ITEM_PREFIX, "").trim();
}

/**
 * Composes a structured Ticket requirement (`summary`, `acceptanceCriteria`, `nonGoals`)
 * into a single continuous Markdown document for the unified Linear-style Ticket editor.
 */
export function composeRequirementMarkdown(
  requirement: RequirementContent,
  fallbackDescription = "",
  headings?: { acceptanceCriteria?: string; outOfScope?: string },
): string {
  const parts: string[] = [];
  const summary = requirement.summary.trim() || fallbackDescription.trim();
  if (summary) parts.push(summary);

  const acceptance = requirement.acceptanceCriteria.map((item) => item.trim()).filter(Boolean);
  if (acceptance.length > 0) {
    const heading = headings?.acceptanceCriteria ?? "Acceptance criteria";
    parts.push(`## ${heading}\n${acceptance.map((item) => `- [ ] ${item}`).join("\n")}`);
  }

  const nonGoals = requirement.nonGoals.map((item) => item.trim()).filter(Boolean);
  if (nonGoals.length > 0) {
    const heading = headings?.outOfScope ?? "Out of scope";
    parts.push(`## ${heading}\n${nonGoals.map((item) => `- ${item}`).join("\n")}`);
  }

  return parts.join("\n\n");
}

function classifyRequirementHeading(
  trimmed: string,
  current: "summary" | "acceptance" | "non-goals",
): "acceptance" | "non-goals" | "reset-summary" | null {
  if (ACCEPTANCE_HEADING.test(trimmed)) return "acceptance";
  if (NON_GOAL_HEADING.test(trimmed)) return "non-goals";
  if (current !== "summary" && ANY_SECTION_HEADING.test(trimmed)) return "reset-summary";
  return null;
}

function extractStandaloneCheckboxes(summaryLines: readonly string[]): string[] {
  const items: string[] = [];
  for (const line of summaryLines) {
    const match = CHECKBOX_ITEM.exec(line.trim());
    if (match?.[1]?.trim()) items.push(match[1].trim());
  }
  return items;
}

/**
 * Parses a single continuous Markdown Ticket document back into structured
 * `summary`, `acceptanceCriteria`, and `nonGoals` fields for the Coding Agent and QA.
 *
 * - Items under `## Acceptance criteria` become `acceptanceCriteria`.
 * - Items under `## Out of scope` / `## Non-goals` become `nonGoals`.
 * - If no `## Acceptance criteria` heading exists, standalone `- [ ] ...` checkboxes
 *   in the body are also extracted as acceptance criteria while keeping the summary intact.
 * - Deleting headings or items removes them completely with zero ghost re-insertion.
 */
export function parseRequirementMarkdown(markdown: string): RequirementContent {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const summaryLines: string[] = [];
  const acceptanceCriteria: string[] = [];
  const nonGoals: string[] = [];

  let section: "summary" | "acceptance" | "non-goals" = "summary";
  let sawAcceptanceHeading = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    const heading = classifyRequirementHeading(trimmed, section);
    if (heading === "acceptance") {
      section = "acceptance";
      sawAcceptanceHeading = true;
      continue;
    }
    if (heading === "non-goals") {
      section = "non-goals";
      continue;
    }
    if (heading === "reset-summary") {
      section = "summary";
      summaryLines.push(rawLine);
      continue;
    }
    if (section === "summary") {
      summaryLines.push(rawLine);
      continue;
    }
    if (!trimmed) continue;
    const item = normalizeLineItem(rawLine);
    if (!item) continue;
    if (section === "acceptance") acceptanceCriteria.push(item);
    else nonGoals.push(item);
  }

  if (!sawAcceptanceHeading) {
    acceptanceCriteria.push(...extractStandaloneCheckboxes(summaryLines));
  }

  return {
    summary: summaryLines.join("\n").trim(),
    acceptanceCriteria,
    nonGoals,
  };
}

/**
 * Appends a clean Markdown section template (`## Acceptance criteria` or `## Out of scope`)
 * into the unified Ticket editor when triggered via quick chips or `/acceptance` / `/out-of-scope`.
 */
export function appendRequirementSectionMarkdown(
  currentMarkdown: string,
  section: "acceptance" | "non-goal",
): string {
  const heading = section === "acceptance" ? "## Acceptance criteria" : "## Out of scope";
  const starterItem = section === "acceptance" ? "- [ ] " : "- ";
  const headingRegex = section === "acceptance" ? ACCEPTANCE_HEADING : NON_GOAL_HEADING;
  const trimmedEnd = currentMarkdown.replace(/\s+$/, "");
  const lines = trimmedEnd.split(/\r?\n/);
  const sectionIdx = lines.findIndex((line) => headingRegex.test(line.trim()));

  if (sectionIdx >= 0) {
    let insertAt = lines.length;
    for (let i = sectionIdx + 1; i < lines.length; i++) {
      if (/^#{1,3}\s+/.test(lines[i]?.trim() ?? "")) {
        insertAt = i;
        break;
      }
    }
    while (insertAt > sectionIdx + 1 && (lines[insertAt - 1]?.trim() ?? "") === "") {
      insertAt--;
    }
    const next = [...lines.slice(0, insertAt), starterItem, ...lines.slice(insertAt)];
    return next.join("\n");
  }
  if (!trimmedEnd) {
    return `${heading}\n${starterItem}`;
  }
  return `${trimmedEnd}\n\n${heading}\n${starterItem}`;
}
