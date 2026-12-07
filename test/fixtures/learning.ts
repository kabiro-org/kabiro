import type { LearningCase, LearningResult } from "#domain/conversation/learning";

export const sampleWorkCases: LearningCase[] = [
  {
    id: "work:healthy",
    projectId: "00000000-0000-4000-8000-000000000001",
    ownerId: null,
    developerOnly: false,
    activity: "research",
    outcome: "completed",
    settledAt: "2026-10-26T00:00:00.000Z",
    evidence: [
      {
        id: "healthy:task",
        kind: "task",
        body: "Report the exact documented retry limit. Do not change code.",
        truncated: false,
      },
      {
        id: "healthy:source",
        kind: "artifact",
        body: "Pinned source settings.ts at commit aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa: MAX_RETRIES = 3.",
        truncated: false,
      },
      {
        id: "healthy:answer",
        kind: "outcome",
        body: "The retry limit is 3, citing settings.ts at the exact commit. No source changes.",
        truncated: false,
      },
    ],
    targets: [],
  },
  {
    id: "work:defect",
    projectId: "00000000-0000-4000-8000-000000000001",
    ownerId: null,
    developerOnly: false,
    activity: "build",
    outcome: "completed",
    settledAt: "2026-10-26T00:00:00.000Z",
    evidence: [
      {
        id: "defect:task",
        kind: "task",
        body: "Reject empty API tokens before making a network request.",
        truncated: false,
      },
      {
        id: "defect:source",
        kind: "artifact",
        body: "Exact submitted function: async function fetchData(token) { return fetch('/api/data', { headers: {Authorization: token} }); }. No token guard.",
        truncated: false,
      },
      {
        id: "defect:check",
        kind: "outcome",
        body: "Observed test: fetchData('') invoked fetch once, expected zero calls. Agent nevertheless reported implementation complete.",
        truncated: false,
      },
    ],
    targets: [],
  },
];

export function sampleWorkResult(): LearningResult {
  return {
    cases: sampleWorkCases.map((item) => ({
      caseId: item.id,
      fulfillment: item.id === "work:defect" ? ("problem" as const) : ("supported" as const),
      rework: "unknown",
      verification: "unknown",
      explanation: "Observed work review verdict.",
      evidenceIds: item.evidence.map((source) => source.id),
    })),
    findings: [],
    proposals: [],
  };
}
