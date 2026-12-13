import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  type LearningCase,
  type LearningEdit,
  type LearningResult,
  LearningResultRejected,
  learningCase,
  sampleLearningCase,
} from "#domain/learning";
import { createLearningService } from "../../apps/kabiro/src/agents/learning/service";
import { collectLearningCases } from "../../apps/kabiro/src/agents/learning/sources";
import {
  learningEnabledIn,
  pendingReviewRequests,
  retainLearningArtifactsIn,
} from "../../apps/kabiro/src/agents/learning/support";
import { learningEditDigest } from "../../apps/kabiro/src/agents/learning/targets";
import { createLearningWorker } from "../../apps/kabiro/src/agents/learning/worker";
import { createSkillController } from "../../apps/kabiro/src/agents/skills/controller";
import { editKnowledgeIn } from "../../apps/kabiro/src/planning/knowledge/edit";
import { fixture } from "../fixtures/change-agent-turns";
import { withOwnedResource } from "../fixtures/integration-helpers";
import { eventually, kabiroProcess } from "../fixtures/kabiro-process";
import { retainedEditProposal, sampleWorkCases } from "../fixtures/learning";
import { verificationReceipt } from "../fixtures/technical-planning";
import { fixtureValue } from "../fixtures/value";

type Db = ReturnType<Awaited<ReturnType<typeof kabiroProcess>>["connect"]>;
type Owned = Awaited<ReturnType<typeof fixture>>;
type Service = ReturnType<typeof createLearningService>;
type Worker = ReturnType<typeof createLearningWorker>;
type ReviewInput = Parameters<
  NonNullable<NonNullable<Parameters<typeof createLearningWorker>[1]>["review"]>
>[0];
type View = Awaited<ReturnType<Service["get"]>>;

const must = <T>(v: T | undefined, label = "fixture") => fixtureValue(v, label);

const setMember = (
  db: Db,
  o: Pick<Owned, "projectID" | "userID">,
  opts: { role?: "developer" | "product-contributor"; manage?: boolean },
) =>
  opts.role !== undefined && opts.manage !== undefined
    ? db.client`UPDATE kabiro.project_membership SET role=${opts.role},manage_project=${opts.manage} WHERE project_id=${o.projectID} AND user_id=${o.userID}`
    : opts.role !== undefined
      ? db.client`UPDATE kabiro.project_membership SET role=${opts.role} WHERE project_id=${o.projectID} AND user_id=${o.userID}`
      : db.client`UPDATE kabiro.project_membership SET manage_project=${opts.manage ?? false} WHERE project_id=${o.projectID} AND user_id=${o.userID}`;

const caseVerdicts = (
  cases: LearningCase[],
  kind: "supported" | "unknown",
  explanation = kind === "supported"
    ? "The answer agrees with the exact source."
    : "Observed work.",
  evidenceIds?: string[],
) =>
  cases.map((c) => ({
    caseId: c.id,
    fulfillment: kind,
    rework: kind === "supported" ? ("necessary" as const) : ("unknown" as const),
    verification: "unknown" as const,
    explanation,
    evidenceIds: evidenceIds ?? (kind === "supported" ? c.evidence.map((e) => e.id) : []),
  }));

const makeSource = (
  id: string,
  projectId: string,
  over: Partial<LearningCase> = {},
): LearningCase => ({
  ...must(sampleWorkCases(projectId)[0]),
  id,
  projectId,
  ownerId: null,
  settledAt: new Date(Date.now() - 60_000).toISOString(),
  ...over,
});

const makeProp = (
  title: string,
  target: "instructions" | "knowledge" | "skill",
  caseIds: string[],
  evidenceIds: string[],
  change: string,
  expectedEffect: string,
  validation: string,
) => ({ title, target, caseIds, evidenceIds, change, expectedEffect, validation });

const reviewNow = (projectId: string, cases: number, developerOnly = false) => ({
  commandId: crypto.randomUUID(),
  projectId,
  scope: "project" as const,
  developerOnly,
  cases,
});

const sweep = async (worker: Worker, n: number) => {
  for (let i = 0; i < n; i++) await worker.sweep();
};

const sumDays = (
  view: View,
  key: "observed" | "selected" | "reviewed" | "avoidable" | "reworkKnown" = "observed",
) => view.days.reduce((s, d) => s + d[key], 0);

const addUsage = (db: Db, o: Owned, id: string, purpose: string, engine: string, offset = false) =>
  offset
    ? db.client`INSERT INTO kabiro.usage_operation(id,project_id,user_id,purpose,engine,provider,model,created_at,settled_at,outcome)
        VALUES(${id},${o.projectID},${o.userID},${purpose},${engine},'owned','owned',now()-interval '11 minutes',now()-interval '10 minutes','completed')`
    : db.client`INSERT INTO kabiro.usage_operation(id,project_id,user_id,purpose,engine,provider,model,settled_at,outcome)
        VALUES(${id},${o.projectID},${o.userID},${purpose},${engine},'owned','owned',now(),'completed')`;

const addCase = (
  db: Db,
  src: LearningCase,
  rev: string,
  activity = "research",
  batchId: string | null = null,
) =>
  db.client`INSERT INTO kabiro.learning_case(id,project_id,owner_id,reviewer_id,developer_only,activity,outcome,settled_at,snapshot,selected,batch_id)
    VALUES(${src.id},${src.projectId},${src.ownerId},${rev},false,${activity},'completed',${src.settledAt},${JSON.stringify(src)}::jsonb,true,${batchId})`;

async function addReview(
  db: Db,
  projectId: string,
  reviewerId: string,
  _judgeKey: string,
  opts: {
    ownerId?: string | null;
    kind?: string;
    state?: string;
    input?: unknown[];
    result?: unknown;
    digest?: string;
  } = {},
) {
  const id = crypto.randomUUID();
  await db.client`INSERT INTO kabiro.learning_review(id,project_id,owner_id,developer_only,reviewer_id,rubric,model_id,state,input,result,owner_token,owner_expires_at,completed_at)
    VALUES(${id},${projectId},${opts.ownerId ?? null},false,${reviewerId},'work-review/v1','owned',${opts.state ?? "completed"},
      ${JSON.stringify(opts.input ?? [])}::jsonb,${opts.result === undefined ? null : JSON.stringify(opts.result)}::jsonb,${crypto.randomUUID()},now(),now())`;
  return id;
}

async function addSkill(
  db: Db,
  o: Owned,
  id: string,
  _key: string,
  scope: "personal" | "project",
  content: Record<string, unknown>,
) {
  const libId = crypto.randomUUID();
  const rev = {
    id,
    revision: 1,
    content,
    contentDigest: "a".repeat(64),
    published: true,
    createdBy: o.userID,
    createdAt: new Date().toISOString(),
  };
  await db.client`INSERT INTO kabiro.library_item(id,kind,scope,owner_id,project_id,latest_revision,revisions)
    VALUES(${libId},'skill',${scope},${scope === "personal" ? o.userID : null},${scope === "project" ? o.projectID : null},1,${JSON.stringify([rev])}::jsonb)`;
}

async function withRawLearningDb<T>(
  run: (ctx: {
    db: Db;
    makeWorker: (
      review: (input: ReviewInput) => Promise<LearningResult>,
      signingKey?: string,
    ) => Worker;
    setModelEnv: () => void;
  }) => Promise<T>,
  modelEnv = false,
) {
  return withOwnedResource(kabiroProcess, async (host) => {
    const db = host.connect();
    const prev = {
      url: process.env["KABIRO_MODEL_BASE_URL"],
      key: process.env["KABIRO_MODEL_API_KEY"],
    };
    const workers: Worker[] = [];
    const setModelEnv = () => {
      process.env["KABIRO_MODEL_BASE_URL"] = "https://owned.invalid/v1";
      process.env["KABIRO_MODEL_API_KEY"] = "owned-not-a-real-key";
    };
    if (modelEnv) setModelEnv();
    try {
      return await run({
        db,
        setModelEnv,
        makeWorker: (review, signingKey = "owned-signing-key") => {
          const w = createLearningWorker(db, { signingKey, review });
          workers.push(w);
          return w;
        },
      });
    } finally {
      for (const w of workers) w.close();
      if (prev.url === undefined) delete process.env["KABIRO_MODEL_BASE_URL"];
      else process.env["KABIRO_MODEL_BASE_URL"] = prev.url;
      if (prev.key === undefined) delete process.env["KABIRO_MODEL_API_KEY"];
      else process.env["KABIRO_MODEL_API_KEY"] = prev.key;
      await db.client.end({ timeout: 2 });
    }
  });
}

async function withDb<T>(
  run: (ctx: {
    db: Db;
    o: Owned;
    svc: Service;
    makeWorker: (
      review: (input: ReviewInput) => Promise<LearningResult>,
      signingKey?: string,
    ) => Worker;
    setModelEnv: () => void;
    fresh: (id: string, ownerId?: string | null, ageMs?: number) => Promise<LearningCase>;
    get: (personal?: boolean, actor?: string) => Promise<View>;
    setPol: (
      scope: "project" | "personal",
      expectedVersion: number,
      enabled: boolean,
    ) => Promise<unknown>;
  }) => Promise<T>,
  opts: { manager?: boolean; modelEnv?: boolean } = {},
) {
  return withRawLearningDb(async ({ db, makeWorker, setModelEnv }) => {
    const o = await fixture(undefined, undefined, db);
    if (opts.manager) await setMember(db, o, { manage: true });
    const svc = createLearningService(db);
    return run({
      db,
      o,
      svc,
      setModelEnv,
      makeWorker,
      fresh: async (id, ownerId = null, ageMs = 60_000) => {
        const src = makeSource(id, o.projectID, {
          ownerId,
          settledAt: new Date(Date.now() - ageMs).toISOString(),
        });
        await addCase(db, src, o.userID);
        return src;
      },
      get: (personal?: boolean, actor = o.userID) => svc.get(actor, o.projectID, personal),
      setPol: (scope, expectedVersion, enabled) =>
        svc.set(o.userID, {
          commandId: crypto.randomUUID(),
          projectId: o.projectID,
          scope,
          expectedVersion,
          enabled,
        }),
    });
  }, opts.modelEnv ?? false);
}

