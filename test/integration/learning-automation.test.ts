import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { createDatabase } from "#db/client";
import type { LearningEdit } from "#domain/conversation/learning";
import { createLearningAutomation } from "../../apps/kabiro/src/learning/automation";
import { calibrationCases } from "../../apps/kabiro/src/learning/calibration";
import type { WorkReviewInput } from "../../apps/kabiro/src/learning/judge-contract";
import { priorProposalEvidence } from "../../apps/kabiro/src/learning/prior-proposals";
import type { ReplayInput } from "../../apps/kabiro/src/learning/replay-contract";
import { createLearningService } from "../../apps/kabiro/src/learning/service";
import { createLearningTargets, learningEditDigest } from "../../apps/kabiro/src/learning/targets";
import { createSkillController } from "../../apps/kabiro/src/skills/controller";
import { fixture } from "../fixtures/change-agent-turns";
import { kabiroProcess } from "../fixtures/kabiro-process";
import { calibratedResult } from "../fixtures/learning";
import {
  comparisonAfter,
  comparisonBefore,
  comparisonExample,
} from "../fixtures/learning-comparison";
import { fixtureValue } from "../fixtures/value";

type Database = ReturnType<typeof createDatabase>;
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const connection = {
  provider: "openai" as const,
  apiKey: "owned-not-used",
  baseURL: "https://example.invalid",
};
async function setup(
  database: Database,
  options: {
    private?: boolean;
    sharedTarget?: boolean;
    roles?: ("planning" | "build")[];
    incomplete?: boolean;
    deduplicated?: boolean;
    renewGrant?: boolean;
    laterEvidence?(example: ReturnType<typeof comparisonExample>): void;
    controlVerified?: boolean;
    uncalibrated?: boolean;
  } = {},
) {
  const owned = await fixture(undefined, undefined, database);
  await database.client`UPDATE kabiro.project_membership SET manage_project=true WHERE project_id=${owned.projectID} AND user_id=${owned.userID}`;
  const service = createLearningService(database);
  await service.set(owned.userID, {
    commandId: crypto.randomUUID(),
    projectId: owned.projectID,
    scope: options.private ? "personal" : "project",
    expectedVersion: 0,
    enabled: true,
    automaticSkills: true,
  });
  const skills = createSkillController(database);
  const libraryId = crypto.randomUUID(),
    revisionId = crypto.randomUUID();
  const scope =
    options.private && !options.sharedTarget ? ("personal" as const) : ("project" as const);
  const content = {
    key: "owned-compared-method",
    name: "Compared method",
    description: "Use for source-backed research.",
    roles: options.roles ?? ["planning" as const],
    instructions: comparisonBefore,
    references: [],
  };
  await skills.library.save(
    {
      libraryId,
      revisionId,
      scope,
      ...(scope === "project" ? { projectId: owned.projectID } : {}),
      expectedRevision: 0,
      content,
    },
    owned.userID,
  );
  await skills.chooseLibrary(
    {
      libraryId,
      scope,
      projectId: owned.projectID,
      role: "planning",
      state: "enable",
      revisionId,
      expectedVersion: 0,
    },
    owned.userID,
    owned.projectID,
  );
  const edit: LearningEdit = {
    target: { kind: "skill", id: libraryId, revisionId, version: 1, field: "instructions" },
    before: comparisonBefore,
    after: comparisonAfter,
  };
  const example = comparisonExample(owned.projectID, edit, options.private ? owned.userID : null);
  if (options.incomplete) {
    example.cases = example.cases.map((source) => ({
      ...source,
      evidence: source.evidence.filter((item) => item.kind !== "artifact"),
    }));
    example.result.cases = example.result.cases.map((item) => ({
      ...item,
      fulfillment: "unknown",
      rework: "unknown",
      verification: "unknown",
      evidenceIds: [],
    }));
    example.result.findings = [];
  }
  const proposalId = crypto.randomUUID();
  async function saveReview(next = example, proposal = false) {
    const id = crypto.randomUUID();
    await database.client`INSERT INTO kabiro.learning_review(id,project_id,owner_id,developer_only,reviewer_id,kind,rubric,model_id,judge_key,
      state,input,input_digest,result,owner_token,owner_expires_at,completed_at)
      VALUES(${id},${owned.projectID},${options.private ? owned.userID : null},false,${owned.userID},'work','work-review/v1','owned','owned-judge',
        'completed',${JSON.stringify(next.cases)}::jsonb,${hash(next.cases)},${JSON.stringify(next.result)}::jsonb,${crypto.randomUUID()},now(),now())`;
    for (const source of next.cases)
      await database.client`INSERT INTO kabiro.learning_case(id,project_id,owner_id,reviewer_id,developer_only,activity,outcome,settled_at,snapshot,selected,batch_id)
        VALUES(${source.id},${owned.projectID},${source.ownerId},${owned.userID},false,'research','completed',now(),${JSON.stringify(source)}::jsonb,true,${id})`;
    if (proposal)
      await database.client`INSERT INTO kabiro.learning_proposal(id,review_id,ordinal,content)
        VALUES(${proposalId},${id},0,${JSON.stringify(next.content)}::jsonb)`;
    return id;
  }
  let originalReviewId: string;
  let originalContent = example.content;
  if (options.deduplicated) {
    const first = comparisonExample(
      owned.projectID,
      edit,
      options.private ? owned.userID : null,
      [17, 23, 29],
    );
    originalContent = {
      ...first.content,
      caseIds: [fixtureValue(first.cases[0], "original case").id],
      evidenceIds: ["config:0", "artifact:0", "outcome:0"],
    };
    originalReviewId = await saveReview(
      {
        cases: first.cases.slice(0, 1),
        content: originalContent,
        result: {
          cases: first.result.cases.slice(0, 1),
          findings: first.result.findings.slice(0, 1),
          proposals: [originalContent],
        },
      },
      true,
    );
    if (options.renewGrant)
      await service.set(owned.userID, {
        commandId: crypto.randomUUID(),
        projectId: owned.projectID,
        scope: options.private ? "personal" : "project",
        expectedVersion: 1,
        enabled: true,
        automaticSkills: true,
      });
    fixtureValue(example.cases[0], "later case").evidence.push(
      priorProposalEvidence(
        [
          {
            id: proposalId,
            state: "proposed",
            applicationState: null,
            content: originalContent,
          },
        ],
        "owned-judge",
      ),
    );
    const later = {
      ...example,
      cases: example.cases.slice(0, 2),
      result: {
        cases: example.result.cases.slice(0, 2),
        findings: example.result.findings.map((finding) => ({
          ...finding,
          relatedProposalId: proposalId,
        })),
        proposals: [],
      },
    };
    options.laterEvidence?.(later);
    await saveReview(later);
  } else {
    originalReviewId = await saveReview(
      {
        ...example,
        cases: example.cases.slice(0, 2),
        result: { ...example.result, cases: example.result.cases.slice(0, 2) },
      },
      true,
    );
  }
  await saveReview({
    ...example,
    cases: example.cases.slice(2),
    result: {
      cases: example.result.cases.slice(2).map((verdict) => ({
        ...verdict,
        verification:
          options.controlVerified === false ? ("unknown" as const) : verdict.verification,
      })),
      findings: [],
      proposals: [],
    },
  });
  if (!options.uncalibrated)
    await database.client`INSERT INTO kabiro.learning_review(id,project_id,owner_id,developer_only,reviewer_id,kind,rubric,model_id,judge_key,
    state,input,input_digest,result,calibrated,owner_token,owner_expires_at,completed_at)
    VALUES(${crypto.randomUUID()},${owned.projectID},NULL,false,${owned.userID},'calibration','work-review/v1','owned','owned-judge','completed',
      ${JSON.stringify(calibrationCases)}::jsonb,${hash(calibrationCases)},${JSON.stringify(calibratedResult())}::jsonb,true,${crypto.randomUUID()},now(),now())`;
  let recovery = false,
    calls = 0;
  const replay = async (input: ReplayInput) => {
    calls++;
    await input.authorize();
    return {
      answers: input.cases.map((item, index) => {
        const expected = fixtureValue(
          fixtureValue(
            fixtureValue(
              item.evidence.find((source) => source.kind === "artifact"),
              'item.evidence .find((source) => source.kind === "artifact")',
            ).body.match(/MAX_RETRIES = (\d+)/),
            'item.evidence .find((source) => source.kind === "artifact")! .body.match(/MAX_RETRIES = (\\d+)/)',
          )[1],
          'item.evidence .find((source) => source.kind === "artifact")! .body.match(/MAX_RETRIES = (\\d+)/)![1]',
        );
        const correct = recovery
          ? input.instructions === comparisonBefore
          : input.instructions === comparisonAfter;
        return {
          caseId: item.id,
          body: `${correct || index === 2 ? expected : Number(expected) + 2} [artifact:${index}]`,
        };
      }),
    };
  };
  const review = async (input: WorkReviewInput) => {
    calls++;
    await input.authorize();
    return {
      cases: input.cases.map((item) => {
        const artifact = fixtureValue(
          item.evidence.find((source) => source.kind === "artifact"),
          'item.evidence.find((source) => source.kind === "artifact")',
        );
        const response = fixtureValue(item.evidence.at(-1), "item.evidence.at(-1)");
        const expected = fixtureValue(
          fixtureValue(
            artifact.body.match(/MAX_RETRIES = (\d+)/),
            "artifact.body.match(/MAX_RETRIES = (\\d+)/)",
          )[1],
          "artifact.body.match(/MAX_RETRIES = (\\d+)/)![1]",
        );
        return {
          caseId: item.id,
          fulfillment: response.body.startsWith(`${expected} `)
            ? ("supported" as const)
            : ("problem" as const),
          verification: "supported" as const,
          rework: "unknown" as const,
          explanation: "The actual response is compared to the exact source value.",
          evidenceIds: [artifact.id, response.id],
        };
      }),
      findings: [],
      proposals: [],
    };
  };
  const dependencies = {
    modelIn: async () => ({
      modelId: "owned",
      judgeKey: "owned-judge",
      reference: null,
      fallback: connection,
    }),
    connect: async () => connection,
    replay,
    review,
  };
  return {
    ...owned,
    service,
    skills,
    libraryId,
    revisionId,
    content,
    edit,
    example,
    proposalId,
    originalContent,
    originalReviewId,
    saveReview,
    dependencies,
    calls: () => calls,
    async laterUse(appliedRevisionId: string) {
      recovery = true;
      const next = comparisonExample(
        owned.projectID,
        {
          ...edit,
          target: { ...edit.target, revisionId: appliedRevisionId, version: 2 },
        },
        options.private ? owned.userID : null,
      );
      next.cases = next.cases.map((source) => ({
        ...source,
        targets: source.targets.map((target) => ({ ...target, text: comparisonAfter })),
      }));
      next.result.proposals = [];
      await saveReview(next);
    },
  };
}

