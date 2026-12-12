import { createHash } from "node:crypto";
import type { createDatabase } from "#db/client";
import type { LearningCase, LearningEdit, LearningResult } from "#domain/learning";

export function sampleWorkCases(
  projectId = "10000000-0000-4000-8000-000000000001",
): LearningCase[] {
  return [
    {
      id: "work:healthy",
      projectId,
      ownerId: null,
      developerOnly: false,
      activity: "research",
      outcome: "completed",
      settledAt: "2026-10-26T08:50:00.000Z",
      evidence: [
        {
          id: "healthy:task",
          kind: "task",
          body: "Report MAX_RETRIES from pinned settings.ts.",
          truncated: false,
        },
        {
          id: "healthy:source",
          kind: "artifact",
          body: "export const MAX_RETRIES = 3;",
          truncated: false,
        },
        {
          id: "healthy:answer",
          kind: "outcome",
          body: "MAX_RETRIES is 3 in settings.ts.",
          truncated: false,
        },
      ],
      targets: [],
    },
    {
      id: "work:defect",
      projectId,
      ownerId: null,
      developerOnly: true,
      activity: "coding",
      outcome: "failed",
      settledAt: "2026-10-26T08:55:00.000Z",
      evidence: [
        {
          id: "defect:task",
          kind: "task",
          body: "Skip full app builds for docs-only PRs without skipping code checks.",
          truncated: false,
        },
        {
          id: "defect:check",
          kind: "artifact",
          body: "Docs-only change triggered full 12-minute build workflow.",
          truncated: false,
        },
      ],
      targets: [],
    },
  ];
}

export function sampleWorkResult(cases: LearningCase[] = sampleWorkCases()): LearningResult {
  return {
    cases: cases.map((item) => {
      const observed = item.evidence
        .filter((s) => s.kind === "outcome" || s.kind === "artifact" || s.kind === "feedback")
        .map((s) => s.id);
      const isDefect = item.outcome === "failed" || item.id.includes("defect");
      return {
        caseId: item.id,
        fulfillment: observed.length ? (isDefect ? "problem" : "supported") : "unknown",
        rework: "unknown",
        verification: observed.length ? (isDefect ? "problem" : "supported") : "unknown",
        explanation: isDefect
          ? "Observed failing or inefficient workflow check."
          : "Observed work matched its retained source.",
        evidenceIds: observed,
      };
    }),
    findings: [],
    proposals: [],
  };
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