async function reviewNowFixture<T>(
  run: (ctx: {
    db: Db;
    o: Owned;
    svc: Service;
    calls: string[];
    batches: number[];
    worker: Worker;
    fresh: (id: string, ownerId?: string | null) => Promise<LearningCase>;
    get: (personal?: boolean, actor?: string) => Promise<View>;
    setPol: (
      scope: "project" | "personal",
      expectedVersion: number,
      enabled: boolean,
    ) => Promise<unknown>;
  }) => Promise<T>,
  workResult?: (cases: LearningCase[]) => LearningResult,
) {
  return withDb(
    async ({ db, o, svc, makeWorker, fresh, get, setPol }) => {
      const calls: string[] = [];
      const batches: number[] = [];
      const worker = makeWorker(async (input) => {
        await input.authorize();
        await input.usage.begin();
        await input.usage.settle("completed");
        calls.push("work");
        batches.push(input.cases.length);
        return workResult
          ? workResult(input.cases)
          : { cases: caseVerdicts(input.cases, "supported"), findings: [], proposals: [] };
      });
      return run({ db, o, svc, calls, batches, worker, fresh, get, setPol });
    },
    { manager: true, modelEnv: true },
  );
}

describe("learning", () => {
  test("Input learning uses published outcomes and saved instructions, never raw webhook or private admission context", async () => {
    await withDb(
      async ({ db, o }) => {
        const [hook, policy] = [crypto.randomUUID(), crypto.randomUUID()];
        const explanation = `Missing Project context. ${"Published observation. ".repeat(320)}`;
        let incident = crypto.randomUUID();
        while (!sampleLearningCase(`monitoring:${incident}`, "completed"))
          incident = crypto.randomUUID();
        await db.client.begin(async (sql) => {
          await sql`INSERT INTO kabiro.monitoring_hook(id,project_id,name,version,enabled,secret_digest,policy_id,delegated_by,instructions)
            VALUES(${hook},${o.projectID},'Owned Input privacy',1,false,${"a".repeat(64)},${policy},${o.userID},'Inspect the connected source and prepare requirements.')`;
          await sql`INSERT INTO kabiro.monitoring_incident(id,hook_id,project_id,policy_id,hook_version,fingerprint,title,state,reason,settled_at,meta)
            VALUES(${incident},${hook},${o.projectID},${policy},1,${"b".repeat(64)},'Owned request without Project context','insufficient-context','Missing Project context.',now(),
            ${JSON.stringify({
              payloadDigest: "c".repeat(64),
              context: "RAW-WEBHOOK-CREDENTIAL-DO-NOT-SHARE",
              diagnosis: {
                outcome: "insufficient-context",
                explanation,
                title: "Owned request",
                requirements: null,
                code: [],
              },
              skillAssignment: {
                revisionIds: [],
                requiredRevisionIds: [],
                codeAccess: false,
                projectContext: { private: "PRIVATE-ADMISSION-CONTEXT-DO-NOT-SHARE" },
              },
            })}::jsonb)`;
          await sql`INSERT INTO kabiro.usage_operation(id,project_id,user_id,purpose,engine,provider,model,settled_at,outcome)
            VALUES(${`monitoring:${incident}`},${o.projectID},${o.userID},'research','mastra','owned','owned',now(),'completed')`;
        });
        await collectLearningCases(db);
        const [saved] = await db.client<
          { snapshot: LearningCase; selected: boolean }[]
        >`SELECT snapshot,selected FROM kabiro.learning_case WHERE id=${`monitoring:${incident}`}`;
        expect(saved?.selected).toBe(true);
        expect(saved?.snapshot.ownerId).toBeNull();
        const packet = JSON.stringify(saved?.snapshot);
        expect(packet).toContain("Inspect the connected source");
        expect(packet).toContain("Missing Project context");
        expect(packet).not.toContain("RAW-WEBHOOK-CREDENTIAL");
        expect(packet).not.toContain("PRIVATE-ADMISSION-CONTEXT");
        const outcome = saved?.snapshot.evidence.find((e) => e.id === `input:${incident}:outcome`);
        expect(outcome?.body).toContain(explanation);
        expect(outcome?.truncated).toBe(false);
      },
      { manager: true },
    );
  }, 60_000);

  test("setup evidence requires current management, independently of Developer status", async () => {
    await withDb(async ({ db, o, svc, get }) => {
      await setMember(db, o, { role: "product-contributor", manage: true });
      const proposal = crypto.randomUUID();
      const src = makeSource("owned:setup-review", o.projectID, {
        ownerId: o.userID,
        activity: "setup",
        settledAt: new Date().toISOString(),
      });
      const content = makeProp(
        "Owned setup improvement",
        "instructions",
        [src.id],
        ["healthy:answer"],
        "Use the inspected configuration.",
        "Avoid a repeated setup check.",
        "Compare against the exact inspected source.",
      );
      const review = await addReview(db, o.projectID, o.userID, "owned-setup", {
        ownerId: o.userID,
        input: [src],
        result: {
          cases: caseVerdicts([src], "unknown", "Owned setup evidence."),
          findings: [],
          proposals: [content],
        },
      });
      await addCase(db, src, o.userID, "setup", review);
      await db.client`INSERT INTO kabiro.learning_proposal(id,review_id,ordinal,content) VALUES(${proposal},${review},0,${JSON.stringify(content)}::jsonb)`;
      expect((await get(true)).reviews).toHaveLength(1);
      await setMember(db, o, { manage: false });
      const revoked = await get(true);
      expect(revoked.reviews).toHaveLength(0);
      expect(revoked.proposals).toHaveLength(0);
      expect(sumDays(revoked)).toBe(0);
      await expect(
        svc.decide(o.userID, {
          commandId: crypto.randomUUID(),
          proposalId: proposal,
          decision: "dismiss",
        }),
      ).rejects.toThrow("Project Manager");
    });
  }, 60_000);

  test("Build learning binds exact Verification and keeps loaded personal guidance private", async () => {
    await withDb(async ({ db, o, get }) => {
      const skill = crypto.randomUUID();
      const content = {
        key: "private-guidance",
        name: "Private guidance",
        description: "Owned privacy fixture",
        roles: ["build"],
        instructions: "Private synthetic implementation preference",
        references: [],
      };
      await addSkill(db, o, skill, "owned-private-guidance", "personal", content);
      const turns: string[] = [];
      for (const scope of ["shared-risk", "personal", "clean"] as const) {
        const personal = scope === "personal";
        let id = crypto.randomUUID();
        while (sampleLearningCase(`turn:${id}`, "completed") !== personal) id = crypto.randomUUID();
        turns.push(id);
        const command = crypto.randomUUID();
        const input = {
          kind: "change-start",
          commandId: command,
          projectId: o.projectID,
          ticketId: o.ticketID,
          changeId: o.changeID,
          conversationId: null,
          createdBy: o.userID,
        };
        const auth = {
          mode: "build",
          requirementRevisionId: o.revisionID,
          modelId: "owned",
          skillRevisionIds: personal ? [skill] : [],
        };
        await db.client`INSERT INTO kabiro.agent_turn(id,command_id,project_id,ticket_id,change_id,created_by,input,authority,state,owner_token,owner_expires_at,meta)
          VALUES(${id},${command},${o.projectID},${o.ticketID},${o.changeID},${o.userID},${JSON.stringify(input)}::jsonb,${JSON.stringify(auth)}::jsonb,'running',${crypto.randomUUID()},now()+interval '1 minute',${JSON.stringify({ inputDigest: "b".repeat(64) })}::jsonb)`;
        if (personal)
          await db.client`UPDATE kabiro.agent_turn SET meta=jsonb_set(meta,'{loadedSkillRevisionIds}',COALESCE(meta->'loadedSkillRevisionIds','[]'::jsonb) || to_jsonb(${skill}::text),true) WHERE id=${id}`;
        await db.client`UPDATE kabiro.agent_turn SET state='completed',owner_token=NULL,owner_expires_at=NULL,outcome_summary=${personal ? null : "Owned completed Build summary"},updated_at=now() WHERE id=${id}`;
        await addUsage(db, o, `turn:${id}`, "coding", "opencode");
      }
      const [publicTurn, privateTurn, cleanTurn] = [must(turns[0]), must(turns[1]), must(turns[2])];
      const verification = crypto.randomUUID();
      const addCommit = async (turnId: string, _seq: number, sha: string, _msg: string) => {
        await db.client`UPDATE kabiro.agent_turn SET meta = meta || jsonb_build_object('committedSha', ${sha}::text, 'parentSha', ${"a".repeat(40)}::text, 'committedAt', now()::text) WHERE id = ${turnId}`;
        await db.client`UPDATE kabiro.change SET head_sha = ${sha} WHERE id = ${o.changeID}`;
      };
      await addCommit(publicTurn, 1, "b".repeat(40), "Owned source-evidence check");
      const receipt = verificationReceipt("b".repeat(40));
      must(receipt.jobs[0]).attempt = 2;
      must(receipt.jobs[0]?.steps[0]).status = "skipped";
      must(receipt.changes).tests = true;
      await db.client`INSERT INTO kabiro.verification(id,change_id,commit_sha,pull_request_number,action_run_id,state,summary,created_by,completed_at,meta)
        VALUES(${verification},${o.changeID},${"b".repeat(40)},1,1,'succeeded','Owned exact-commit workflow passed',${o.userID},now(),${JSON.stringify({ diagnosis: { receipt } })}::jsonb)`;
      await addCommit(cleanTurn, 2, "c".repeat(40), "Owned clean check");
      await db.client`INSERT INTO kabiro.verification(id,change_id,commit_sha,pull_request_number,action_run_id,state,created_by,completed_at,meta)
        VALUES(${crypto.randomUUID()},${o.changeID},${"c".repeat(40)},1,2,'succeeded',${o.userID},now(),${JSON.stringify({ diagnosis: { receipt: verificationReceipt("c".repeat(40), { runId: 2 }) } })}::jsonb)`;
      await collectLearningCases(db);
      const rows = await db.client<
        { id: string; owner: string | null; snapshot: LearningCase; selected: boolean }[]
      >`SELECT id,owner_id AS owner,snapshot,selected FROM kabiro.learning_case ORDER BY id`;
      const byId = (id: string) =>
        must(
          rows.find((r) => r.id === id),
          id,
        );

      const shared = byId(`turn:${publicTurn}`);
      expect(shared.owner).toBeNull();
      expect(shared.snapshot.developerOnly).toBe(true);
      expect(shared.selected).toBe(true);
      expect(shared.snapshot.reviewReasons).toEqual([
        "skipped-checks",
        "retried-checks",
        "test-changes",
      ]);
      expect(
        shared.snapshot.evidence.some(
          (e) => e.id === `verification:${verification}` && e.body.includes("b".repeat(40)),
        ),
      ).toBe(true);

      const personal = byId(`turn:${privateTurn}`);
      expect(personal.owner).toBe(o.userID);
      expect(personal.selected).toBe(true);
      expect(personal.snapshot.reviewReasons).toEqual(["missing-verification-evidence"]);
      expect(JSON.stringify(personal.snapshot)).toContain(content.instructions);

      const clean = byId(`turn:${cleanTurn}`);
      expect(clean.selected).toBe(false);
      expect(clean.snapshot.evidence).toEqual([]);
      expect(clean.snapshot.reviewReasons).toBeUndefined();

      await setMember(db, o, { role: "product-contributor", manage: true });
      const restricted = await get();
      expect(sumDays(restricted)).toBe(0);
      expect(JSON.stringify(restricted)).not.toContain(content.instructions);
    });
  }, 60_000);

  test("long source excerpts cannot starve approved scope, Verification or editable guidance in a bounded Learning case", async () => {
    await withDb(async ({ db, o, get }) => {
      const turn = "00000000-0000-4000-8000-000000000002";
      const [command, verification] = [crypto.randomUUID(), crypto.randomUUID()];
      const commit = "b".repeat(40);
      const input = {
        kind: "change-prompt",
        commandId: command,
        projectId: o.projectID,
        ticketId: o.ticketID,
        changeId: o.changeID,
        conversationId: null,
        createdBy: o.userID,
        text: `Correct only the approved behavior. ${"Context. ".repeat(1_500)}`.slice(0, 12_000),
      };
      const skills = Array.from({ length: 6 }, (_, i) => ({
        id: `00000000-0000-4000-8001-${String(i).padStart(12, "0")}`,
        content: {
          key: `owned-guidance-${i}`,
          name: `Owned guidance ${i}`,
          description: `Explain observed failures. ${"Description. ".repeat(30)}`,
          roles: ["build"],
          instructions: `Check the exact approved criterion before editing. ${"Guidance. ".repeat(500)}`,
          references: [{ path: "private.txt", content: "PRIVATE-BUNDLED-REFERENCE" }],
        },
      }));
      await db.client`INSERT INTO kabiro.agent_turn(id,command_id,project_id,ticket_id,change_id,created_by,input,authority,state,owner_token,owner_expires_at,outcome_summary,meta,created_at,updated_at)
        VALUES(${turn},${command},${o.projectID},${o.ticketID},${o.changeID},${o.userID},${JSON.stringify(input)}::jsonb,
          ${JSON.stringify({ mode: "build", requirementRevisionId: o.revisionID, modelId: "owned", skillRevisionIds: skills.map((s) => s.id) })}::jsonb,
          'running',${crypto.randomUUID()},now()+interval '1 minute',${"An implementation claim is not Verification. ".repeat(45).slice(0, 2_000)},${JSON.stringify({ inputDigest: "a".repeat(64) })}::jsonb,now()-interval '11 minutes',now()-interval '10 minutes')`;
      await db.client`UPDATE kabiro.agent_turn
        SET coding_session_id='ses_owned_budget',coding_prompt_id='msg_owned_budget',coding_runtime_attempt_id=${o.attemptID},
          meta=meta || jsonb_build_object('codingPromptText','Owned retained intent','codingBootstrap',false,'codingSessionTitle','Owned budget','codingIntentCreatedAt',COALESCE(meta->>'codingIntentCreatedAt',now()::text))
        WHERE id=${turn} AND change_id=${o.changeID}`;
      for (const [i, s] of skills.entries()) {
        await addSkill(
          db,
          o,
          s.id,
          `owned-guidance-${i}`,
          i === 5 ? "personal" : "project",
          s.content,
        );
        await db.client`UPDATE kabiro.agent_turn SET meta=jsonb_set(meta,'{loadedSkillRevisionIds}',COALESCE(meta->'loadedSkillRevisionIds','[]'::jsonb) || to_jsonb(${s.id}::text),true) WHERE id=${turn}`;
      }
      await db.client.begin((sql) =>
        retainLearningArtifactsIn(sql, { id: turn, command: input }, [
          { reference: "code:first:src/a.ts", body: "ログ".repeat(1_500), truncated: false },
          { reference: "code:second:src/b.ts", body: "ログ".repeat(1_500), truncated: false },
          { reference: "code:third:src/c.ts", body: "ログ".repeat(1_500), truncated: false },
        ]),
      );
      await db.client`UPDATE kabiro.agent_turn SET state='completed',owner_token=NULL,owner_expires_at=NULL WHERE id=${turn}`;
      await db.client`UPDATE kabiro.agent_turn SET meta = meta || jsonb_build_object('committedSha', ${commit}::text, 'parentSha', ${"a".repeat(40)}::text, 'committedAt', now()::text) WHERE id = ${turn}`;
      await db.client`UPDATE kabiro.change SET head_sha = ${commit} WHERE id = ${o.changeID}`;
      await db.client`INSERT INTO kabiro.verification(id,change_id,commit_sha,pull_request_number,action_run_id,state,summary,created_by,completed_at,meta)
        VALUES(${verification},${o.changeID},${commit},1,1,'failed','The exact candidate failed its approved check.',${o.userID},now(),
          ${JSON.stringify({ diagnosis: { kind: "check-failed", summary: "The approved check failed.", jobs: [{ id: 1, attempt: 1, name: "Approved check", output: "Expected the approved behavior. ".repeat(60) }] } })}::jsonb)`;
      await addUsage(db, o, `turn:${turn}`, "coding", "opencode", true);
      await collectLearningCases(db);
      const [saved] = await db.client<
        { snapshot: LearningCase; selected: boolean }[]
      >`SELECT snapshot,selected FROM kabiro.learning_case WHERE id=${`turn:${turn}`}`;
      expect(saved?.selected).toBe(true);
      const snap = learningCase.parse(saved?.snapshot);
      expect(snap.ownerId).toBe(o.userID);
      expect(snap.developerOnly).toBe(true);
      expect(snap.reviewReasons).toEqual(["verification-not-successful"]);
      expect(snap.evidence.find((e) => e.id === `requirements:${o.revisionID}`)?.body).toContain(
        "A bounded local check passes",
      );
      const checks = snap.evidence.find((e) => e.id === `verification:${verification}`);
      expect(checks?.body).toContain(commit);
      expect(checks?.body).toContain("The exact candidate failed its approved check.");
      expect(snap.evidence.some((e) => e.id === `commit:${turn}`)).toBe(true);
      for (const s of skills)
        expect(snap.evidence.some((e) => e.id === `skill:${s.id}`)).toBe(true);
      expect(snap.targets).toHaveLength(8);
      expect(
        snap.targets.some(
          (t) =>
            t.target.kind === "skill" &&
            t.target.field === "instructions" &&
            t.text.startsWith("Check the exact approved criterion before editing."),
        ),
      ).toBe(true);
      for (const t of snap.targets)
        expect(snap.evidence.some((e) => e.id === t.evidenceId)).toBe(true);
      expect(snap.evidence.some((e) => e.id.endsWith(":source:0") && e.truncated)).toBe(true);
      const bytes =
        snap.evidence.reduce((s, e) => s + Buffer.byteLength(e.body), 0) +
        snap.targets.reduce((s, t) => s + Buffer.byteLength(t.text) + 256, 0);
      expect(bytes).toBeLessThanOrEqual(20_000);
      expect(snap.evidence.length).toBeLessThanOrEqual(24);
      expect(JSON.stringify(snap)).not.toContain("PRIVATE-BUNDLED-REFERENCE");
      expect(sumDays(await get())).toBe(0);
      await collectLearningCases(db);
      expect(
        (
          await db.client<
            { snapshot: LearningCase }[]
          >`SELECT snapshot FROM kabiro.learning_case WHERE id=${`turn:${turn}`}`
        )[0]?.snapshot,
      ).toEqual(snap);
    });
  }, 60_000);

  test("retrospective review is batched, private, immutable and never inferred by Settings reads", async () => {
    await withDb(
      async ({ db, o, svc, makeWorker, setModelEnv, fresh, get }) => {
        const other = crypto.randomUUID();
        await db.client`INSERT INTO auth."user"(id,name,email,email_verified) VALUES(${other},'Other manager',${`${other}@test.invalid`},true)`;
        await db.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,manage_project,updated_by) VALUES(${o.projectID},${other},'developer',true,${o.userID})`;
        const src = await fresh("owned:case", null, 25 * 60 * 60_000);
        expect((await get()).days).toHaveLength(28);
        expect((await get()).reviews).toHaveLength(0);
        expect(
          await db.client`SELECT id FROM kabiro.usage_operation WHERE purpose='learning'`,
        ).toHaveLength(0);
        setModelEnv();
        let calls = 0;
        const worker = makeWorker(async (input) => {
          calls++;
          expect(
            (await db.client`SELECT id FROM kabiro.learning_review WHERE state='running'`)[0],
          ).toBeDefined();
          await input.authorize();
          await input.usage.begin();
          await input.usage.settle("completed");
          return {
            cases: caseVerdicts(input.cases, "supported"),
            findings: [],
            proposals: [
              makeProp(
                "Keep the exact retry limit in Project knowledge",
                "knowledge",
                [src.id],
                ["healthy:source"],
                "Record the exact retry limit and its source commit.",
                "Avoid repeatedly searching for the same settled fact.",
                "Check against the exact source; a conflicting revision must not retain a stale limit.",
              ),
            ],
          };
        });
        await Promise.all([worker.sweep(), worker.sweep()]);
        expect(calls).toBe(1);
        await sweep(worker, 2);
        expect(calls).toBe(1);
        const view = await get();
        expect(view.proposals).toHaveLength(1);
        const proposal = must(view.proposals[0]);
        const cmd = {
          commandId: crypto.randomUUID(),
          proposalId: proposal.id,
          decision: "create-ticket" as const,
        };
        const created = (await svc.decide(o.userID, cmd)) as { ticketId: string };
        await expect(svc.decide(o.userID, cmd)).rejects.toThrow("already has a decision");
        expect(
          await db.client`SELECT approved_requirement_revision_id AS id FROM kabiro.ticket WHERE id=${created.ticketId} AND approved_requirement_revision_id IS NOT NULL`,
        ).toHaveLength(0);
        expect(
          await db.client`SELECT id FROM kabiro.change WHERE ticket_id=${created.ticketId}`,
        ).toHaveLength(0);
        expect(
          (
            await db.client`SELECT author_kind FROM kabiro.ticket_revision WHERE ticket_id=${created.ticketId} AND kind='document'`
          )[0]?.["author_kind"],
        ).toBe("ai");

        for (let i = 0; i < 13; i++)
          await addReview(db, o.projectID, o.userID, `owned:recent:${i}`, {
            kind: "work",
            state: "failed",
            digest: "c".repeat(64),
          });
        expect((await get()).reviews.some((r) => r.id === proposal.reviewId)).toBe(true);
        const pause = {
          commandId: crypto.randomUUID(),
          projectId: o.projectID,
          scope: "project",
          expectedVersion: 0,
          enabled: false,
        };
        await svc.set(o.userID, pause);
        expect((await get(true)).enabled).toBe(false);
        await expect(svc.set(o.userID, { ...pause, enabled: true })).rejects.toThrow(
          "Learning settings changed",
        );
        await addCase(db, { ...src, id: "owned:private", ownerId: o.userID }, o.userID);
        expect(sumDays(await get(true, other))).toBe(0);
        expect(JSON.stringify(await get(undefined, other))).not.toContain("owned:private");
      },
      { manager: true },
    );
  }, 60_000);

  test("source collection retains real personal scope and never treats an unsupported activity as observed success", async () => {
    await withDb(async ({ db, o, get, setPol }) => {
      const [conv, command] = [crypto.randomUUID(), crypto.randomUUID()];
      let turn = crypto.randomUUID();
      while (!sampleLearningCase(`turn:${turn}`, "completed")) turn = crypto.randomUUID();
      await db.client`INSERT INTO kabiro.ticket_conversation(id,project_id,ticket_id,mode,created_by) VALUES(${conv},${o.projectID},NULL,'plan',${o.userID})`;
      const input = {
        kind: "project-message",
        commandId: command,
        projectId: o.projectID,
        createdBy: o.userID,
        conversationId: conv,
        ticketId: null,
        text: "Private customer research",
      };
      await db.client`INSERT INTO kabiro.agent_turn(id,command_id,project_id,conversation_id,created_by,input,authority,state,outcome_summary,meta)
        VALUES(${turn},${command},${o.projectID},${conv},${o.userID},${JSON.stringify(input)}::jsonb,${JSON.stringify({ mode: "plan", conversationVersion: 1, modelId: "owned" })}::jsonb,'completed','Private observation',${JSON.stringify({ inputDigest: "a".repeat(64) })}::jsonb)`;
      const artifacts = [
        { reference: "knowledge:empty:v1", body: " \n ", truncated: false },
        {
          reference: "knowledge:owned:v1",
          body: "Actual source read. MAX_RETRIES = 3.",
          truncated: false,
        },
        { reference: "knowledge:bounded:v1", body: "x".repeat(2_100), truncated: false },
        { reference: "r".repeat(410), body: "Retained excerpt.", truncated: true },
        {
          reference: "knowledge:ignored:v1",
          body: "Outside the artifact count.",
          truncated: false,
        },
      ];
      await expect(
        db.client.begin(async (sql) => {
          await retainLearningArtifactsIn(sql, { id: turn, command: input }, artifacts);
          throw new Error("Owned retention rollback");
        }),
      ).rejects.toThrow("Owned retention rollback");
      const getArt = async () =>
        (
          await db.client<
            { artifacts: unknown[] }[]
          >`SELECT COALESCE(meta->'learningArtifacts', '[]'::jsonb) AS artifacts FROM kabiro.agent_turn WHERE id=${turn}`
        )[0]?.artifacts;
      expect(await getArt()).toEqual([]);
      await db.client.begin((sql) =>
        retainLearningArtifactsIn(sql, { id: turn, command: input }, artifacts),
      );
      expect(await getArt()).toEqual(
        artifacts.slice(1, 4).map((a, ordinal) => ({
          ordinal,
          reference: a.reference.slice(0, 400),
          body: a.body.slice(0, 2_000),
          truncated: a.truncated || a.body.length > 2_000,
        })),
      );
      await setPol("personal", 0, false);
      await db.client.begin(async (sql) => {
        expect(await learningEnabledIn(sql, o.projectID, o.userID)).toBe(false);
        expect(await learningEnabledIn(sql, o.projectID, null)).toBe(true);
        expect(await learningEnabledIn(sql, o.projectID, crypto.randomUUID())).toBe(true);
      });
      await expect(
        db.client.begin(async (sql) => {
          await sql`UPDATE kabiro.project SET learning_policy=jsonb_set(coalesce(learning_policy,'{}'::jsonb),ARRAY['project']::text[],
            jsonb_build_object('enabled',false,'automaticSkills',false,'version',1,'updatedBy',${o.userID}::text,'updatedAt',to_jsonb(now()))) WHERE id=${o.projectID}`;
          expect(await learningEnabledIn(sql, o.projectID, null)).toBe(false);
          expect(await learningEnabledIn(sql, o.projectID, crypto.randomUUID())).toBe(false);
          throw new Error("Owned policy rollback");
        }),
      ).rejects.toThrow("Owned policy rollback");
      await db.client.begin(async (sql) =>
        expect(await learningEnabledIn(sql, o.projectID, null)).toBe(true),
      );
      await db.client.begin((sql) =>
        retainLearningArtifactsIn(sql, { id: turn, command: input }, [
          { reference: "knowledge:paused:v1", body: "Must not be retained.", truncated: false },
        ]),
      );
      expect(await getArt()).toHaveLength(3);
      await setPol("personal", 1, true);
      await db.client`INSERT INTO kabiro.usage_operation(id,project_id,user_id,purpose,engine,provider,model,settled_at,outcome)
        VALUES(${`turn:${turn}`},${o.projectID},${o.userID},'research','mastra','owned','owned',now(),'completed'),
          ('unsupported:owned',${o.projectID},${o.userID},'research','mastra','owned','owned',now(),'completed')`;
      await collectLearningCases(db);
      await collectLearningCases(db);
      const rows =
        await db.client`SELECT id,owner_id,snapshot FROM kabiro.learning_case ORDER BY id`;
      expect(rows).toHaveLength(2);
      expect(rows.find((r) => r["id"] === `turn:${turn}`)?.["owner_id"]).toBe(o.userID);
      const saved = learningCase.parse(rows.find((r) => r["id"] === `turn:${turn}`)?.["snapshot"]);
      expect(saved.activity).toBe("project-message");
      expect(saved.evidence.find((e) => e.id.endsWith(":source:0"))).toMatchObject({
        body: "knowledge:owned:v1\nActual source read. MAX_RETRIES = 3.",
        truncated: false,
      });
      expect(saved.evidence.find((e) => e.id.endsWith(":source:1"))?.truncated).toBe(true);
      expect(JSON.stringify(rows.find((r) => r["id"] === "unsupported:owned"))).not.toContain(
        '"kind":"outcome"',
      );
      const view = await get();
      expect(sumDays(view)).toBe(0);
      expect(JSON.stringify(view)).not.toContain("Private observation");
    });
  }, 60_000);

  test("a full page of deferred source records does not starve later settled work", async () => {
    await withDb(async ({ db, o }) => {
      await db.client`INSERT INTO kabiro.usage_operation(id,project_id,user_id,purpose,engine,provider,model,created_at,settled_at,outcome)
        SELECT 'turn:00000000-0000-4000-8000-'||lpad(n::text,12,'0'),${o.projectID}::uuid,${o.userID}::uuid,'research','mastra','owned','owned',now()-interval '2 days',now()-interval '1 day','completed'
        FROM generate_series(1,100) AS n`;
      await addUsage(db, o, "owned:later-settlement", "research", "mastra");
      const cursor = await collectLearningCases(db);
      expect(cursor).not.toBeNull();
      expect(await db.client`SELECT id FROM kabiro.learning_case`).toHaveLength(0);
      await collectLearningCases(db, cursor);
      expect(
        await db.client`SELECT id FROM kabiro.learning_case WHERE id='owned:later-settlement'`,
      ).toHaveLength(1);
    });
  }, 60_000);

  test("a Wiki generation is one reviewed case with the generation outcome, even after its calls were scanned", async () => {
    await withDb(async ({ db, o }) => {
      const commit = "a".repeat(40);
      const addCalls = (gen: string, failedCall: number) =>
        db.client`INSERT INTO kabiro.usage_operation(id,project_id,user_id,purpose,engine,provider,model,created_at,settled_at,outcome)
          SELECT 'wiki:'||${gen}::text||':'||gen_random_ucrypto.randomUUID()::text||':'||gen_random_ucrypto.randomUUID()::text,${o.projectID}::uuid,${o.userID}::uuid,'wiki','mastra','owned','owned',
            now()-interval '1 minute',now()-interval '30 seconds',CASE WHEN n=${failedCall} THEN 'failed' ELSE 'completed' END FROM generate_series(1,12) AS n`;
      const wikiCases = (gen: string) =>
        db.client<
          { id: string; outcome: string; snapshot: LearningCase }[]
        >`SELECT id,outcome,snapshot FROM kabiro.learning_case WHERE id=${`wiki:${gen}`}`;
      const wikiRecord = (
        id: string,
        state: "running" | "succeeded" | "failed",
        failure: string | null = null,
        pageCount: number | null = null,
        conflictCount: number | null = null,
      ) => {
        const now = new Date().toISOString();
        return {
          id,
          projectId: o.projectID,
          state,
          sourceCommitSha: commit,
          pageCount,
          conflictCount,
          failure,
          createdBy: o.userID,
          modelId: null,
          attemptId: null,
          modelConnectionId: null,
          modelConnectionVersion: null,
          progress: null,
          createdAt: now,
          updatedAt: now,
          completedAt: state === "running" ? null : now,
        };
      };
      const appendWikiGen = (rec: ReturnType<typeof wikiRecord>) =>
        db.client`UPDATE kabiro.project SET knowledge_state = jsonb_set(knowledge_state, '{generations}', COALESCE(knowledge_state->'generations', '[]'::jsonb) || ${JSON.stringify([rec])}::jsonb) WHERE id=${o.projectID}`;
      const okId = crypto.randomUUID();
      await appendWikiGen(wikiRecord(okId, "running"));
      await addCalls(okId, 4);
      let cursor = await collectLearningCases(db);
      expect(await wikiCases(okId)).toHaveLength(0);
      await db.client`UPDATE kabiro.project SET knowledge_state = jsonb_set(knowledge_state, '{generations}',
        (SELECT jsonb_agg(CASE WHEN gen->>'id' = ${okId} THEN gen || jsonb_build_object('state', 'succeeded', 'pageCount', 5, 'conflictCount', 0, 'completedAt', now()::text, 'updatedAt', now()::text) ELSE gen END)
         FROM jsonb_array_elements(COALESCE(knowledge_state->'generations', '[]'::jsonb)) AS gen)) WHERE id=${o.projectID}`;
      cursor = await collectLearningCases(db, cursor);
      cursor = await collectLearningCases(db, cursor);
      const [first, ...others] = await wikiCases(okId);
      expect(others).toHaveLength(0);
      expect(first?.id).toBe(`wiki:${okId}`);
      expect(first?.outcome).toBe("completed");
      const ev = must(first).snapshot.evidence;
      expect(ev.length === 0 || ev[0]?.body.includes('"state":"succeeded"')).toBe(true);
      expect(JSON.stringify(first?.snapshot)).not.toContain("completedAt");

      const failId = crypto.randomUUID();
      await appendWikiGen(
        wikiRecord(failId, "failed", "The result did not match the required format."),
      );
      await addCalls(failId, 0);
      await collectLearningCases(db, cursor);
      const [lost, ...rest] = await wikiCases(failId);
      expect(rest).toHaveLength(0);
      expect(lost?.outcome).toBe("failed");
      expect(JSON.stringify(lost?.snapshot)).toContain("required format");
      expect(
        (
          await db.client<
            { cases: number }[]
          >`SELECT count(*)::int AS cases FROM kabiro.learning_case WHERE activity='wiki'`
        )[0]?.cases,
      ).toBe(2);
    });
  }, 60_000);

  test("pending Review now requests preserve exact visibility, strict timestamps and the eight-request bound", async () => {
    await withDb(async ({ db, o }) => {
      const other = await fixture(undefined, undefined, db);
      await db.client.begin(async (sql) => {
        const req = async (
          projectId: string,
          ownerId: string | null,
          developerOnly: boolean,
          age: number,
        ) => {
          const id = crypto.randomUUID();
          const actorId = ownerId ?? o.userID;
          const [saved] = await sql<{ requestedAt: Date }[]>`
            UPDATE kabiro.project
            SET learning_review_requests = learning_review_requests || jsonb_build_array(
              jsonb_build_object(
                'id', ${id}::text,
                'actorId', ${actorId}::text,
                'ownerId', ${ownerId}::text,
                'developerOnly', ${developerOnly}::boolean,
                'cases', 2,
                'requestedAt', to_jsonb(now()-make_interval(secs=>${age}))
              )
            )
            WHERE id = ${projectId}
            RETURNING ((learning_review_requests->-1)->>'requestedAt')::timestamptz AS "requestedAt"`;
          return {
            id,
            actorId,
            projectId,
            ownerId,
            developerOnly,
            cases: 2,
            requestedAt: new Date(must(saved).requestedAt),
          };
        };
        const shared = await req(o.projectID, null, false, 60);
        const dev = await req(o.projectID, null, true, 59);
        const personal = await req(o.projectID, o.userID, false, 58);
        const otherPersonal = await req(o.projectID, other.userID, false, 57);
        const otherProject = await req(other.projectID, null, false, 56);
        await req(o.projectID, null, false, 3_600);
        await req(o.projectID, null, false, 3_601);
        expect(await pendingReviewRequests(sql)).toEqual([
          shared,
          dev,
          personal,
          otherPersonal,
          otherProject,
        ]);
        expect(await pendingReviewRequests(sql, { projectId: o.projectID, ownerId: null })).toEqual(
          [shared, dev],
        );
        expect(
          await pendingReviewRequests(sql, { projectId: o.projectID, ownerId: o.userID }),
        ).toEqual([personal]);
        const addRev = (scope: typeof shared, eq = false) =>
          sql`INSERT INTO kabiro.learning_review(id,project_id,owner_id,developer_only,reviewer_id,rubric,model_id,state,input,owner_token,owner_expires_at,created_at)
            VALUES(${crypto.randomUUID()},${scope.projectId},${scope.ownerId},${scope.developerOnly},${o.userID},'work-review/v1','owned','uncertain','[]'::jsonb,${crypto.randomUUID()},now(),
              CASE WHEN ${eq} THEN (
                SELECT (elem->>'requestedAt')::timestamptz
                FROM kabiro.project p, jsonb_array_elements(p.learning_review_requests) AS elem
                WHERE p.id=${scope.projectId} AND elem->>'id'=${scope.id}
              ) ELSE now()-interval '1 second' END)`;
        await addRev(shared, true);
        await addRev(dev);
        await addRev(otherPersonal);
        await addRev(otherProject);
        expect(await pendingReviewRequests(sql)).toEqual([shared, personal]);
        await addRev(shared);
        expect(await pendingReviewRequests(sql)).toEqual([personal]);
        const fresh = [];
        for (let i = 0; i < 10; i++) fresh.push(await req(o.projectID, null, false, 0.9 - i / 100));
        expect(await pendingReviewRequests(sql, { projectId: o.projectID, ownerId: null })).toEqual(
          fresh.slice(0, 8),
        );
      });
    });
  }, 60_000);

  test.each(["allowlisted", "unknown"] as const)(
    "a %s semantic rejection persists a safe reason without proposals or paid retry",
    async (kind) => {
      const generic =
        "The model's review did not match the evidence it was given, so it was discarded. It will not be repeated automatically.";
      const reason =
        kind === "allowlisted"
          ? `${generic} Diagnostic: Work review cited unobserved evidence.`
          : generic;
      await reviewNowFixture(
        async ({ db, o, svc, calls, worker, fresh, get }) => {
          await fresh("rejection:owned-original");
          await svc.reviewNow(o.userID, reviewNow(o.projectID, 1));
          await sweep(worker, 2);
          const view = await get();
          const failed = must(view.reviews.find((r) => r.kind === "work"));
          expect(failed).toMatchObject({ state: "failed", result: null, reason });
          expect(failed.reason).not.toContain("PRIVATE");
          expect(
            (
              await db.client`SELECT state,reason,result FROM kabiro.learning_review WHERE id=${failed.id}`
            )[0],
          ).toEqual({ state: "failed", reason, result: null });
          expect(
            (
              await db.client`SELECT outcome FROM kabiro.usage_operation WHERE id=${`learning:${failed.id}`}`
            )[0]?.["outcome"],
          ).toBe("completed");
          expect(view).toMatchObject({
            waiting: 0,
            proposals: [],
            applications: [],
          });
          expect(await db.client`SELECT id FROM kabiro.learning_proposal`).toHaveLength(0);
          await sweep(worker, 3);
          expect(calls).toEqual(["work"]);
          expect(await db.client`SELECT id FROM kabiro.learning_review`).toHaveLength(1);
        },
        (cases) => {
          if (kind === "unknown")
            throw new LearningResultRejected("PRIVATE-MODEL-PROSE", {
              cause: new Error("PRIVATE-CAUSE"),
            });
          return {
            cases: caseVerdicts(cases, "unknown", "PRIVATE-REJECTED-PROSE", [
              "PRIVATE-UNOBSERVED-REFERENCE",
            ]),
            findings: [],
            proposals: [],
          };
        },
      );
    },
    60_000,
  );

  test("a new Review now command cannot re-review retained completed cases", async () => {
    await reviewNowFixture(async ({ db, o, svc, worker, calls, fresh }) => {
      await fresh("reviewed:original");
      await svc.reviewNow(o.userID, reviewNow(o.projectID, 1));
      await sweep(worker, 4);
      const original = await db.client`SELECT id,input,result FROM kabiro.learning_review`;
      expect(original).toHaveLength(1);
      await expect(svc.reviewNow(o.userID, reviewNow(o.projectID, 1))).rejects.toThrow(
        "No selected case is waiting for a review.",
      );
      expect(calls).toEqual(["work"]);
      expect(await db.client`SELECT id,input,result FROM kabiro.learning_review`).toEqual(original);
    });
  }, 60_000);

  test("Review now starts the batch for fresh cases once, idempotently, within the confirmed size", async () => {
    await reviewNowFixture(async ({ db, o, svc, calls, batches, worker, fresh, get }) => {
      for (const id of ["now:1", "now:2", "now:3"]) await fresh(id);
      await sweep(worker, 3);
      expect(calls).toEqual([]);
      const before = await get();
      expect(before).toMatchObject({ waiting: 3, reviewRequestedAt: null });

      const cmd = reviewNow(o.projectID, 2);
      expect(await svc.reviewNow(o.userID, cmd)).toEqual({ cases: 2 });
      await expect(svc.reviewNow(o.userID, reviewNow(o.projectID, 3))).rejects.toThrow(
        "already requested",
      );
      expect(
        (
          await db.client<
            { requests: unknown[] }[]
          >`SELECT learning_review_requests AS requests FROM kabiro.project WHERE id=${o.projectID}`
        )[0]?.requests,
      ).toHaveLength(1);
      expect((await get()).reviewRequestedAt).not.toBeNull();

      await sweep(worker, 4);
      expect(calls).toEqual(["work"]);
      expect(batches).toEqual([2]);
      const after = await get();
      expect(after).toMatchObject({ reviewRequestedAt: null, waiting: 1 });
      await sweep(worker, 3);
      expect(calls).toEqual(["work"]);
      expect(
        await db.client`SELECT id FROM kabiro.learning_case WHERE batch_id IS NOT NULL`,
      ).toHaveLength(2);
    });
  }, 90_000);

  test("Review now keeps authority, pause and eligibility rules of the automatic batch", async () => {
    await reviewNowFixture(async ({ db, o, svc, calls, worker, fresh, setPol }) => {
      await expect(svc.reviewNow(o.userID, reviewNow(o.projectID, 1))).rejects.toThrow(
        "No selected case",
      );
      await fresh("rules:1");
      await setMember(db, o, { manage: false });
      await expect(svc.reviewNow(o.userID, reviewNow(o.projectID, 1))).rejects.toThrow(
        "Project Manager",
      );
      await setMember(db, o, { manage: true });
      await expect(svc.reviewNow(o.userID, reviewNow(o.projectID, 1, true))).rejects.toThrow();

      await setPol("project", 0, false);
      await expect(svc.reviewNow(o.userID, reviewNow(o.projectID, 1))).rejects.toThrow("paused");
      await setPol("project", 1, true);
      await svc.reviewNow(o.userID, reviewNow(o.projectID, 1));
      await setPol("project", 2, false);
      await sweep(worker, 3);
      expect(calls).toEqual([]);
      expect(await db.client`SELECT id FROM kabiro.learning_review`).toHaveLength(0);
    });
  }, 90_000);

  test("Review now of private work needs only its owner and never reviews shared cases", async () => {
    await reviewNowFixture(async ({ db, o, svc, calls, batches, worker, fresh }) => {
      await fresh("private:1", o.userID);
      await fresh("shared:1");
      await expect(
        svc.reviewNow(o.userID, { ...reviewNow(o.projectID, 1), scope: "personal" }),
      ).resolves.toEqual({ cases: 1 });
      await sweep(worker, 4);
      expect(calls).toEqual(["work"]);
      expect(batches).toEqual([1]);
      expect([
        ...(await db.client`SELECT owner_id AS "ownerId",reviewer_id AS "reviewerId" FROM kabiro.learning_review`),
      ]).toEqual([{ ownerId: o.userID, reviewerId: o.userID }]);
      expect(
        await db.client`SELECT id FROM kabiro.learning_case WHERE id='shared:1' AND batch_id IS NULL`,
      ).toHaveLength(1);
    });
  }, 90_000);

  test("proposal persistence failure rolls back review settlement without releasing retained cases for another call", async () => {
    await reviewNowFixture(
      async ({ db, o, svc, calls, worker, fresh }) => {
        await fresh("rollback:work-review");
        await svc.reviewNow(o.userID, reviewNow(o.projectID, 1));
        await db.client`CREATE FUNCTION kabiro.reject_owned_learning_proposal() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Owned proposal persistence failed'; END $$`;
        await db.client`CREATE TRIGGER reject_owned_learning_proposal BEFORE INSERT ON kabiro.learning_proposal FOR EACH ROW EXECUTE FUNCTION kabiro.reject_owned_learning_proposal()`;
        await worker.sweep();
        const [review] = await db.client<
          { id: string; state: string; result: unknown }[]
        >`SELECT id,state,result FROM kabiro.learning_review`;
        expect(review).toMatchObject({ state: "uncertain", result: null });
        const [src] = await db.client<
          { batch: string; snapshot: LearningCase }[]
        >`SELECT batch_id AS batch,snapshot FROM kabiro.learning_case WHERE id='rollback:work-review'`;
        expect(src?.batch).toBe(review?.id);
        expect(src?.snapshot.id).toBe("rollback:work-review");
        expect(await db.client`SELECT id FROM kabiro.learning_proposal`).toHaveLength(0);
        await db.client`DROP TRIGGER reject_owned_learning_proposal ON kabiro.learning_proposal`;
        await db.client`DROP FUNCTION kabiro.reject_owned_learning_proposal()`;
        const retained = await db.client`SELECT * FROM kabiro.learning_review`;
        await sweep(worker, 3);
        expect(calls).toEqual(["work"]);
        expect(await db.client`SELECT * FROM kabiro.learning_review`).toEqual(retained);
      },
      (cases) => ({
        cases: caseVerdicts(cases, "supported", "The answer agrees with the retained source."),
        findings: [],
        proposals: [
          makeProp(
            "Retain the exact source limit",
            "knowledge",
            cases.map((c) => c.id),
            ["healthy:source"],
            "Record the exact retry limit.",
            "Avoid repeating the lookup.",
            "Compare the saved limit to the cited source.",
          ),
        ],
      }),
    );
  }, 60_000);

  test("pausing private learning fences new retained evidence without changing shared Project authority", async () => {
    await withDb(async ({ db, o, setPol }) => {
      await setPol("personal", 0, false);
      await addUsage(db, o, "owned:paused-private", "research", "mastra");
      await collectLearningCases(db);
      expect(await db.client`SELECT id FROM kabiro.learning_case`).toHaveLength(0);
      await setPol("personal", 1, true);
      await collectLearningCases(db);
      expect(await db.client`SELECT id FROM kabiro.learning_case`).toHaveLength(1);
      await db.client`DELETE FROM kabiro.project_membership WHERE project_id=${o.projectID} AND user_id=${o.userID}`;
      await addUsage(db, o, "owned:revoked-private", "research", "mastra");
      await collectLearningCases(db);
      expect(await db.client`SELECT id FROM kabiro.learning_case`).toHaveLength(1);
    });
  }, 60_000);

  test("an uncertain paid review is never replayed, and private proposals require release of the displayed content", async () => {
    await withDb(
      async ({ db, o, svc, makeWorker, fresh, get }) => {
        const src = await fresh("owned:uncertain", o.userID, 25 * 60 * 60_000);
        let calls = 0;
        const worker = makeWorker(async (input) => {
          calls++;
          await input.usage.begin();
          throw new Error("Response lost after paid acceptance");
        }, "owned");
        await sweep(worker, 4);
        expect(calls).toBe(1);
        const [uncertain] = await db.client<
          { id: string; state: string }[]
        >`SELECT id,state FROM kabiro.learning_review`;
        expect(uncertain?.state).toBe("uncertain");
        expect(await db.client`SELECT id FROM kabiro.learning_proposal`).toHaveLength(0);
        expect(
          (
            await db.client`SELECT outcome FROM kabiro.usage_operation WHERE id=${`learning:${must(uncertain).id}`}`
          )[0]?.["outcome"],
        ).toBe("unknown");

        const proposal = crypto.randomUUID();
        const content = makeProp(
          "Private improvement to share",
          "skill",
          [src.id],
          ["healthy:answer"],
          "Use the exact source before answering.",
          "Avoid a repeated lookup.",
          "Compare an answer against the cited source.",
        );
        const review = await addReview(db, o.projectID, o.userID, "owned-private", {
          ownerId: o.userID,
          input: [src],
          result: {
            cases: caseVerdicts([src], "unknown", "Original task needs checking.", [
              "healthy:answer",
            ]),
            findings: [],
            proposals: [content],
          },
        });
        await db.client`INSERT INTO kabiro.learning_proposal(id,review_id,ordinal,content) VALUES(${proposal},${review},0,${JSON.stringify(content)}::jsonb)`;
        expect((await get()).proposals).toHaveLength(0);
        expect((await get(true)).proposals).toHaveLength(1);
        const cmd = {
          commandId: crypto.randomUUID(),
          proposalId: proposal,
          decision: "create-ticket",
        };
        await expect(svc.decide(o.userID, cmd)).rejects.toThrow("Explicitly share");
        const released = (await svc.decide(o.userID, { ...cmd, releasePrivate: true })) as {
          ticketId: string;
        };
        await expect(svc.decide(o.userID, { ...cmd, releasePrivate: true })).rejects.toThrow(
          "already has a decision",
        );
        const [ticket] =
          await db.client`SELECT description FROM kabiro.ticket WHERE id=${released.ticketId}`;
        expect(ticket?.["description"]).toContain(content.change);
        expect(ticket?.["description"]).not.toContain(src.id);
        expect(
          await db.client`SELECT approved_requirement_revision_id AS id FROM kabiro.ticket WHERE id=${released.ticketId} AND approved_requirement_revision_id IS NOT NULL`,
        ).toHaveLength(0);
        const [authored] = await db.client`
          SELECT revision.ordinal AS "revisionOrdinal",revision.canonical_content AS canonical,revision.content_digest AS digest,revision.created_by AS "revisionAuthor",
            document.ordinal AS "documentOrdinal",document.meta->>'title' AS title,document.meta->>'description' AS description,document.canonical_content AS "documentCanonical",document.content_digest AS "documentDigest",
            document.meta->>'inputDigest' AS "inputDigest",document.created_by AS "documentAuthor",document.author_kind AS "authorKind",document.proposal_entry_id AS "proposalEntryID"
          FROM kabiro.ticket_revision revision JOIN kabiro.ticket_revision document ON document.requirement_revision_id=revision.id AND document.kind='document' WHERE revision.ticket_id=${released.ticketId} AND revision.kind='requirement'`;
        const canonical = JSON.stringify({
          acceptanceCriteria: [content.validation],
          nonGoals: [
            "Do not weaken security, confirmed requirements, independent review or protected Verification gates.",
            "Keep .forgejo/workflows/kabiro-verification.yml unchanged. Optimize project checks, tests or auxiliary CI instead.",
          ],
          summary: content.change,
        });
        const digest = createHash("sha256").update(canonical).digest("hex");
        expect(authored).toEqual({
          revisionOrdinal: 1,
          canonical,
          digest,
          revisionAuthor: o.userID,
          documentOrdinal: 1,
          title: content.title,
          description: ticket?.["description"],
          documentCanonical: canonical,
          documentDigest: digest,
          inputDigest: digest,
          documentAuthor: o.userID,
          authorKind: "ai",
          proposalEntryID: null,
        });
        expect(JSON.stringify(authored)).not.toContain(src.id);
        expect(
          await db.client`SELECT id FROM kabiro.ticket_conversation WHERE ticket_id=${released.ticketId} AND mode='plan'`,
        ).toHaveLength(1);
        expect(
          await db.client`SELECT id FROM kabiro.agent_turn WHERE ticket_id=${released.ticketId}`,
        ).toHaveLength(0);
        expect(
          await db.client`SELECT id FROM kabiro.change WHERE ticket_id=${released.ticketId}`,
        ).toHaveLength(0);
        expect(
          (
            await db.client`SELECT decision_id,decided_by,ticket_id,state FROM kabiro.learning_proposal WHERE id=${proposal}`
          )[0],
        ).toEqual({
          decision_id: cmd.commandId,
          decided_by: o.userID,
          ticket_id: released.ticketId,
          state: "ticket-created",
        });
      },
      { modelEnv: true },
    );
  }, 60_000);
});

