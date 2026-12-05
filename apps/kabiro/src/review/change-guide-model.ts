import type { CandidateReviewResult } from "#domain/conversation/candidate-review";

export type ReviewPathCategory = "core" | "test" | "generated";

const GENERATED_PATTERNS = [
  /(?:^|\/)(?:package-lock\.json|bun\.lock|yarn\.lock|pnpm-lock\.yaml)$/i,
  /\.generated\.[a-z0-9]+$/i,
  /(?:^|\/)migrations\/\d{4}_[a-z0-9_]+\.sql$/i,
  /(?:^|\/)dist\//i,
  /\.min\.(?:js|css)$/i,
];

const TEST_PATTERNS = [
  /(?:^|\/)(?:test|tests|__tests__)\//i,
  /\.(?:test|spec)\.[a-z0-9]+$/i,
  /(?:^|\/)fixtures?\//i,
];

/**
 * Classifies a repository-relative path into core implementation vs. test/generated files
 * (Linear's meaningful-diff principle: surface core logic separately from test/generated noise).
 */
export function classifyReviewPath(path: string | undefined): ReviewPathCategory {
  if (!path) return "core";
  if (GENERATED_PATTERNS.some((pattern) => pattern.test(path))) return "generated";
  if (TEST_PATTERNS.some((pattern) => pattern.test(path))) return "test";
  return "core";
}

export interface ChangeGuideCriterion {
  readonly index: number;
  readonly text: string;
  readonly status: "passed" | "failed" | "unverified";
  readonly evidence?: string | undefined;
}

export interface ChangeGuideScopeSummary {
  readonly totalFiles: number;
  readonly coreFiles: number;
  readonly testFiles: number;
  readonly generatedFiles: number;
  readonly blockingCount: number;
  readonly advisoryCount: number;
}

export function buildCriteriaMatrix(
  acceptanceCriteria: readonly string[],
  reviewCriteria: CandidateReviewResult["criteria"] | undefined,
): ChangeGuideCriterion[] {
  const byNumber = new Map(
    (reviewCriteria ?? []).map((entry) => [entry.criterion, entry] as const),
  );
  if (acceptanceCriteria.length === 0 && reviewCriteria?.length) {
    return reviewCriteria.map((entry) => ({
      index: entry.criterion,
      text: `Criterion ${entry.criterion}`,
      status: entry.status,
      evidence: entry.evidence,
    }));
  }
  return acceptanceCriteria.map((text, idx) => {
    const num = idx + 1;
    const match = byNumber.get(num);
    return {
      index: num,
      text,
      status: match?.status ?? "unverified",
      evidence: match?.evidence,
    };
  });
}

export function summarizeFindingsScope(
  findings: CandidateReviewResult["findings"] | undefined,
): ChangeGuideScopeSummary {
  const list = findings ?? [];
  const corePaths = new Set<string>();
  const testPaths = new Set<string>();
  const generatedPaths = new Set<string>();
  let blockingCount = 0;
  let advisoryCount = 0;
  for (const finding of list) {
    if (finding.severity === "blocking") blockingCount++;
    else advisoryCount++;
    if (!finding.path) continue;
    const category = classifyReviewPath(finding.path);
    if (category === "core") corePaths.add(finding.path);
    else if (category === "test") testPaths.add(finding.path);
    else generatedPaths.add(finding.path);
  }
  return {
    totalFiles: corePaths.size + testPaths.size + generatedPaths.size,
    coreFiles: corePaths.size,
    testFiles: testPaths.size,
    generatedFiles: generatedPaths.size,
    blockingCount,
    advisoryCount,
  };
}

export type FindingFilter = "all" | "blocking" | "advisory" | "core";

export function filterReviewFindings(
  findings: CandidateReviewResult["findings"] | undefined,
  filter: FindingFilter,
): CandidateReviewResult["findings"] {
  const list = findings ?? [];
  if (filter === "all") return list;
  if (filter === "blocking") return list.filter((item) => item.severity === "blocking");
  if (filter === "advisory") return list.filter((item) => item.severity === "advisory");
  return list.filter((item) => classifyReviewPath(item.path) === "core");
}
