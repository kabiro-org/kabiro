export interface SpecProposalSnapshot {
  readonly title?: string | undefined;
  readonly summary: string;
  readonly acceptanceCriteria: readonly string[];
}

export interface CriteriaDiffLine {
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
