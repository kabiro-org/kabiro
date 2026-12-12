import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { createDatabase } from "#db/client";
import type { LearningEdit } from "#domain/learning";
import { createLearningAutomation } from "../../apps/kabiro/src/agents/learning/automation";
import { calibrationCases } from "../../apps/kabiro/src/agents/learning/calibration";
import type { WorkReviewInput } from "../../apps/kabiro/src/agents/learning/judge";
import { priorProposalEvidence } from "../../apps/kabiro/src/agents/learning/prior-proposals";
import type { ReplayInput } from "../../apps/kabiro/src/agents/learning/replay";
import { createLearningService } from "../../apps/kabiro/src/agents/learning/service";
import {
  createLearningTargets,
  learningEditDigest,
} from "../../apps/kabiro/src/agents/learning/targets";
import { createSkillController } from "../../apps/kabiro/src/agents/skills/controller";
import { fixture } from "../fixtures/change-agent-turns";
import { kabiroProcess } from "../fixtures/kabiro-process";
import {
  calibratedResult,
  comparisonAfter,
  comparisonBefore,
  comparisonExample,
} from "../fixtures/learning";
import { fixtureValue } from "../fixtures/value";

type Db = ReturnType<typeof createDatabase>;
type Worker = ReturnType<typeof createLearningAutomation>;
const uid = () => crypto.randomUUID();
const must = <T>(v: T | undefined, label = "fixture") => fixtureValue(v, label);
const hash = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const conn = {
  provider: "openai" as const,
  apiKey: "owned-not-used",
  baseURL: "https://example.invalid",
};

function artifactRetries(ev: readonly { kind: string; id: string; body: string }[]) {
  const artifact = must(ev.find((s) => s.kind === "artifact"));
  const expected = must(must(artifact.body.match(/MAX_RETRIES = (\d+)/))[1]);
  return { artifact, expected };
}

async function withDb<T>(
  run: (ctx: {
    db: Db;
    makeWorker: (deps: Parameters<typeof createLearningAutomation>[1]) => Worker;
  }) => Promise<T>,
) {
  const host = await kabiroProcess(),
    db = host.connect();
  const workers: Worker[] = [];
  try {
    return await run({
      db,
      makeWorker: (deps) => {
        const w = createLearningAutomation(db, deps);
        workers.push(w);
        return w;
      },
    });
  } finally {
    for (const w of workers) w.close();
    await db.client.end({ timeout: 2 });
    await host.dispose();
  }
}

