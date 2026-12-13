import type { EpicProposal, InterviewQuestion } from "#domain/conversation";

export interface SpecProposalSnapshot {
  readonly title?: string | undefined;
  readonly summary: string;
  readonly acceptanceCriteria: readonly string[];
}

interface CriteriaDiffLine {
  readonly kind: "added" | "removed" | "unchanged";
  readonly text: string;
}

export interface SpecProposalDiff {
  readonly hasDiff: boolean;
  readonly titleChange?: { readonly before: string; readonly after: string } | undefined;
  readonly summaryChange?: { readonly before: string; readonly after: string } | undefined;
  readonly criteria: readonly CriteriaDiffLine[];
  readonly addedCount: number;
  readonly removedCount: number;
}

function normalizeLine(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

/**
 * Computes a human-scannable inline diff between a previous specification snapshot
 * and an agent's newly proposed specification (Linear agent immediacy principle:
 * always show what an agent changed in a document rather than making users hunt for edits).
 */
export function diffSpecProposals(
  previous: SpecProposalSnapshot | undefined,
  next: SpecProposalSnapshot,
): SpecProposalDiff | undefined {
  if (!previous) return undefined;

  const prevTitleRaw = previous.title?.trim() ?? "";
  const nextTitleRaw = next.title?.trim() ?? "";
  const prevTitle = prevTitleRaw ? normalizeLine(prevTitleRaw) : "";
  const nextTitle = nextTitleRaw ? normalizeLine(nextTitleRaw) : "";
  const titleChange =
    prevTitle && nextTitle && prevTitle !== nextTitle
      ? { before: prevTitleRaw, after: nextTitleRaw }
      : undefined;

  const prevSummary = normalizeLine(previous.summary);
  const nextSummary = normalizeLine(next.summary);
  const summaryChange =
    prevSummary !== nextSummary
      ? { before: previous.summary.trim(), after: next.summary.trim() }
      : undefined;

  const prevNormalized = previous.acceptanceCriteria.map((text) => ({
    raw: text.trim(),
    key: normalizeLine(text),
  }));
  const nextNormalized = next.acceptanceCriteria.map((text) => ({
    raw: text.trim(),
    key: normalizeLine(text),
  }));

  const prevKeys = new Set(prevNormalized.map((item) => item.key));
  const nextKeys = new Set(nextNormalized.map((item) => item.key));

  const criteria: CriteriaDiffLine[] = [];
  let addedCount = 0;
  let removedCount = 0;

  for (const item of prevNormalized) {
    if (!nextKeys.has(item.key)) {
      criteria.push({ kind: "removed", text: item.raw });
      removedCount += 1;
    }
  }
  for (const item of nextNormalized) {
    if (!prevKeys.has(item.key)) {
      criteria.push({ kind: "added", text: item.raw });
      addedCount += 1;
    } else {
      criteria.push({ kind: "unchanged", text: item.raw });
    }
  }

  const hasDiff = Boolean(titleChange || summaryChange || addedCount > 0 || removedCount > 0);
  return {
    hasDiff,
    titleChange,
    summaryChange,
    criteria,
    addedCount,
    removedCount,
  };
}

export function splitInlineCode(text: string): Array<{ code: boolean; text: string }> {
  const parts: Array<{ code: boolean; text: string }> = [];
  let last = 0;
  for (const match of text.matchAll(/`((?:\\`|[^`\n])+)`/g)) {
    const start = match.index ?? 0;
    if (start > last) parts.push({ code: false, text: text.slice(last, start) });
    parts.push({ code: true, text: (match[1] ?? "").replaceAll("\\`", "`") });
    last = start + match[0].length;
  }
  if (last < text.length) parts.push({ code: false, text: text.slice(last) });
  return parts;
}

export function interviewOptions(question: InterviewQuestion) {
  if (question.type === "free-text")
    return { options: [], customOptionIds: [], customDescription: "" };
  const custom = question.allowCustom
    ? question.options.filter((option) =>
        ["something else", "other"].includes(option.label.trim().toLowerCase()),
      )
    : [];
  const customOptionIds = custom.map((option) => option.id);
  return {
    options: question.options.filter((option) => !customOptionIds.includes(option.id)),
    customOptionIds,
    customDescription: custom.find((option) => option.description)?.description ?? "",
  };
}

// The schema's own messages name no field; say which part of the proposal needs attention.
export function epicProposalProblem(proposal: EpicProposal, fallback: string | undefined) {
  if (!proposal.epic.title.trim()) return "Give the Epic a title.";
  const index = proposal.members.findIndex(
    (member) =>
      !member.title.trim() ||
      !member.requirement.summary.trim() ||
      !member.requirement.acceptanceCriteria.some((criterion) => criterion.trim()),
  );
  const member = proposal.members[index];
  if (member) {
    const part = !member.title.trim()
      ? "a title"
      : !member.requirement.summary.trim()
        ? "an outcome"
        : "at least one acceptance criterion";
    return `Proposed Ticket ${index + 1} needs ${part}.`;
  }
  return fallback ?? "Review the proposed work.";
}

const designFields: Record<string, string> = {
  context: "Current system",
  proposedChanges: "Proposed changes",
  decisions: "Decisions",
  assumptions: "Assumptions",
  risks: "Risks",
  validation: "Validation",
  diagrams: "Diagram",
};

// The schema's own messages name no field. Say which part of the design needs attention.
export function technicalDesignProblem(issue: {
  code: string;
  message: string;
  path: readonly PropertyKey[];
}) {
  if (issue.code === "custom") return issue.message;
  const field = designFields[String(issue.path[0])];
  if (!field) return "Complete the technical design before saving.";
  if (issue.code === "too_small") return `${field} cannot be empty.`;
  if (issue.code === "too_big") return `${field} is too long. Shorten it to save the design.`;
  return `Check ${field} before saving.`;
}