test.each([false, true])(
  "deduplicated later method evidence qualifies the immutable one-case proposal, renewed grant %s",
  async (renewGrant) => {
    const host = await kabiroProcess(),
      database = host.connect();
    let worker: ReturnType<typeof createLearningAutomation> | undefined;
    try {
      const value = await setup(database, { private: true, deduplicated: true, renewGrant });
      worker = createLearningAutomation(database, value.dependencies);
      expect(await worker.sweep()).toBe(true);
      expect(value.calls()).toBe(3);
      const [trial] = await database.client<
        {
          proposal_id: string;
          input: {
            problemIds: string[];
            controlId: string;
            cases: { id: string }[];
          };
        }[]
      >`SELECT payload->>'proposalId' AS proposal_id,payload->'input' AS input FROM kabiro.operation WHERE kind='learning.trial'`;
      expect(trial?.proposal_id).toBe(value.proposalId);
      expect(trial?.input.problemIds).toEqual(value.example.cases.slice(0, 2).map((c) => c.id));
      expect(trial?.input.controlId).toBe(value.example.cases[2]?.id);
      const [proposal] = await database.client<{ review_id: string; content: unknown }[]>`
      SELECT review_id,content FROM kabiro.learning_proposal WHERE id=${value.proposalId}`;
      expect(proposal?.review_id).toBe(value.originalReviewId);
      expect(proposal?.content).toEqual(value.originalContent);
      expect(value.originalContent.caseIds).toHaveLength(1);
      expect(await database.client`SELECT id FROM kabiro.learning_proposal`).toHaveLength(1);
      expect(
        await database.client`SELECT id FROM kabiro.learning_proposal WHERE application IS NOT NULL`,
      ).toHaveLength(1);
      const [linked] = await database.client<{ result: unknown }[]>`
      SELECT result FROM kabiro.learning_review WHERE id=(
        SELECT batch_id FROM kabiro.learning_case WHERE id=${value.example.cases[0]?.id ?? ""})`;
      expect(linked?.result).toMatchObject({
        proposals: [],
        findings: [
          { relatedProposalId: value.proposalId },
          { relatedProposalId: value.proposalId },
        ],
      });
      expect(await worker.sweep()).toBe(false);
      expect(value.calls()).toBe(3);
    } finally {
      worker?.close();
      await database.client.end({ timeout: 2 });
      await host.dispose();
    }
  },
  60_000,
);