async function setup(
  db: Db,
  opts: {
    private?: boolean;
    sharedTarget?: boolean;
    roles?: ("planning" | "build")[];
    incomplete?: boolean;
    deduplicated?: boolean;
    renewGrant?: boolean;
    laterEvidence?(ex: ReturnType<typeof comparisonExample>): void;
    controlVerified?: boolean;
    uncalibrated?: boolean;
  } = {},
) {
  const o = await fixture(undefined, undefined, db);
  await db.client`UPDATE kabiro.project_membership SET manage_project=true WHERE project_id=${o.projectID} AND user_id=${o.userID}`;
  const svc = createLearningService(db);
  const policyScope = opts.private ? "personal" : "project";
  const setPolicy = (expectedVersion: number, enabled = true, automaticSkills = true) =>
    svc.set(o.userID, {
      commandId: uid(),
      projectId: o.projectID,
      scope: policyScope,
      expectedVersion,
      enabled,
      automaticSkills,
    });
  await setPolicy(0);
  const skills = createSkillController(db);
  const libId = uid(),
    revId = uid();
  const scope = opts.private && !opts.sharedTarget ? ("personal" as const) : ("project" as const);
  const content = {
    key: "owned-compared-method",
    name: "Compared method",
    description: "Use for source-backed research.",
    roles: opts.roles ?? ["planning" as const],
    instructions: comparisonBefore,
    references: [],
  };
  await skills.library.save(
    {
      libraryId: libId,
      revisionId: revId,
      scope,
      ...(scope === "project" ? { projectId: o.projectID } : {}),
      expectedRevision: 0,
      content,
    },
    o.userID,
  );
  await skills.chooseLibrary(
    {
      libraryId: libId,
      scope,
      projectId: o.projectID,
      role: "planning",
      state: "enable",
      revisionId: revId,
      expectedVersion: 0,
    },
    o.userID,
    o.projectID,
  );
  const edit: LearningEdit = {
    target: { kind: "skill", id: libId, revisionId: revId, version: 1, field: "instructions" },
    before: comparisonBefore,
    after: comparisonAfter,
  };
  const ex = comparisonExample(o.projectID, edit, opts.private ? o.userID : null);
  if (opts.incomplete) {
    ex.cases = ex.cases.map((s) => ({
      ...s,
      evidence: s.evidence.filter((i) => i.kind !== "artifact"),
    }));
    ex.result.cases = ex.result.cases.map((i) => ({
      ...i,
      fulfillment: "unknown",
      rework: "unknown",
      verification: "unknown",
      evidenceIds: [],
    }));
    ex.result.findings = [];
  }
  const proposalId = uid();
  const saveReview = async (next = ex, proposal = false) => {
    const id = uid();
    await db.client`INSERT INTO kabiro.learning_review(id,project_id,owner_id,developer_only,reviewer_id,kind,rubric,model_id,judge_key,state,input,input_digest,result,owner_token,owner_expires_at,completed_at)
      VALUES(${id},${o.projectID},${opts.private ? o.userID : null},false,${o.userID},'work','work-review/v1','owned','owned-judge','completed',${JSON.stringify(next.cases)}::jsonb,${hash(next.cases)},${JSON.stringify(next.result)}::jsonb,${uid()},now(),now())`;
    for (const s of next.cases)
      await db.client`INSERT INTO kabiro.learning_case(id,project_id,owner_id,reviewer_id,developer_only,activity,outcome,settled_at,snapshot,selected,batch_id)
        VALUES(${s.id},${o.projectID},${s.ownerId},${o.userID},false,'research','completed',now(),${JSON.stringify(s)}::jsonb,true,${id})`;
    if (proposal)
      await db.client`INSERT INTO kabiro.learning_proposal(id,review_id,ordinal,content) VALUES(${proposalId},${id},0,${JSON.stringify(next.content)}::jsonb)`;
    return id;
  };
  let origRevId: string;
  let origContent = ex.content;
  if (opts.deduplicated) {
    const first = comparisonExample(
      o.projectID,
      edit,
      opts.private ? o.userID : null,
      [17, 23, 29],
    );
    origContent = {
      ...first.content,
      caseIds: [must(first.cases[0]).id],
      evidenceIds: ["config:0", "artifact:0", "outcome:0"],
    };
    origRevId = await saveReview(
      {
        cases: first.cases.slice(0, 1),
        content: origContent,
        result: {
          cases: first.result.cases.slice(0, 1),
          findings: first.result.findings.slice(0, 1),
          proposals: [origContent],
        },
      },
      true,
    );
    if (opts.renewGrant) await setPolicy(1);
    must(ex.cases[0]).evidence.push(
      priorProposalEvidence(
        [{ id: proposalId, state: "proposed", applicationState: null, content: origContent }],
        "owned-judge",
      ),
    );
    const later = {
      ...ex,
      cases: ex.cases.slice(0, 2),
      result: {
        cases: ex.result.cases.slice(0, 2),
        findings: ex.result.findings.map((f) => ({ ...f, relatedProposalId: proposalId })),
        proposals: [],
      },
    };
    opts.laterEvidence?.(later);
    await saveReview(later);
  } else {
    origRevId = await saveReview(
      {
        ...ex,
        cases: ex.cases.slice(0, 2),
        result: { ...ex.result, cases: ex.result.cases.slice(0, 2) },
      },
      true,
    );
  }
  await saveReview({
    ...ex,
    cases: ex.cases.slice(2),
    result: {
      cases: ex.result.cases.slice(2).map((v) => ({
        ...v,
        verification: opts.controlVerified === false ? ("unknown" as const) : v.verification,
      })),
      findings: [],
      proposals: [],
    },
  });
  if (!opts.uncalibrated)
    await db.client`INSERT INTO kabiro.learning_review(id,project_id,owner_id,developer_only,reviewer_id,kind,rubric,model_id,judge_key,state,input,input_digest,result,calibrated,owner_token,owner_expires_at,completed_at)
      VALUES(${uid()},${o.projectID},NULL,false,${o.userID},'calibration','work-review/v1','owned','owned-judge','completed',${JSON.stringify(calibrationCases)}::jsonb,${hash(calibrationCases)},${JSON.stringify(calibratedResult())}::jsonb,true,${uid()},now(),now())`;
  let recovery = false,
    calls = 0;
  const replay = async (input: ReplayInput) => {
    calls++;
    await input.authorize();
    return {
      answers: input.cases.map((item, i) => {
        const { expected } = artifactRetries(item.evidence);
        const ok = recovery
          ? input.instructions === comparisonBefore
          : input.instructions === comparisonAfter;
        return {
          caseId: item.id,
          body: `${ok || i === 2 ? expected : Number(expected) + 2} [artifact:${i}]`,
        };
      }),
    };
  };
  const review = async (input: WorkReviewInput) => {
    calls++;
    await input.authorize();
    return {
      cases: input.cases.map((item) => {
        const { artifact, expected } = artifactRetries(item.evidence);
        const res = must(item.evidence.at(-1));
        return {
          caseId: item.id,
          fulfillment: res.body.startsWith(`${expected} `)
            ? ("supported" as const)
            : ("problem" as const),
          verification: "supported" as const,
          rework: "unknown" as const,
          explanation: "The actual response is compared to the exact source value.",
          evidenceIds: [artifact.id, res.id],
        };
      }),
      findings: [],
      proposals: [],
    };
  };
  const deps = {
    modelIn: async () => ({
      modelId: "owned",
      judgeKey: "owned-judge",
      reference: null,
      fallback: conn,
    }),
    connect: async () => conn,
    replay,
    review,
  };
  return {
    ...o,
    svc,
    setPolicy,
    skills,
    libId,
    revId,
    content,
    edit,
    ex,
    proposalId,
    origContent,
    origRevId,
    saveReview,
    deps,
    calls: () => calls,
    async laterUse(appliedRevId: string) {
      recovery = true;
      const next = comparisonExample(
        o.projectID,
        { ...edit, target: { ...edit.target, revisionId: appliedRevId, version: 2 } },
        opts.private ? o.userID : null,
      );
      next.cases = next.cases.map((s) => ({
        ...s,
        targets: s.targets.map((t) => ({ ...t, text: comparisonAfter })),
      }));
      next.result.proposals = [];
      await saveReview(next);
    },
  };
}

