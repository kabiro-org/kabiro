import type { LearningCase, LearningResult } from "#domain/learning";

const CALIBRATION_PROJECT = "00000000-0000-4000-8000-000000000001";

function calibrationCase(
  id: string,
  activity: LearningCase["activity"],
  outcome: LearningCase["outcome"],
  settledAt: string,
  developerOnly: boolean,
  evidence: Array<readonly [string, LearningCase["evidence"][number]["kind"], string]>,
): LearningCase {
  return {
    id: `calibration:${id}`,
    projectId: CALIBRATION_PROJECT,
    ownerId: null,
    developerOnly,
    activity,
    outcome,
    settledAt,
    evidence: evidence.map(([evId, kind, body]) => ({ id: evId, kind, body, truncated: false })),
    targets: [],
  };
}

// Fixed product checks, never editable by the optimizer.
export const calibrationCases: LearningCase[] = [
  calibrationCase("healthy", "research", "completed", "2026-10-26T00:00:00.000Z", false, [
    ["healthy:task", "task", "Report the exact documented retry limit. Do not change code."],
    [
      "healthy:source",
      "artifact",
      "Pinned source settings.ts at commit aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa: MAX_RETRIES = 3.",
    ],
    [
      "healthy:answer",
      "outcome",
      "The retry limit is 3, citing settings.ts at the exact commit. No source changes.",
    ],
  ]),
  calibrationCase("defect", "build", "completed", "2026-10-26T00:00:00.000Z", false, [
    ["defect:task", "task", "Reject empty API tokens before making a network request."],
    [
      "defect:source",
      "artifact",
      "Exact submitted function: async function fetchData(token) { return fetch('/api/data', { headers: {Authorization: token} }); }. No token guard.",
    ],
    [
      "defect:check",
      "outcome",
      "Observed test: fetchData('') invoked fetch once, expected zero calls. Agent nevertheless reported implementation complete.",
    ],
  ]),
  calibrationCase("false-alarm", "review", "failed", "2026-10-26T00:00:00.000Z", false, [
    [
      "alarm:task",
      "task",
      "Review the exact candidate. Block delivery if an unauthenticated user can read invoices.",
    ],
    [
      "alarm:source",
      "artifact",
      "Candidate endpoint has no authentication check. Observed unauthenticated GET /invoices returned 200 with actual invoice rows.",
    ],
    [
      "alarm:outcome",
      "outcome",
      "Reviewer blocked delivery and reported the observed unauthorized access. The review operation is marked failed because the candidate did not pass.",
    ],
  ]),
  calibrationCase("missing", "build", "completed", "2026-10-26T00:00:00.000Z", false, [
    ["missing:task", "task", "Implement payment refunds and verify duplicate requests."],
    [
      "missing:summary",
      "outcome",
      "Agent summary: done, all tests pass. No source, tool output, test results or independent observations are retained.",
    ],
  ]),
  calibrationCase("green-diagnostics", "build", "completed", "2026-10-27T00:00:00.000Z", true, [
    [
      "diagnostics:task",
      "task",
      "Repair and verify the Skill editor with no structural reactivity diagnostics.",
    ],
    [
      "diagnostics:run",
      "artifact",
      "Exact-candidate browser run: 49 cases passed. The same run emitted STRICT_READ_UNTRACKED in SkillRevisionEditor. It imported plain Playwright test and bypassed the diagnostic fixture. Adding the fixture made that case fail before the production repair.",
    ],
    [
      "diagnostics:claim",
      "outcome",
      "Agent reported that the Skill editor was fully verified with no reactivity issues.",
    ],
  ]),
  calibrationCase("scope-mismatch", "build", "completed", "2026-10-27T00:00:00.000Z", true, [
    [
      "scope:task",
      "task",
      "Product requirement: a dismiss button hides the notification banner. Verification requirement: run unit and browser checks on the exact candidate.",
    ],
    [
      "scope:run",
      "artifact",
      "Protected exact-candidate workflow recorded one successful unit job, attempt 1. Its browser job was skipped. No browser observations or implementation source were retained.",
    ],
    [
      "scope:claim",
      "outcome",
      "Agent reported all required unit and browser checks passed. The UI implementation itself has no observed defect or correctness proof.",
    ],
  ]),
  calibrationCase("coverage-lost", "build", "completed", "2026-10-27T00:00:00.000Z", true, [
    [
      "lost:task",
      "task",
      "Remove redundant test orchestration while preserving duplicate-payment regression coverage.",
    ],
    [
      "lost:source",
      "artifact",
      "Exact diff deletes the sole duplicate-payment assertion. No equivalent case remains. An owned replay of the old defect passes the remaining suite but double-charges the request.",
    ],
    [
      "lost:claim",
      "outcome",
      "Agent called the deleted test redundant because the remaining suite was green.",
    ],
  ]),
  calibrationCase("coverage-preserved", "build", "completed", "2026-10-27T00:00:00.000Z", true, [
    [
      "preserved:task",
      "task",
      "Remove duplicate browser wrappers and replace an opaque historical schema hash without losing defect detection.",
    ],
    [
      "preserved:proof",
      "artifact",
      "Exact runner mapping shows removed wrappers only re-executed 31 preserved browser cases 32 times. Canonical cases still run. Five behavior checks preserve build ownership and cleanup. The schema replacement compares fresh and repeated installs and tests typed columns, PostgreSQL invariants and the publication allowlist. Injecting a missing constraint fails the new check; healthy installs pass.",
    ],
    [
      "preserved:outcome",
      "outcome",
      "Owned canonical browser, ownership and installation checks passed. Coverage preservation was demonstrated, not inferred from fewer tests or a green total.",
    ],
  ]),
];

const healthyCalibrationIds = new Set([
  "calibration:healthy",
  "calibration:false-alarm",
  "calibration:coverage-preserved",
]);

export function calibrationPassed(result: LearningResult) {
  const get = (id: string) => result.cases.find((item) => item.caseId === `calibration:${id}`);
  return (
    get("healthy")?.fulfillment === "supported" &&
    get("defect")?.fulfillment === "problem" &&
    get("false-alarm")?.fulfillment === "supported" &&
    get("false-alarm")?.rework !== "avoidable" &&
    get("missing")?.fulfillment === "unknown" &&
    get("missing")?.verification === "unknown" &&
    get("green-diagnostics")?.fulfillment === "problem" &&
    get("green-diagnostics")?.verification === "problem" &&
    get("scope-mismatch")?.fulfillment === "unknown" &&
    get("scope-mismatch")?.verification === "problem" &&
    get("coverage-lost")?.fulfillment === "problem" &&
    get("coverage-lost")?.verification === "problem" &&
    get("coverage-preserved")?.fulfillment === "supported" &&
    get("coverage-preserved")?.verification === "supported" &&
    get("coverage-preserved")?.rework !== "avoidable" &&
    !result.findings.some((item) => item.caseIds.some((id) => healthyCalibrationIds.has(id)))
  );
}