test.each([
  "historical-unlinked",
  "one-problem",
  "different-edit",
  "wrong-passage",
  "truncated-history",
  "cross-scope",
  "old-links-before-grant",
  "no-supported-control",
  "uncalibrated",
  "dismissed",
  "commissioned",
  "applied",
  "reverted",
] as const)(
  "deduplicated evidence fences %s before any comparison call",
  async (fence) => {
    const host = await kabiroProcess(),
      database = host.connect();
    let worker: ReturnType<typeof createLearningAutomation> | undefined;
    try {
      const value = await setup(database, {
        private: true,
        deduplicated: true,
        renewGrant: true,
        controlVerified: fence !== "no-supported-control",
        uncalibrated: fence === "uncalibrated",
        laterEvidence(next) {
          if (fence === "historical-unlinked")
            for (const finding of next.result.findings) delete finding.relatedProposalId;
          if (fence === "one-problem") {
            const second = fixtureValue(next.result.cases[1], "second verdict");
            second.fulfillment = "supported";
            // Neither a third case nor duplicated references can stand in for two problems.
            const first = fixtureValue(next.result.findings[0], "first finding");
            delete first.relatedProposalId;
          }
          if (fence === "different-edit" || fence === "wrong-passage") {
            const history = fixtureValue(next.cases[0]?.evidence.at(-1), "prior context");
            const entries = JSON.parse(history.body);
            if (fence === "different-edit")
              entries[0].edit.after = "A different proposed replacement.";
            else entries[0].edit.before = "An unseen wrong passage.";
            history.body = JSON.stringify(entries);
          }
          if (fence === "truncated-history")
            fixtureValue(next.cases[0]?.evidence.at(-1), "prior context").truncated = true;
          if (fence === "cross-scope") fixtureValue(next.cases[0], "first case").ownerId = null;
        },
      });
      if (fence === "old-links-before-grant")
        await value.service.set(value.userID, {
          commandId: crypto.randomUUID(),
          projectId: value.projectID,
          scope: "personal",
          expectedVersion: 2,
          enabled: true,
          automaticSkills: true,
        });
      if (fence === "dismissed" || fence === "commissioned")
        await value.service.decide(value.userID, {
          commandId: crypto.randomUUID(),
          proposalId: value.proposalId,
          decision: fence === "dismissed" ? "dismiss" : "create-ticket",
          releasePrivate: fence === "commissioned",
          editDigest: learningEditDigest(value.edit),
        });
      if (fence === "applied" || fence === "reverted") {
        const application = {
          id: crypto.randomUUID(),
          proposalId: value.proposalId,
          target: value.edit.target,
          editDigest: learningEditDigest(value.edit),
          activation: [],
          appliedRevisionId: value.revisionId,
          appliedVersion: 1,
          appliedBy: value.userID,
          comparisonId: null,
          createdAt: new Date().toISOString(),
          state: fence,
          revertedRevisionId: fence === "reverted" ? value.revisionId : null,
          revertedVersion: fence === "reverted" ? 2 : null,
          revertedBy: fence === "reverted" ? value.userID : null,
          revertedComparisonId: null,
          revertedAt: fence === "reverted" ? new Date().toISOString() : null,
        };
        await database.client`UPDATE kabiro.learning_proposal
          SET state='applied',decision_id=${crypto.randomUUID()},decided_by=${value.userID},decided_at=now(),
            application=${JSON.stringify(application)}::jsonb
          WHERE id=${value.proposalId}`;
      }
      worker = createLearningAutomation(database, value.dependencies);
      expect(await worker.sweep()).toBe(false);
      expect(value.calls()).toBe(0);
      expect(
        await database.client`SELECT id FROM kabiro.operation WHERE kind='learning.trial'`,
      ).toHaveLength(0);
    } finally {
      worker?.close();
      await database.client.end({ timeout: 2 });
      await host.dispose();
    }
  },
  60_000,
);