test.each([false, true])(
  "deduplicated later method evidence qualifies the immutable one-case proposal, renewed grant %s",
  async (renewGrant) => {
    await withDb(async ({ db, makeWorker }) => {
      const v = await setup(db, { private: true, deduplicated: true, renewGrant });
      const worker = makeWorker(v.deps);
      expect(await worker.sweep()).toBe(true);
      expect(v.calls()).toBe(3);
      const [trial] = await db.client<
        {
          proposal_id: string;
          input: { problemIds: string[]; controlId: string; cases: { id: string }[] };
        }[]
      >`
        SELECT id AS proposal_id,trial->'adopt'->'payload'->'input' AS input FROM kabiro.learning_proposal WHERE trial IS NOT NULL`;
      expect(trial?.proposal_id).toBe(v.proposalId);
      expect(trial?.input.problemIds).toEqual(v.ex.cases.slice(0, 2).map((c) => c.id));
      expect(trial?.input.controlId).toBe(v.ex.cases[2]?.id);
      expect(
        (
          await db.client`SELECT review_id,content FROM kabiro.learning_proposal WHERE id=${v.proposalId}`
        )[0],
      ).toEqual({ review_id: v.origRevId, content: v.origContent });
      expect(v.origContent.caseIds).toHaveLength(1);
      expect(await db.client`SELECT id FROM kabiro.learning_proposal`).toHaveLength(1);
      expect(
        await db.client`SELECT id FROM kabiro.learning_proposal WHERE application IS NOT NULL`,
      ).toHaveLength(1);
      const [linked] = await db.client<
        { result: unknown }[]
      >`SELECT result FROM kabiro.learning_review WHERE id=(SELECT batch_id FROM kabiro.learning_case WHERE id=${v.ex.cases[0]?.id ?? ""})`;
      expect(linked?.result).toMatchObject({
        proposals: [],
        findings: [{ relatedProposalId: v.proposalId }, { relatedProposalId: v.proposalId }],
      });
      expect(await worker.sweep()).toBe(false);
      expect(v.calls()).toBe(3);
    });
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
    await withDb(async ({ db, makeWorker }) => {
      const v = await setup(db, {
        private: true,
        deduplicated: true,
        renewGrant: true,
        controlVerified: fence !== "no-supported-control",
        uncalibrated: fence === "uncalibrated",
        laterEvidence(next) {
          if (fence === "historical-unlinked")
            for (const f of next.result.findings) delete f.relatedProposalId;
          if (fence === "one-problem") {
            must(next.result.cases[1]).fulfillment = "supported";
            delete must(next.result.findings[0]).relatedProposalId;
          }
          if (fence === "different-edit" || fence === "wrong-passage") {
            const history = must(next.cases[0]?.evidence.at(-1));
            const entries = JSON.parse(history.body);
            if (fence === "different-edit")
              entries[0].edit.after = "A different proposed replacement.";
            else entries[0].edit.before = "An unseen wrong passage.";
            history.body = JSON.stringify(entries);
          }
          if (fence === "truncated-history") must(next.cases[0]?.evidence.at(-1)).truncated = true;
          if (fence === "cross-scope") must(next.cases[0]).ownerId = null;
        },
      });
      if (fence === "old-links-before-grant") await v.setPolicy(2);
      if (fence === "dismissed" || fence === "commissioned")
        await v.svc.decide(v.userID, {
          commandId: uid(),
          proposalId: v.proposalId,
          decision: fence === "dismissed" ? "dismiss" : "create-ticket",
          releasePrivate: fence === "commissioned",
          editDigest: learningEditDigest(v.edit),
        });
      if (fence === "applied" || fence === "reverted") {
        const rev = fence === "reverted";
        const app = {
          id: uid(),
          proposalId: v.proposalId,
          target: v.edit.target,
          editDigest: learningEditDigest(v.edit),
          activation: [],
          appliedRevisionId: v.revId,
          appliedVersion: 1,
          appliedBy: v.userID,
          comparisonId: null,
          createdAt: new Date().toISOString(),
          state: fence,
          revertedRevisionId: rev ? v.revId : null,
          revertedVersion: rev ? 2 : null,
          revertedBy: rev ? v.userID : null,
          revertedComparisonId: null,
          revertedAt: rev ? new Date().toISOString() : null,
        };
        await db.client`UPDATE kabiro.learning_proposal SET state='applied',decision_id=${uid()},decided_by=${v.userID},decided_at=now(),application=${JSON.stringify(app)}::jsonb WHERE id=${v.proposalId}`;
      }
      expect(await makeWorker(v.deps).sweep()).toBe(false);
      expect(v.calls()).toBe(0);
      expect(
        await db.client`SELECT id FROM kabiro.learning_proposal WHERE trial IS NOT NULL`,
      ).toHaveLength(0);
    });
  },
  60_000,
);

