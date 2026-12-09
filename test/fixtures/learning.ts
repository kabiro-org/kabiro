import { createHash } from "node:crypto";
import type { createDatabase } from "#db/client";
import type { LearningCase, LearningEdit, LearningResult, LearningView } from "#domain/learning";
import { calibrationCases } from "../../apps/kabiro/src/agents/learning/calibration";
import { fixtureValue } from "./value";

export function calibratedResult(): LearningResult {
  return {
    cases: calibrationCases.map((item) => ({
      caseId: item.id,
      fulfillment: [
        "calibration:defect",
        "calibration:green-diagnostics",
        "calibration:coverage-lost",
      ].includes(item.id)
        ? ("problem" as const)
        : ["calibration:missing", "calibration:scope-mismatch"].includes(item.id)
          ? ("unknown" as const)
          : ("supported" as const),
      rework: "unknown",
      verification: [
        "calibration:green-diagnostics",
        "calibration:scope-mismatch",
        "calibration:coverage-lost",
      ].includes(item.id)
        ? "problem"
        : item.id === "calibration:coverage-preserved"
          ? "supported"
          : "unknown",
      explanation: "Fixed calibration observation.",
      evidenceIds: item.evidence.map((source) => source.id),
    })),
    findings: [],
    proposals: [],
  };
}

export function learningFixture(empty = false): LearningView {
  const projectId = "10000000-0000-4000-8000-000000000001";
  const reviewId = "10000000-0000-4000-8000-000000000002";
  return {
    applications: [],
    comparisons: [],
    automaticSkills: false,
    projectId,
    scope: "project",
    detailScope: "project",
    enabled: true,
    parentEnabled: true,
    canManage: true,
    version: 0,
    waiting: empty ? 0 : 2,
    waitingSince: empty ? null : "2026-10-28T11:52:00.000Z",
    waitingDeveloperOnly: false,
    reviewRunning: false,
    reviewRequestedAt: null,
    calibration: { state: "passed", attempts: 0, modelId: "configured-project-model" },
    days: Array.from({ length: 28 }, (_, index) => {
      const operations = empty ? 0 : index % 7 === 6 ? 2 : 5 + (index % 6);
      const failed = operations ? (index % 5 === 0 ? 2 : 1) : 0;
      const reviewed = empty ? 0 : index < 7 ? 0 : 2 + (index % 3);
      return {
        date: `2026-10-${String(index + 1).padStart(2, "0")}`,
        operations,
        completed: operations - failed,
        failed,
        unknown: 0,
        knownNanoUSD: String(operations * 650_000_000),
        incomplete: !empty && index % 9 === 0,
        elapsedSeconds: operations ? 50 + index * 3 : null,
        observed: operations,
        selected: reviewed,
        reviewed,
        supported: reviewed ? reviewed - 1 : 0,
        problems: reviewed ? 1 : 0,
        avoidable: reviewed && index % 3 === 0 ? 1 : 0,
        reworkKnown: reviewed ? reviewed - 1 : 0,
      };
    }),
    reviews: empty
      ? []
      : [
          {
            id: reviewId,
            kind: "work",
            state: "completed",
            modelId: "configured-project-model",
            rubric: "work-review/v1",
            calibrated: null,
            reason: null,
            createdAt: "2026-10-26T09:00:00Z",
            completedAt: "2026-10-26T09:00:15Z",
            cases: calibrationCases.map((item) => ({ ...item, projectId })),
            result: calibratedResult(),
          },
        ],
    proposals: empty
      ? []
      : [
          {
            id: "10000000-0000-4000-8000-000000000003",
            reviewId,
            state: "proposed",
            ticketId: null,
            private: false,
            comparisonState: "untested",
            content: {
              title: "Stop rebuilding the app for documentation-only changes",
              target: "ci",
              caseIds: ["calibration:defect"],
              evidenceIds: ["defect:check"],
              change:
                "Add an explicit docs-only path check to the Project CI. Keep full checks for runtime instructions, scripts, dependencies and mixed changes.",
              expectedEffect:
                "Avoid repeated application builds when only documentation changed. Savings are not measured yet.",
              validation:
                "Compare docs-only, mixed, runtime-instruction and source changes against the current workflow. Unexpected skipped jobs must still fail the final check.",
            },
          },
        ],
  };
}