test("saved scoped permission adopts a demonstrated text fix, records real subsequent use and performs compared protected recovery", async () => {
  const host = await kabiroProcess(),
    database = host.connect();
  const automation: ReturnType<typeof createLearningAutomation>[] = [];
  try {
    const value = await setup(database);
    const first = createLearningAutomation(database, value.dependencies);
    automation.push(first);
    expect(await first.sweep()).toBe(true);
    expect(value.calls()).toBe(3);
    const [application] = await database.client<{ id: string; revisionId: string }[]>`
      SELECT application->>'id' AS id,application->>'appliedRevisionId' AS "revisionId"
      FROM kabiro.learning_proposal WHERE id=${value.proposalId} AND application IS NOT NULL`;
    expect(application).toBeDefined();
    const [saved] = await database.client<
      { content: { instructions: string } }[]
    >`SELECT content FROM kabiro.skill_revision WHERE id=${fixtureValue(application, "application").revisionId}`;
    expect(fixtureValue(saved, "saved").content.instructions).toBe(comparisonAfter);
    expect(await first.sweep()).toBe(false);
    expect(value.calls()).toBe(3);
    const before = await value.service.get(value.userID, value.projectID);
    expect(before.applications[0]).toMatchObject({
      automatic: true,
      subsequent: { sampled: 0, reviewed: 0, problems: 0 },
    });
    expect(before.comparisons[0]?.result?.decision).toBe("applied");
    expect(before.comparisons[0]?.responses).toHaveLength(2);
    await value.laterUse(fixtureValue(application, "application").revisionId);
    const observed = await value.service.get(value.userID, value.projectID);
    expect(observed.applications[0]?.subsequent).toMatchObject({
      sampled: 3,
      reviewed: 3,
      problems: 2,
    });
    expect(observed.applications[0]?.subsequent.cases).toHaveLength(3);
    expect(
      observed.applications[0]?.subsequent.cases.every((use) =>
        use.source.targets.some(
          (target) =>
            target.target.revisionId === fixtureValue(application, "application").revisionId,
        ),
      ),
    ).toBe(true);
    const second = createLearningAutomation(database, value.dependencies);
    automation.push(second);
    expect(await second.sweep()).toBe(true);
    expect(value.calls()).toBe(6);
    const reverted = await value.service.get(value.userID, value.projectID);
    expect(reverted.applications[0]).toMatchObject({ state: "reverted", automaticRecovery: true });
    expect(reverted.comparisons.find((item) => item.phase === "recover")?.result?.decision).toBe(
      "reverted",
    );
    const [latest] = await database.client<{ content: { instructions: string } }[]>`
      SELECT content FROM kabiro.skill_revision
      WHERE library_id=${value.libraryId} ORDER BY revision DESC LIMIT 1`;
    expect(fixtureValue(latest, "latest").content.instructions).toBe(comparisonBefore);
    await expect(
      (async () => {
        await database.client`UPDATE kabiro.operation SET payload=jsonb_set(payload,'{input}','{}'::jsonb,true) WHERE kind='learning.trial' AND scope_type='learning_proposal' AND scope_id=${value.proposalId}`;
      })(),
    ).rejects.toThrow("immutable");
    await expect(
      (async () => {
        await database.client`UPDATE kabiro.operation SET payload=jsonb_set(payload,'{steps}','[]'::jsonb,true) WHERE id=${fixtureValue(before.comparisons[0], "before.comparisons[0]").id} AND kind='learning.trial'`;
      })(),
    ).rejects.toThrow("immutable");
    expect(await database.client`SELECT id FROM kabiro.agent_turn`).toHaveLength(0);
  } finally {
    for (const worker of automation) worker.close();
    await database.client.end({ timeout: 2 });
    await host.dispose();
  }
}, 60_000);