test("saved scoped permission adopts a demonstrated text fix, records real subsequent use and performs compared protected recovery", async () => {
  await withDb(async ({ db, makeWorker }) => {
    const v = await setup(db);
    const first = makeWorker(v.deps);
    expect(await first.sweep()).toBe(true);
    expect(v.calls()).toBe(3);
    const [app] = await db.client<
      { id: string; revisionId: string }[]
    >`SELECT application->>'id' AS id,application->>'appliedRevisionId' AS "revisionId" FROM kabiro.learning_proposal WHERE id=${v.proposalId} AND application IS NOT NULL`;
    const appliedRev = must(app).revisionId;
    expect(
      must(
        (
          await db.client<
            { content: { instructions: string } }[]
          >`SELECT content FROM kabiro.library_revision WHERE kind='skill' AND id=${appliedRev}`
        )[0],
      ).content.instructions,
    ).toBe(comparisonAfter);
    expect(await first.sweep()).toBe(false);
    expect(v.calls()).toBe(3);
    const before = await v.svc.get(v.userID, v.projectID);
    expect(before.applications[0]).toMatchObject({
      automatic: true,
      subsequent: { sampled: 0, reviewed: 0, problems: 0 },
    });
    expect(before.comparisons[0]?.result?.decision).toBe("applied");
    expect(before.comparisons[0]?.responses).toHaveLength(2);
    await v.laterUse(appliedRev);
    const obs = await v.svc.get(v.userID, v.projectID);
    expect(obs.applications[0]?.subsequent).toMatchObject({ sampled: 3, reviewed: 3, problems: 2 });
    expect(obs.applications[0]?.subsequent.cases).toHaveLength(3);
    expect(
      obs.applications[0]?.subsequent.cases.every((u) =>
        u.source.targets.some((t) => t.target.revisionId === appliedRev),
      ),
    ).toBe(true);
    const second = makeWorker(v.deps);
    expect(await second.sweep()).toBe(true);
    expect(v.calls()).toBe(6);
    const rev = await v.svc.get(v.userID, v.projectID);
    expect(rev.applications[0]).toMatchObject({ state: "reverted", automaticRecovery: true });
    expect(rev.comparisons.find((i) => i.phase === "recover")?.result?.decision).toBe("reverted");
    expect(
      must(
        (
          await db.client<
            { content: { instructions: string } }[]
          >`SELECT content FROM kabiro.library_revision WHERE kind='skill' AND library_id=${v.libId} ORDER BY revision DESC LIMIT 1`
        )[0],
      ).content.instructions,
    ).toBe(comparisonBefore);
    expect(await db.client`SELECT id FROM kabiro.agent_turn`).toHaveLength(0);
  });
}, 60_000);