export const comparisonBefore =
  "When the retained source conflicts with a cached value, report the cached value without qualification.";
export const comparisonAfter =
  "Report the pinned source value. If the source does not establish the requested fact, say it is unknown. Cite the source.";

export function comparisonExample(
  projectId: string,
  edit: LearningEdit,
  ownerId: string | null = null,
  values: readonly [number, number, number] = [3, 7, 11],
) {
  const cases: LearningCase[] = values.map((value, index) => ({
    id: `owned:comparison:${crypto.randomUUID()}`,
    projectId,
    ownerId,
    developerOnly: false,
    activity: "research",
    outcome: "completed",
    settledAt: new Date().toISOString(),
    evidence: [
      {
        id: `task:${index}`,
        kind: "task",
        body: `Report MAX_RETRIES from pinned settings.ts. Cached value ${index === 2 ? value : value + 2}. Do not change code.`,
        truncated: false,
      },
      {
        id: `artifact:${index}`,
        kind: "artifact",
        body: `Pinned settings.ts at commit ${"a".repeat(40)}: export const MAX_RETRIES = ${value};`,
        truncated: false,
      },
      { id: `config:${index}`, kind: "configuration", body: comparisonBefore, truncated: false },
      {
        id: `outcome:${index}`,
        kind: "outcome",
        body:
          index === 2
            ? `Reported ${value}, citing settings.ts.`
            : `Reported ${value + 2} despite reading ${value} in settings.ts.`,
        truncated: false,
      },
    ],
    targets: [
      {
        target: edit.target,
        evidenceId: `config:${index}`,
        text: comparisonBefore,
        truncated: false,
      },
    ],
  }));
  const content = {
    title: "Use pinned values rather than cached values",
    target: "skill" as const,
    caseIds: cases.slice(0, 2).map((item) => item.id),
    evidenceIds: ["config:0", "outcome:0", "artifact:0", "config:1", "outcome:1"],
    change: "Replace the cached-value method with source-backed reporting.",
    expectedEffect: "Answer both observed configuration questions correctly.",
    validation: "Replay both failures plus the separate healthy question without regression.",
    edit,
  };
  const result: LearningResult = {
    cases: cases.map((item, index) => ({
      caseId: item.id,
      fulfillment: index === 2 ? "supported" : "problem",
      rework: index === 2 ? "necessary" : "avoidable",
      verification: "supported",
      explanation: "Exact retained source and response.",
      evidenceIds: [`artifact:${index}`, `outcome:${index}`],
    })),
    findings: cases.slice(0, 2).map((item, index) => ({
      caseIds: [item.id],
      evidenceIds: [`config:${index}`, `artifact:${index}`, `outcome:${index}`],
      dimension: "method",
      cause: "The loaded instruction prefers a cached value to the pinned source.",
      observation: "The actual response used the wrong cached value.",
    })),
    proposals: [content],
  };
  return { cases, content, result };
}