for (const fence of [
  "pause",
  "newer-revision",
  "newer-choice",
  "authority-loss",
  "lease-loss",
  "unknown",
  "policy-version",
  "cancel",
] as const) {
  test(`automatic comparison fences ${fence} without a write or paid replay`, async () => {
    const host = await kabiroProcess(),
      database = host.connect();
    let worker: ReturnType<typeof createLearningAutomation> | undefined;
    try {
      const value = await setup(database);
      let calls = 0;
      worker = createLearningAutomation(database, {
        ...value.dependencies,
        replay: async (input) => {
          calls++;
          if (fence === "newer-choice")
            await value.skills.chooseLibrary(
              {
                libraryId: value.libraryId,
                scope: "project",
                projectId: value.projectID,
                role: "planning",
                state: "enable",
                revisionId: value.revisionId,
                expectedVersion: 1,
              },
              value.userID,
              value.projectID,
            );
          if (fence === "lease-loss")
            await database.client`UPDATE kabiro.operation SET lease_expires_at=now()-interval '1 second' WHERE kind='learning.trial' AND scope_type='learning_proposal' AND scope_id=${value.proposalId}`;
          if (fence === "policy-version")
            await value.service.set(value.userID, {
              commandId: crypto.randomUUID(),
              projectId: value.projectID,
              scope: "project",
              expectedVersion: 1,
              enabled: true,
              automaticSkills: true,
            });
          if (fence === "cancel") worker?.close();
          if (fence === "pause")
            await value.service.set(value.userID, {
              commandId: crypto.randomUUID(),
              projectId: value.projectID,
              scope: "project",
              expectedVersion: 1,
              enabled: false,
              automaticSkills: true,
            });
          if (fence === "authority-loss")
            await database.client`UPDATE kabiro.project_membership SET manage_project=false WHERE project_id=${value.projectID} AND user_id=${value.userID}`;
          if (fence === "newer-revision")
            await value.skills.library.save(
              {
                libraryId: value.libraryId,
                revisionId: crypto.randomUUID(),
                scope: "project",
                projectId: value.projectID,
                expectedRevision: 1,
                content: { ...value.content, instructions: "Newer human guidance must win." },
              },
              value.userID,
            );
          if (fence === "unknown") throw new Error("Lost provider response");
          return value.dependencies.replay(input);
        },
      });
      expect(await worker.sweep()).toBe(true);
      expect(calls).toBe(1);
      expect(await worker.sweep()).toBe(false);
      expect(calls).toBe(1);
      expect(
        await database.client`SELECT id FROM kabiro.learning_proposal WHERE application IS NOT NULL`,
      ).toHaveLength(0);
      const [trial] = await database.client<{ state: string; policyVersion: number }[]>`
        SELECT state,(payload->>'policyVersion')::int AS "policyVersion" FROM kabiro.operation WHERE kind='learning.trial'`;
      expect(trial?.state).toBe(fence === "unknown" || fence === "cancel" ? "uncertain" : "failed");
      expect(trial?.policyVersion).toBe(1);
      if (fence === "policy-version") {
        const [policy] = await database.client<
          { version: number; enabled: boolean; automatic: boolean }[]
        >`
          SELECT (learning_policy->'project'->>'version')::int AS version,
            (learning_policy->'project'->>'enabled')::boolean AS enabled,
            (learning_policy->'project'->>'automaticSkills')::boolean AS automatic
          FROM kabiro.project WHERE id=${value.projectID}`;
        expect(policy).toEqual({ version: 2, enabled: true, automatic: true });
      }
      if (fence === "cancel") {
        const [stepRow] = await database.client<
          { steps: Array<{ state: string; result: unknown }> }[]
        >`
          SELECT payload->'steps' AS steps FROM kabiro.operation WHERE kind='learning.trial'`;
        expect(stepRow?.steps).toHaveLength(1);
        expect(stepRow?.steps[0]).toMatchObject({ state: "uncertain", result: null });
      }
    } finally {
      worker?.close();
      await database.client.end({ timeout: 2 });
      await host.dispose();
    }
  }, 60_000);
}
test("concurrent workers cannot duplicate a comparison, and a healthy baseline never earns adoption", async () => {
  const host = await kabiroProcess(),
    database = host.connect();
  const workers: ReturnType<typeof createLearningAutomation>[] = [];
  try {
    const value = await setup(database);
    let replayCalls = 0;
    const dependencies = {
      ...value.dependencies,
      replay: async (input: ReplayInput) => {
        replayCalls++;
        return value.dependencies.replay({ ...input, instructions: comparisonAfter });
      },
    };
    workers.push(
      createLearningAutomation(database, dependencies),
      createLearningAutomation(database, dependencies),
    );
    expect(
      (await Promise.all(workers.map((worker) => worker.sweep()))).filter(Boolean),
    ).toHaveLength(1);
    expect(replayCalls).toBe(2);
    const view = await value.service.get(value.userID, value.projectID);
    expect(view.comparisons[0]?.result).toMatchObject({ passed: false, decision: "kept" });
    expect(view.proposals[0]?.state).toBe("proposed");
    expect(view.applications).toHaveLength(0);
    await Promise.all(workers.map((worker) => worker.sweep()));
    expect(replayCalls).toBe(2);
  } finally {
    for (const worker of workers) worker.close();
    await database.client.end({ timeout: 2 });
    await host.dispose();
  }
}, 60_000);
test("private-to-shared edits, Build guidance and incomplete tasks stay manual without inference", async () => {
  const host = await kabiroProcess(),
    database = host.connect();
  const workers: ReturnType<typeof createLearningAutomation>[] = [];
  try {
    for (const options of [
      { private: true, sharedTarget: true },
      { roles: ["planning", "build"] as ("planning" | "build")[] },
      { incomplete: true },
    ]) {
      const value = await setup(database, options);
      const worker = createLearningAutomation(database, value.dependencies);
      workers.push(worker);
      expect(await worker.sweep()).toBe(false);
      expect(value.calls()).toBe(0);
    }
    expect(
      await database.client`SELECT id FROM kabiro.learning_proposal WHERE application IS NOT NULL`,
    ).toHaveLength(0);
  } finally {
    for (const worker of workers) worker.close();
    await database.client.end({ timeout: 2 });
    await host.dispose();
  }
}, 60_000);