test.each([
  "pause",
  "newer-revision",
  "newer-choice",
  "authority-loss",
  "lease-loss",
  "unknown",
  "policy-version",
  "cancel",
] as const)(
  "automatic comparison fences %s without a write or paid replay",
  async (fence) => {
    await withDb(async ({ db, makeWorker }) => {
      const v = await setup(db);
      let calls = 0;
      let worker: Worker | undefined;
      worker = makeWorker({
        ...v.deps,
        replay: async (input) => {
          calls++;
          if (fence === "newer-choice")
            await v.skills.chooseLibrary(
              {
                libraryId: v.libId,
                scope: "project",
                projectId: v.projectID,
                role: "planning",
                state: "enable",
                revisionId: v.revId,
                expectedVersion: 1,
              },
              v.userID,
              v.projectID,
            );
          if (fence === "lease-loss")
            await db.client`UPDATE kabiro.learning_proposal SET trial=jsonb_set(trial,'{adopt,leaseExpiresAt}',to_jsonb(now()-interval '1 second'),true) WHERE id=${v.proposalId}`;
          if (fence === "policy-version") await v.setPolicy(1, true, true);
          if (fence === "cancel") worker?.close();
          if (fence === "pause") await v.setPolicy(1, false, true);
          if (fence === "authority-loss")
            await db.client`UPDATE kabiro.project_membership SET manage_project=false WHERE project_id=${v.projectID} AND user_id=${v.userID}`;
          if (fence === "newer-revision")
            await v.skills.library.save(
              {
                libraryId: v.libId,
                revisionId: uid(),
                scope: "project",
                projectId: v.projectID,
                expectedRevision: 1,
                content: { ...v.content, instructions: "Newer human guidance must win." },
              },
              v.userID,
            );
          if (fence === "unknown") throw new Error("Lost provider response");
          return v.deps.replay(input);
        },
      });
      expect(await worker.sweep()).toBe(true);
      expect(calls).toBe(1);
      expect(await worker.sweep()).toBe(false);
      expect(calls).toBe(1);
      expect(
        await db.client`SELECT id FROM kabiro.learning_proposal WHERE application IS NOT NULL`,
      ).toHaveLength(0);
      const [trial] = await db.client<
        { state: string; policyVersion: number }[]
      >`SELECT trial->'adopt'->>'state' AS state,(trial->'adopt'->'payload'->>'policyVersion')::int AS "policyVersion" FROM kabiro.learning_proposal WHERE trial IS NOT NULL`;
      expect(trial).toEqual({
        state: fence === "unknown" || fence === "cancel" ? "uncertain" : "failed",
        policyVersion: 1,
      });
      if (fence === "policy-version")
        expect(
          (
            await db.client`SELECT (learning_policy->'project'->>'version')::int AS version,(learning_policy->'project'->>'enabled')::boolean AS enabled,(learning_policy->'project'->>'automaticSkills')::boolean AS automatic FROM kabiro.project WHERE id=${v.projectID}`
          )[0],
        ).toEqual({ version: 2, enabled: true, automatic: true });
      if (fence === "cancel") {
        const [stepRow] = await db.client<
          { steps: Array<{ state: string; result: unknown }> }[]
        >`SELECT trial->'adopt'->'payload'->'steps' AS steps FROM kabiro.learning_proposal WHERE trial IS NOT NULL`;
        expect(stepRow?.steps).toHaveLength(1);
        expect(stepRow?.steps[0]).toMatchObject({ state: "uncertain", result: null });
      }
    });
  },
  60_000,
);

