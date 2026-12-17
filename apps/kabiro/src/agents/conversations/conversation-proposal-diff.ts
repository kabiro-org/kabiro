import type { EpicProposal, InterviewQuestion } from "#domain/conversation";

export interface SpecProposalSnapshot {
  readonly title?: string | undefined;
  readonly summary: string;
  readonly acceptanceCriteria: readonly string[];
}

export interface SpecProposalDiff {
  readonly hasDiff: boolean;
  readonly titleChange?: { readonly before: string; readonly after: string } | undefined;
  readonly summaryChange?: { readonly before: string; readonly after: string } | undefined;
  readonly criteria: ReadonlyArray<{
    readonly kind: "added" | "removed" | "unchanged";
    readonly text: string;
  }>;
  readonly addedCount: number;
  readonly removedCount: number;
}

const normalizeLine = (text: string) => text.trim().replace(/\s+/g, " ");

export function diffSpecProposals(
  previous: SpecProposalSnapshot | undefined,
  next: SpecProposalSnapshot,
): SpecProposalDiff | undefined {
  if (!previous) return undefined;
  const prevTitleRaw = previous.title?.trim() ?? "";
  const nextTitleRaw = next.title?.trim() ?? "";
  const titleChange =
    prevTitleRaw && nextTitleRaw && normalizeLine(prevTitleRaw) !== normalizeLine(nextTitleRaw)
      ? { before: prevTitleRaw, after: nextTitleRaw }
      : undefined;
  const summaryChange =
    normalizeLine(previous.summary) !== normalizeLine(next.summary)
      ? { before: previous.summary.trim(), after: next.summary.trim() }
      : undefined;
  const prevItems = previous.acceptanceCriteria.map((text) => ({
    raw: text.trim(),
    key: normalizeLine(text),
  }));
  const nextItems = next.acceptanceCriteria.map((text) => ({
    raw: text.trim(),
    key: normalizeLine(text),
  }));
  const prevKeys = new Set(prevItems.map((item) => item.key));
  const nextKeys = new Set(nextItems.map((item) => item.key));
  const removed = prevItems
    .filter((item) => !nextKeys.has(item.key))
    .map((item) => ({ kind: "removed" as const, text: item.raw }));
  const nextLines = nextItems.map((item) => ({
    kind: prevKeys.has(item.key) ? ("unchanged" as const) : ("added" as const),
    text: item.raw,
  }));
  const addedCount = nextLines.filter((l) => l.kind === "added").length;
  const removedCount = removed.length;
  return {
    hasDiff: Boolean(titleChange || summaryChange || addedCount > 0 || removedCount > 0),
    titleChange,
    summaryChange,
    criteria: [...removed, ...nextLines],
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
    ? question.options.filter((o) =>
        ["something else", "other"].includes(o.label.trim().toLowerCase()),
      )
    : [];
  const customOptionIds = custom.map((o) => o.id);
  return {
    options: question.options.filter((o) => !customOptionIds.includes(o.id)),
    customOptionIds,
    customDescription: custom.find((o) => o.description)?.description ?? "",
  };
}

export function epicProposalProblem(proposal: EpicProposal, fallback: string | undefined) {
  if (!proposal.epic.title.trim()) return "Give the Epic a title.";
  const index = proposal.members.findIndex(
    (m) =>
      !m.title.trim() ||
      !m.requirement.summary.trim() ||
      !m.requirement.acceptanceCriteria.some((c) => c.trim()),
  );
  const member = proposal.members[index];
  if (!member) return fallback ?? "Review the proposed work.";
  const part = !member.title.trim()
    ? "a title"
    : !member.requirement.summary.trim()
      ? "an outcome"
      : "at least one acceptance criterion";
  return `Proposed Ticket ${index + 1} needs ${part}.`;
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