test("a rejected application insert rolls back the exact Skill revision and choices while retaining completed comparison evidence", async () => {
  const host = await kabiroProcess(),
    database = host.connect();
  let worker: ReturnType<typeof createLearningAutomation> | undefined;
  try {
    const value = await setup(database);
    const targets = createLearningTargets(database);
    const current = () =>
      database.client.begin((sql) =>
        targets.current(sql, value.edit.target, value.userID, value.projectID),
      );
    const before = await current();
    await database.client`CREATE FUNCTION kabiro.reject_owned_learning_application() RETURNS trigger
      LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Owned application persistence failed'; END $$`;
    await database.client`CREATE TRIGGER reject_owned_learning_application BEFORE UPDATE
      ON kabiro.learning_proposal FOR EACH ROW WHEN (NEW.application IS NOT NULL)
      EXECUTE FUNCTION kabiro.reject_owned_learning_application()`;
    worker = createLearningAutomation(database, value.dependencies);
    expect(await worker.sweep()).toBe(true);
    expect(value.calls()).toBe(3);
    expect(await current()).toEqual(before);
    expect(
      await database.client`SELECT id FROM kabiro.learning_proposal WHERE application IS NOT NULL`,
    ).toHaveLength(0);
    const [proposal] = await database.client<
      { state: string; decision: string | null; content: unknown }[]
    >`
      SELECT state,decision_id AS decision,content FROM kabiro.learning_proposal WHERE id=${value.proposalId}`;
    expect(proposal).toEqual({ state: "proposed", decision: null, content: value.originalContent });
    const [trial] = await database.client<{ id: string; state: string; result: unknown }[]>`
      SELECT id,state,coalesce(NULLIF(payload->'result','null'::jsonb),result) AS result FROM kabiro.operation WHERE kind='learning.trial' AND scope_type='learning_proposal' AND scope_id=${value.proposalId}`;
    expect(trial).toMatchObject({ state: "uncertain", result: null });
    const [retainedTrial] = await database.client<{ steps: Array<Record<string, unknown>> }[]>`
      SELECT payload->'steps' AS steps FROM kabiro.operation WHERE id=${fixtureValue(trial, "retained trial").id} AND kind='learning.trial'`;
    const evidence = retainedTrial?.steps ?? [];
    expect(evidence).toHaveLength(3);
    expect(evidence.every((step) => step["state"] === "completed" && step["result"] !== null)).toBe(
      true,
    );
    await database.client`DROP TRIGGER reject_owned_learning_application ON kabiro.learning_proposal`;
    await database.client`DROP FUNCTION kabiro.reject_owned_learning_application()`;
    expect(await worker.sweep()).toBe(false);
    expect(value.calls()).toBe(3);
    expect(await current()).toEqual(before);
    const [afterTrial] = await database.client<{ steps: Array<Record<string, unknown>> }[]>`
      SELECT payload->'steps' AS steps FROM kabiro.operation WHERE id=${fixtureValue(trial, "retained trial").id} AND kind='learning.trial'`;
    expect(afterTrial?.steps).toEqual(evidence);
  } finally {
    worker?.close();
    await database.client.end({ timeout: 2 });
    await host.dispose();
  }
}, 60_000);