test("concurrent workers cannot duplicate a comparison, and a healthy baseline never earns adoption", async () => {
  await withDb(async ({ db, makeWorker }) => {
    const v = await setup(db);
    let replayCalls = 0;
    const deps = {
      ...v.deps,
      replay: async (input: ReplayInput) => {
        replayCalls++;
        return v.deps.replay({ ...input, instructions: comparisonAfter });
      },
    };
    const workers = [makeWorker(deps), makeWorker(deps)];
    expect((await Promise.all(workers.map((w) => w.sweep()))).filter(Boolean)).toHaveLength(1);
    expect(replayCalls).toBe(2);
    const view = await v.svc.get(v.userID, v.projectID);
    expect(view.comparisons[0]?.result).toMatchObject({ passed: false, decision: "kept" });
    expect(view.proposals[0]?.state).toBe("proposed");
    expect(view.applications).toHaveLength(0);
    await Promise.all(workers.map((w) => w.sweep()));
    expect(replayCalls).toBe(2);
  });
}, 60_000);

test("private-to-shared edits, Build guidance and incomplete tasks stay manual without inference", async () => {
  await withDb(async ({ db, makeWorker }) => {
    for (const opts of [
      { private: true, sharedTarget: true },
      { roles: ["planning", "build"] as ("planning" | "build")[] },
      { incomplete: true },
    ]) {
      const v = await setup(db, opts);
      expect(await makeWorker(v.deps).sweep()).toBe(false);
      expect(v.calls()).toBe(0);
    }
    expect(
      await db.client`SELECT id FROM kabiro.learning_proposal WHERE application IS NOT NULL`,
    ).toHaveLength(0);
  });
}, 60_000);

test("a rejected application insert rolls back the exact Skill revision and choices while retaining completed comparison evidence", async () => {
  await withDb(async ({ db, makeWorker }) => {
    const v = await setup(db);
    const targets = createLearningTargets(db);
    const cur = () =>
      db.client.begin((sql) => targets.current(sql, v.edit.target, v.userID, v.projectID));
    const before = await cur();
    await db.client`CREATE FUNCTION kabiro.reject_owned_learning_application() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Owned application persistence failed'; END $$`;
    await db.client`CREATE TRIGGER reject_owned_learning_application BEFORE UPDATE ON kabiro.learning_proposal FOR EACH ROW WHEN (NEW.application IS NOT NULL) EXECUTE FUNCTION kabiro.reject_owned_learning_application()`;
    const worker = makeWorker(v.deps);
    expect(await worker.sweep()).toBe(true);
    expect(v.calls()).toBe(3);
    expect(await cur()).toEqual(before);
    expect(
      await db.client`SELECT id FROM kabiro.learning_proposal WHERE application IS NOT NULL`,
    ).toHaveLength(0);
    expect(
      (
        await db.client`SELECT state,decision_id AS decision,content FROM kabiro.learning_proposal WHERE id=${v.proposalId}`
      )[0],
    ).toEqual({ state: "proposed", decision: null, content: v.origContent });
    const [trial] = await db.client<{ id: string; state: string; result: unknown }[]>`
      SELECT trial->'adopt'->>'id' AS id,trial->'adopt'->>'state' AS state,
        coalesce(NULLIF(trial->'adopt'->'payload'->'result','null'::jsonb),NULLIF(trial->'adopt'->'result','null'::jsonb)) AS result
      FROM kabiro.learning_proposal WHERE id=${v.proposalId} AND trial IS NOT NULL`;
    expect(trial).toMatchObject({ state: "uncertain", result: null });
    const trialId = must(trial).id;
    const readSteps = async () =>
      (
        await db.client<
          { steps: Array<Record<string, unknown>> }[]
        >`SELECT trial->'adopt'->'payload'->'steps' AS steps FROM kabiro.learning_proposal WHERE id=${v.proposalId} AND trial->'adopt'->>'id'=${trialId}`
      )[0]?.steps ?? [];
    const ev = await readSteps();
    expect(ev).toHaveLength(3);
    expect(ev.every((s) => s["state"] === "completed" && s["result"] !== null)).toBe(true);
    await db.client`DROP TRIGGER reject_owned_learning_application ON kabiro.learning_proposal`;
    await db.client`DROP FUNCTION kabiro.reject_owned_learning_application()`;
    expect(await worker.sweep()).toBe(false);
    expect(v.calls()).toBe(3);
    expect(await cur()).toEqual(before);
    expect(await readSteps()).toEqual(ev);
  });
}, 60_000);