describe("learning application", () => {
  const before = "Ask for a hostname before looking at repository sources.";
  const after = "Inspect repository sources before asking for a hostname.";
  const instructions = `${before}\nNever change approvals or execution permissions.`;

  const undo = (
    svc: Service,
    userId: string,
    app: { applicationId: string; revisionId: string },
    commandId = crypto.randomUUID(),
  ) =>
    svc.rollback(userId, {
      commandId,
      applicationId: app.applicationId,
      expectedRevisionId: app.revisionId,
    });

  const applyCmd = (
    proposalId: string,
    edit: LearningEdit,
    extra: Record<string, unknown> = {},
  ) => ({
    commandId: crypto.randomUUID(),
    proposalId,
    decision: "apply" as const,
    editDigest: learningEditDigest(edit),
    ...extra,
  });

  async function latestRev(
    skills: ReturnType<typeof createSkillController>,
    userId: string,
    projectId: string,
    libraryId: string,
  ) {
    const library = await skills.getLibrary(userId, projectId);
    const entry = must(library.entries.find((e) => e.id === libraryId));
    return { library, revision: entry.current };
  }

  async function skillExample(db: Db) {
    const o = await fixture(undefined, undefined, db);
    await setMember(db, o, { manage: true });
    const skills = createSkillController(db);
    const [libraryId, revisionId] = [crypto.randomUUID(), crypto.randomUUID()];
    const content = {
      key: "owned-research-method",
      name: "Owned research method",
      description: "Use for source-backed investigation.",
      roles: ["planning", "build"] as Array<"planning" | "build">,
      instructions,
      references: [],
    };
    await skills.library.save(
      {
        libraryId,
        revisionId,
        expectedRevision: 0,
        scope: "project",
        projectId: o.projectID,
        content,
      },
      o.userID,
    );
    for (const role of content.roles)
      await skills.chooseLibrary(
        {
          libraryId,
          scope: "project",
          projectId: o.projectID,
          role,
          state: "enable",
        },
        o.userID,
        o.projectID,
      );
    const edit: LearningEdit = {
      target: { kind: "skill", id: libraryId, revisionId, version: 1, field: "instructions" },
      before,
      after,
    };
    const proposal = await retainedEditProposal(db, {
      projectId: o.projectID,
      userId: o.userID,
      edit,
      text: instructions,
    });
    const svc = createLearningService(db);
    return {
      ...o,
      skills,
      libraryId,
      revisionId,
      content,
      edit,
      proposal,
      svc,
      apply: applyCmd(proposal.id, edit),
    };
  }

  test("personal guidance adoption changes only its Project activation and stays private", async () => {
    await withRawLearningDb(async ({ db }) => {
      const first = await fixture(undefined, undefined, db);
      const second = await fixture(undefined, undefined, db);
      await db.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by) VALUES(${second.projectID},${first.userID},'developer',${second.userID})`;
      const skills = createSkillController(db);
      const [libraryId, revisionId] = [crypto.randomUUID(), crypto.randomUUID()];
      await skills.library.save(
        {
          libraryId,
          revisionId,
          scope: "personal",
          expectedRevision: 0,
          content: {
            key: "owned-private-method",
            name: "Private method",
            description: "Use for source-backed work.",
            roles: ["planning"],
            instructions,
            references: [],
          },
        },
        first.userID,
      );
      for (const projectId of [first.projectID, second.projectID])
        await skills.chooseLibrary(
          {
            libraryId,
            scope: "personal",
            projectId,
            role: "planning",
            state: "enable",
          },
          first.userID,
          projectId,
        );
      const edit: LearningEdit = {
        target: { kind: "skill", id: libraryId, revisionId, version: 1, field: "instructions" },
        before,
        after,
      };
      const proposal = await retainedEditProposal(db, {
        projectId: first.projectID,
        userId: first.userID,
        edit,
        text: instructions,
        private: true,
      });
      const svc = createLearningService(db);
      expect(
        (await svc.get(first.userID, first.projectID, true)).proposals[0]?.requiresPrivateRelease,
      ).toBe(false);
      const applied = (await svc.decide(first.userID, applyCmd(proposal.id, edit))) as {
        revisionId: string;
      };
      expect((await latestRev(skills, first.userID, first.projectID, libraryId)).revision.id).toBe(
        applied.revisionId,
      );
      expect(
        (await skills.getLibrary(second.userID, second.projectID)).entries.some(
          (e) => e.id === libraryId,
        ),
      ).toBe(false);
    });
  }, 60_000);

  test("Monitoring refuses a result whose development permission was revoked during its read", async () => {
    await withRawLearningDb(async ({ db }) => {
      const v = await skillExample(db);
      await retainedEditProposal(db, {
        projectId: v.projectID,
        userId: v.userID,
        edit: v.edit,
        text: instructions,
        developerOnly: true,
        title: "Owned development-only finding",
      });
      let changed = false;
      const client = new Proxy(db.client, {
        get(target, prop, recv) {
          if (prop !== "unsafe") return Reflect.get(target, prop, recv);
          return (...args: Parameters<typeof target.unsafe>) => {
            const result = target.unsafe(...args);
            if (!args[0].includes('"kabiro"."learning_proposal"."application" is not null'))
              return result;
            const values = result.values.bind(result);
            result.values = () =>
              (async () => {
                const rows = await values();
                if (!changed) {
                  changed = true;
                  await db.client`UPDATE kabiro.project_membership SET role='product-contributor' WHERE project_id=${v.projectID} AND user_id=${v.userID}`;
                }
                return rows;
              })() as ReturnType<typeof result.values>;
            return result;
          };
        },
      });
      await expect(
        createLearningService({ ...db, client }).get(v.userID, v.projectID),
      ).rejects.toThrow("permissions changed");
      expect(JSON.stringify(await v.svc.get(v.userID, v.projectID))).not.toContain(
        "Owned development-only finding",
      );
    });
  }, 60_000);

  test("a private owner can release an exact edit request without publishing its case packet or granting implementation", async () => {
    await withRawLearningDb(async ({ db }) => {
      const v = await skillExample(db);
      const proposal = await retainedEditProposal(db, {
        projectId: v.projectID,
        userId: v.userID,
        edit: v.edit,
        text: instructions,
        private: true,
      });
      await setMember(db, v, { manage: false });
      const req = {
        commandId: crypto.randomUUID(),
        proposalId: proposal.id,
        decision: "create-ticket",
        releasePrivate: true,
      };
      await expect(v.svc.decide(v.userID, req)).rejects.toThrow("exact proposed edit");
      const cmd = { ...req, editDigest: learningEditDigest(v.edit) };
      const result = (await v.svc.decide(v.userID, cmd)) as { ticketId: string };
      await expect(v.svc.decide(v.userID, cmd)).rejects.toThrow("already has a decision");
      const [ticket] = await db.client<
        { description: string }[]
      >`SELECT description FROM kabiro.ticket WHERE id=${result.ticketId}`;
      expect(ticket?.description).toContain(before);
      expect(ticket?.description).toContain(after);
      expect(ticket?.description).toContain(v.revisionId);
      expect(ticket?.description).not.toContain("AI work-review proposal");
      expect(ticket?.description).not.toContain(proposal.source.id);
      expect(ticket?.description).not.toContain("Owned fixture observed");
      expect(
        await db.client`SELECT approved_requirement_revision_id AS id FROM kabiro.ticket WHERE id=${result.ticketId} AND approved_requirement_revision_id IS NOT NULL`,
      ).toHaveLength(0);
      expect(
        await db.client`SELECT id FROM kabiro.learning_proposal WHERE id=${proposal.id} AND application IS NOT NULL`,
      ).toHaveLength(0);
    });
  }, 60_000);

  test("private setup lessons do not flow into a later non-manager research review", async () => {
    await withRawLearningDb(async ({ db, makeWorker }) => {
      const v = await skillExample(db);
      await retainedEditProposal(db, {
        projectId: v.projectID,
        userId: v.userID,
        edit: v.edit,
        text: instructions,
        private: true,
        activity: "setup",
        title: "PRIVATE-SETUP-NOTE-CONTENT",
      });
      await setMember(db, v, { manage: false });
      const src = {
        ...must(sampleWorkCases(v.projectID)[0]),
        id: "owned:later-private-research",
        projectId: v.projectID,
        ownerId: v.userID,
        settledAt: new Date(Date.now() - 25 * 60 * 60_000).toISOString(),
      };
      await addCase(db, src, v.userID);
      const packets: string[] = [];
      const worker = makeWorker(async (input) => {
        packets.push(JSON.stringify(input.cases));
        return {
          cases: caseVerdicts(input.cases, "unknown", "Owned observation.", []),
          findings: [],
          proposals: [],
        };
      }, "owned");
      await worker.sweep();
      expect(packets).toHaveLength(1);
      expect(packets[0]).not.toContain("PRIVATE-SETUP-NOTE-CONTENT");
    }, true);
  }, 60_000);

  test("concurrent Learning policy saves retain one version and exact immutable command input", async () => {
    await withRawLearningDb(async ({ db }) => {
      const o = await fixture(undefined, undefined, db);
      await setMember(db, o, { manage: true });
      const svc = createLearningService(db);
      const cmds = [false, true].map((enabled) => ({
        commandId: crypto.randomUUID(),
        projectId: o.projectID,
        scope: "project",
        expectedVersion: 0,
        enabled,
      }));
      const results = await Promise.allSettled(cmds.map((c) => svc.set(o.userID, c)));
      const winner = must(cmds[results.findIndex((r) => r.status === "fulfilled")]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
      const [policy] = await db.client<{ enabled: boolean; version: number }[]>`
        SELECT (learning_policy->'project'->>'enabled')::boolean AS enabled,(learning_policy->'project'->>'version')::int AS version
        FROM kabiro.project WHERE id=${o.projectID}`;
      expect(policy).toEqual({
        enabled: winner.enabled,
        version: 1,
      });
      expect(
        await db.client`SELECT id FROM kabiro.usage_operation WHERE purpose='learning'`,
      ).toHaveLength(0);
    });
  }, 60_000);

  test("contended Drizzle decisions replay one exact command without duplicating the applied revision", async () => {
    await withRawLearningDb(async ({ db }) => {
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let locker: Promise<unknown> | undefined;
      let decisions: Promise<PromiseSettledResult<unknown>[]> | undefined;
      try {
        const v = await skillExample(db);
        locker = db.client.begin(async (sql) => {
          await sql`SELECT id FROM kabiro.learning_proposal WHERE id=${v.proposal.id} FOR UPDATE`;
          entered.resolve();
          await release.promise;
        });
        void locker.catch(entered.reject);
        await entered.promise;
        decisions = Promise.allSettled([
          v.svc.decide(v.userID, v.apply),
          v.svc.decide(v.userID, v.apply),
        ]);
        await eventually(
          async () =>
            (
              await db.client<
                { count: number }[]
              >`SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE ${'%for update of "proposal"%'}`
            )[0]?.count ?? 0,
          (n) => n === 2,
          "Both Learning decisions did not contend on the proposal row",
          3_000,
        );
        release.resolve();
        await locker;
        const results = await decisions;
        expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
        expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
        expect(
          await db.client`SELECT id FROM kabiro.learning_proposal WHERE id=${v.proposal.id} AND application IS NOT NULL`,
        ).toHaveLength(1);
        expect(
          (
            await db.client<
              { latest: number; count: number }[]
            >`SELECT latest_revision::int AS latest, jsonb_array_length(revisions)::int AS count FROM kabiro.library_item WHERE kind='skill' AND id=${v.libraryId}`
          )[0],
        ).toEqual({ latest: 2, count: 1 });
        expect(
          (
            await db.client<
              { content: unknown }[]
            >`SELECT content FROM kabiro.learning_proposal WHERE id=${v.proposal.id}`
          )[0]?.content,
        ).toEqual(v.proposal.content);
      } finally {
        release.resolve();
        await locker;
        await decisions;
      }
    });
  }, 60_000);

  test("a confirmed Skill edit atomically publishes, adopts for new work, and rolls back without rewriting admitted intent", async () => {
    await withRawLearningDb(async ({ db }) => {
      const v = await skillExample(db);
      const [turn, cmd] = [crypto.randomUUID(), crypto.randomUUID()];
      const auth = {
        mode: "build",
        requirementRevisionId: v.revisionID,
        modelId: "owned",
        skillRevisionIds: [v.revisionId],
      };
      await db.client`INSERT INTO kabiro.agent_turn(id,command_id,project_id,ticket_id,change_id,created_by,input,authority,state,meta)
        VALUES(${turn},${cmd},${v.projectID},${v.ticketID},${v.changeID},${v.userID},
          ${JSON.stringify({ kind: "change-start", commandId: cmd, projectId: v.projectID, ticketId: v.ticketID, changeId: v.changeID, createdBy: v.userID, conversationId: null })}::jsonb,
          ${JSON.stringify(auth)}::jsonb,'completed',${JSON.stringify({ inputDigest: "a".repeat(64) })}::jsonb)`;
      await db.client`UPDATE kabiro.project_membership SET role='product-contributor' WHERE project_id=${v.projectID} AND user_id=${v.userID}`;
      const applied = (await v.svc.decide(v.userID, v.apply)) as {
        applicationId: string;
        revisionId: string;
      };
      await expect(v.svc.decide(v.userID, v.apply)).rejects.toThrow("already has a decision");
      const { library, revision: cur } = await latestRev(
        v.skills,
        v.userID,
        v.projectID,
        v.libraryId,
      );
      expect(cur.id).toBe(applied.revisionId);
      expect(cur.content.instructions).toBe(instructions.replace(before, after));
      expect(cur.content.roles).toEqual(v.content.roles);
      expect(
        library.choices
          .filter((c) => c.libraryId === v.libraryId)
          .every((c) => c.state === "enable"),
      ).toBe(true);
      expect(
        (
          await db.client<
            { authority: unknown }[]
          >`SELECT authority FROM kabiro.agent_turn WHERE id=${turn}`
        )[0]?.authority,
      ).toEqual(auth);

      const undoId = crypto.randomUUID();
      const reverted = (await undo(v.svc, v.userID, applied, undoId)) as {
        revisionId: string;
        version: number;
      };
      await expect(undo(v.svc, v.userID, applied, undoId)).rejects.toThrow(
        "not the current applied improvement",
      );
      expect(reverted.version).toBe(3);
      const restored = await latestRev(v.skills, v.userID, v.projectID, v.libraryId);
      expect(restored.revision.content.instructions).toBe(instructions);
      expect(
        restored.library.choices
          .filter((c) => c.libraryId === v.libraryId)
          .every((c) => c.state === "enable"),
      ).toBe(true);
      expect(
        (
          await db.client`SELECT application->>'state' AS state FROM kabiro.learning_proposal WHERE application->>'id'=${applied.applicationId}`
        )[0]?.["state"],
      ).toBe("reverted");
      const repeatEdit = {
        ...v.edit,
        target: { ...v.edit.target, revisionId: reverted.revisionId, version: 3 },
      };
      const repeat = await retainedEditProposal(db, {
        projectId: v.projectID,
        userId: v.userID,
        edit: repeatEdit,
        text: instructions,
      });
      await expect(v.svc.decide(v.userID, applyCmd(repeat.id, repeatEdit))).rejects.toThrow(
        "already rolled back",
      );
    });
  }, 60_000);

  test("Skill application and rollback preserve newer human revisions and inherited authority", async () => {
    await withRawLearningDb(async ({ db }) => {
      const v = await skillExample(db);
      await expect(
        v.svc.decide(v.userID, { ...v.apply, editDigest: "b".repeat(64) }),
      ).rejects.toThrow("exact proposed edit");
      const applied = (await v.svc.decide(v.userID, v.apply)) as {
        applicationId: string;
        revisionId: string;
      };
      const human = crypto.randomUUID();
      await v.skills.library.save(
        {
          libraryId: v.libraryId,
          revisionId: human,
          expectedRevision: 2,
          scope: "project",
          projectId: v.projectID,
          content: { ...v.content, instructions: "A newer human method." },
        },
        v.userID,
      );
      await expect(undo(v.svc, v.userID, applied)).rejects.toThrow("newer or unavailable revision");
      await setMember(db, v, { manage: false });
      await expect(undo(v.svc, v.userID, applied)).rejects.toThrow("Project Manager");
      expect((await latestRev(v.skills, v.userID, v.projectID, v.libraryId)).revision.id).toBe(
        human,
      );
    });
  }, 60_000);

  test("private Knowledge edits require release of the exact edit, preserve human notes, and retain immutable history", async () => {
    await withRawLearningDb(async ({ db }) => {
      const o = await fixture(undefined, undefined, db);
      const [page, base] = [crypto.randomUUID(), crypto.randomUUID()];
      const body = `${before}\n\nHuman note: preserve this paragraph.`;
      const initialRevisions = JSON.stringify([
        {
          id: base,
          ordinal: 1,
          kind: "human",
          title: "  Owned guide  ",
          body,
          sourceCommitSha: "a".repeat(40),
          citations: [],
          generationId: null,
          createdBy: o.userID,
          createdAt: new Date().toISOString(),
        },
      ]);
      await db.client`INSERT INTO kabiro.knowledge_page(id,project_id,slug,title,current_revision_id,current_body,generated_body,source_commit_sha,revisions,created_by)
        VALUES(${page},${o.projectID},'owned-guide','  Owned guide  ',${base},${body},${before},${"a".repeat(40)},${initialRevisions}::jsonb,${o.userID})`;
      const edit: LearningEdit = {
        target: { kind: "knowledge", id: page, revisionId: base, version: 1, field: "body" },
        before,
        after,
      };
      const proposal = await retainedEditProposal(db, {
        projectId: o.projectID,
        userId: o.userID,
        edit,
        text: body,
        private: true,
      });
      const svc = createLearningService(db);
      const cmd = applyCmd(proposal.id, edit);
      await expect(svc.decide(o.userID, cmd)).rejects.toThrow("release this exact private edit");
      const applied = (await svc.decide(o.userID, { ...cmd, releasePrivate: true })) as {
        applicationId: string;
        revisionId: string;
      };
      expect(
        (
          await db.client`SELECT title,current_body,generated_body,version FROM kabiro.knowledge_page WHERE id=${page}`
        )[0],
      ).toMatchObject({
        title: "  Owned guide  ",
        current_body: body.replace(before, after),
        generated_body: before,
      });
      expect(
        (
          await db.client`SELECT jsonb_array_length(revisions)::int AS count FROM kabiro.knowledge_page WHERE id=${page}`
        )[0]?.["count"],
      ).toBe(2);
      const rollback = (await undo(svc, o.userID, applied)) as { revisionId: string };
      expect(rollback.revisionId).not.toBe(base);
      expect(
        (
          await db.client`SELECT current_body,generated_body,version FROM kabiro.knowledge_page WHERE id=${page}`
        )[0],
      ).toMatchObject({ current_body: body, version: "3" });

      const secondEdit = {
        ...edit,
        target: { ...edit.target, revisionId: rollback.revisionId, version: 3 },
        after: "Check sources before asking a human.",
      };
      const second = await retainedEditProposal(db, {
        projectId: o.projectID,
        userId: o.userID,
        edit: secondEdit,
        text: body,
        private: true,
      });
      const appliedAgain = (await svc.decide(
        o.userID,
        applyCmd(second.id, secondEdit, { releasePrivate: true }),
      )) as { applicationId: string; revisionId: string };
      await db.client.begin((sql) =>
        editKnowledgeIn(
          sql,
          page,
          { expectedVersion: 4, title: "Owned guide", body: "A newer human document." },
          o.userID,
        ),
      );
      await expect(undo(svc, o.userID, appliedAgain)).rejects.toThrow("changed");
    });
  }, 60_000);

  test("Input edits preserve the delegation, sources, key and enabled state even while work is queued", async () => {
    await withRawLearningDb(async ({ db }) => {
      const o = await fixture(undefined, undefined, db);
      await setMember(db, o, { role: "product-contributor", manage: true });
      const [hook, policy, incident] = [
        crypto.randomUUID(),
        crypto.randomUUID(),
        crypto.randomUUID(),
      ];
      await db.client`INSERT INTO kabiro.monitoring_hook(id,project_id,name,version,enabled,secret_digest,policy_id,delegated_by,instructions,source_assignments)
        VALUES(${hook},${o.projectID},'Owned task',1,true,${"a".repeat(64)},${policy},${o.userID},${instructions},'[]'::jsonb)`;
      await db.client`INSERT INTO kabiro.monitoring_incident(id,hook_id,project_id,policy_id,hook_version,fingerprint,title,state,meta)
        VALUES(${incident},${hook},${o.projectID},${policy},1,${"b".repeat(64)},'Owned event','queued',${JSON.stringify({ payloadDigest: "c".repeat(64), context: "Owned event" })}::jsonb)`;
      const edit: LearningEdit = {
        target: { kind: "input", id: hook, revisionId: policy, version: 1, field: "instructions" },
        before,
        after,
      };
      const proposal = await retainedEditProposal(db, {
        projectId: o.projectID,
        userId: o.userID,
        edit,
        text: instructions,
      });
      const svc = createLearningService(db);
      const cmd = applyCmd(proposal.id, edit);
      const applied = (await svc.decide(o.userID, cmd)) as {
        applicationId: string;
        revisionId: string;
      };
      expect(
        (
          await db.client`SELECT delegated_by,source_assignments,enabled,secret_digest,version,policy_id,instructions FROM kabiro.monitoring_hook WHERE id=${hook}`
        )[0],
      ).toMatchObject({
        delegated_by: o.userID,
        source_assignments: [],
        enabled: true,
        secret_digest: "a".repeat(64),
        version: "2",
        policy_id: applied.revisionId,
        instructions: instructions.replace(before, after),
      });
      await undo(svc, o.userID, applied);
      expect(
        (
          await db.client`SELECT instructions,enabled,version FROM kabiro.monitoring_hook WHERE id=${hook}`
        )[0],
      ).toMatchObject({ instructions, enabled: true, version: "3" });
      expect(
        await db.client`SELECT approved_requirement_revision_id AS id FROM kabiro.ticket WHERE id<>${o.ticketID} AND approved_requirement_revision_id IS NOT NULL`,
      ).toHaveLength(0);
    });
  }, 60_000);
});