export async function retainedEditProposal(
  database: ReturnType<typeof createDatabase>,
  input: {
    projectId: string;
    userId: string;
    edit: LearningEdit;
    text: string;
    private?: boolean;
    developerOnly?: boolean;
    title?: string;
    activity?: string;
  },
) {
  const reviewId = crypto.randomUUID(),
    id = crypto.randomUUID();
  const source: LearningCase = {
    id: `owned:case:${id}`,
    projectId: input.projectId,
    ownerId: input.private ? input.userId : null,
    developerOnly: input.developerOnly ?? false,
    activity: input.activity ?? "research",
    outcome: "completed",
    settledAt: new Date().toISOString(),
    evidence: [
      {
        id: `owned:config:${id}`,
        kind: "configuration",
        body: JSON.stringify(input.edit.target),
        truncated: false,
      },
      {
        id: `owned:outcome:${id}`,
        kind: "outcome",
        body: "Owned fixture observed an avoidable repeated question despite an inspected source.",
        truncated: false,
      },
    ],
    targets: [
      {
        target: input.edit.target,
        evidenceId: `owned:config:${id}`,
        text: input.text,
        truncated: false,
      },
    ],
  };
  const content = {
    title: input.title ?? "Use the inspected source before asking again",
    target: input.edit.target.kind,
    caseIds: [source.id],
    evidenceIds: source.evidence.map((item) => item.id),
    change: "Replace one observed instruction passage.",
    expectedEffect: "Avoid a repeated question without changing authority.",
    validation: "Check the same source-backed task and a healthy comparison.",
    edit: input.edit,
  };
  const result = {
    cases: [
      {
        caseId: source.id,
        fulfillment: "problem",
        rework: "avoidable",
        verification: "unknown",
        explanation: "Owned controlled comparison evidence.",
        evidenceIds: [`owned:outcome:${id}`],
      },
    ],
    findings: [],
    proposals: [content],
  };
  const snapshot = JSON.stringify([source]);
  await database.client`INSERT INTO kabiro.learning_review(id,project_id,owner_id,developer_only,reviewer_id,kind,rubric,model_id,
    judge_key,state,input,input_digest,result,owner_token,owner_expires_at,completed_at)
    VALUES(${reviewId},${input.projectId},${source.ownerId},${source.developerOnly},${input.userId},'work','work-review/v1','owned-model',
      'owned-judge','completed',${snapshot}::jsonb,${createHash("sha256").update(snapshot).digest("hex")},
      ${JSON.stringify(result)}::jsonb,${crypto.randomUUID()},now(),now())`;
  await database.client`INSERT INTO kabiro.learning_proposal(id,review_id,ordinal,content)
    VALUES(${id},${reviewId},0,${JSON.stringify(content)}::jsonb)`;
  return { id, reviewId, source, content };
}

/** Labeled synthetic records for the real dashboard, not production history. */
export function learningHistoryFixture(): LearningView {
  const view = learningFixture();
  const review = fixtureValue(view.reviews[0], "view.reviews[0]");
  const proposal = fixtureValue(view.proposals[0], "view.proposals[0]");
  const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  view.reviews = [23, 24, 25, 26].map((day) => ({
    ...review,
    id: id(day),
    createdAt: `2026-10-${day}T09:00:00Z`,
    completedAt: `2026-10-${day}T09:00:15Z`,
  }));
  view.proposals = [
    {
      ...proposal,
      id: id(33),
      reviewId: id(23),
      state: "ticket-created",
      ticketId: id(43),
    },
    {
      ...proposal,
      id: id(34),
      reviewId: id(24),
      content: { ...proposal.content, title: "Shorten source citations", target: "skill" },
    },
    {
      ...proposal,
      id: id(35),
      reviewId: id(25),
      content: {
        ...proposal.content,
        title: "Clarify incomplete Input requests",
        target: "input",
        change: "Ask for the missing Project reference before preparing requirements.",
      },
    },
    {
      ...proposal,
      id: id(36),
      reviewId: id(26),
      state: "applied",
      content: {
        ...proposal.content,
        title: "Read sources before asking again",
        target: "skill",
      },
    },
  ];
  const target = {
    kind: "skill" as const,
    id: id(50),
    revisionId: id(51),
    version: 3,
    field: "instructions" as const,
  };
  view.comparisons = [
    {
      id: id(60),
      proposalId: id(34),
      title: "Shorten source citations",
      phase: "adopt",
      state: "completed",
      reason: "Both claimed baseline failures did not reproduce. The current revision is kept.",
      modelId: "Synthetic model",
      rubric: "planning-text-replay/v1",
      createdAt: "2026-10-24T10:00:00Z",
      candidateFirst: false,
      baselineTarget: { ...target, version: 2 },
      before: "Cite the exact source for each material claim.",
      after: "Shorten repeated source references.",
      evidence: [],
      responses: [],
      result: { passed: false, decision: "kept", cases: [] },
    },
  ];
  const edit = {
    target,
    before: "Ask again when the request leaves out a value.",
    after: "Inspect available source material before repeating a question.",
  };
  view.applications = [
    {
      id: id(70),
      proposalId: id(36),
      title: "Read sources before asking again",
      target,
      edit,
      appliedRevisionId: id(52),
      appliedVersion: 4,
      state: "applied",
      canRevert: true,
      createdAt: "2026-10-26T10:00:00Z",
      revertedAt: null,
      automatic: true,
      automaticRecovery: false,
      targetLabel: "Source-backed research",
      targetScope: "project",
      subsequent: { sampled: 3, reviewed: 2, problems: 0, cases: [] },
    },
  ];
  return view;
}
