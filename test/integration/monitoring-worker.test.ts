import { expect, test } from "bun:test";
import type { DatabaseTransaction } from "#db/client";
import type { createForgejoClient } from "#forge/forge";
import { lockChangeWriterIn } from "../../apps/kabiro/src/platform/access/change-writer";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { createReviewAdmission } from "../../apps/kabiro/src/agents/agent/review-admission";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/agent/turn-store";
import { createDeliveryController } from "../../apps/kabiro/src/coding/delivery/controller";
import { createModelSettingsController } from "../../apps/kabiro/src/agents/models/controller";
import type { diagnoseMonitoringIncident } from "../../apps/kabiro/src/integrations/monitoring/diagnosis";
import { createMonitoringWorker } from "../../apps/kabiro/src/integrations/monitoring/worker";
import type { clarifyProjectInput } from "../../apps/kabiro/src/agents/project-agent/input";
import { createSkillController } from "../../apps/kabiro/src/agents/skills/controller";
import { candidateReviewFixture } from "../fixtures/candidate-review";
import { buildModelID } from "../fixtures/change-agent-turns";
import { eventually } from "../fixtures/kabiro-process";
import { monitoringFixture } from "../fixtures/monitoring";
import { fixtureValue } from "../fixtures/value";

const uid = () => crypto.randomUUID();
const must = <T>(v: T | undefined, label = "fixture") => fixtureValue(v, label);
const codeCommit = "a".repeat(40);
const diagnosis = {
  outcome: "fix" as const,
  explanation: "The source dereferences an absent invoice.",
  title: "Handle an absent invoice",
  requirements: {
    summary: "Return the existing not-found result for absent invoices.",
    acceptanceCriteria: ["An absent invoice no longer throws.", "Existing invoices still work."],
    nonGoals: ["No infrastructure, dependency or access-policy changes."],
  },
  code: [{ path: "src/invoice.ts", commitSha: codeCommit }],
};
const env = {
  KABIRO_PROJECT_AGENT_MODEL: "owned-shared-model",
  KABIRO_AGENT_MODEL_ID: "owned-shared-model",
  KABIRO_MODEL_IDS: "owned-personal-model",
  KABIRO_PLANNING_MODEL_BASE_URL: "http://127.0.0.1:1/v1",
  KABIRO_PLANNING_MODEL_API_KEY: "owned-unused-model-key",
};
const deny = (msg: string) => async () => {
  throw new Error(msg);
};

type WorkerInput = Parameters<typeof createMonitoringWorker>[1];
type MF = Awaited<ReturnType<typeof monitoringFixture>>;
type Worker = ReturnType<typeof createMonitoringWorker>;

const workerDefaults = (
  mcp: WorkerInput["mcp"],
  msg: string,
  over: Partial<WorkerInput> = {},
): WorkerInput => {
  const fail = deny(msg);
  return {
    mcp,
    code: { codePaths: fail, code: fail },
    changes: { start: fail },
    agent: { admitStartIn: fail },
    delivery: { get: async () => null, approve: fail },
    signingKey: "owned-worker-key",
    ...over,
  };
};

async function withMonitoring<T>(
  run: (ctx: {
    f: MF;
    makeWorker: (over?: Partial<WorkerInput>, msg?: string) => Worker;
  }) => Promise<T>,
  models = true,
) {
  const old = models
    ? Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]))
    : undefined;
  if (models) Object.assign(process.env, env);
  const f = await monitoringFixture();
  const workers: Worker[] = [];
  try {
    return await run({
      f,
      makeWorker: (over = {}, msg = "Unexpected monitoring side effect") => {
        const w = createMonitoringWorker(f.database, workerDefaults(f.mcp, msg, over));
        workers.push(w);
        return w;
      },
    });
  } finally {
    await Promise.all(workers.map((w) => w.close()));
    await f.dispose();
    if (old)
      for (const [k, v] of Object.entries(old))
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
  }
}

test("Inputs prepare one unapproved Ticket automatically without development authority or personal sources", async () => {
  await withMonitoring(async ({ f, makeWorker }) => {
    let calls = 0;
    await f.addSource("personal");
    await f.database
      .client`INSERT INTO kabiro.project_membership(project_id,user_id,role,manage_project,updated_by) VALUES(${f.projectId},${f.userId},'product-contributor',true,${f.userId})`;
    await f.database
      .client`UPDATE kabiro.account_access SET administrator_since=NULL WHERE user_id=${f.userId}`;
    const task = "Prepare actionable product feedback. Never start implementation.";
    const saved = await f.controller.save(f.projectId, f.userId, {
      id: uid(),
      commandId: uid(),
      expectedVersion: 0,
      name: "Product feedback",
      instructions: task,
      enabled: true,
    });
    const prepare: typeof clarifyProjectInput = async (input) => {
      calls++;
      expect(input.instructions).toBe(task);
      expect(input.modelId).toBe("owned-shared-model");
      expect(input.assignments).toEqual([]);
      expect(input.skillAssignment.codeAccess).toBe(false);
      await input.authorize();
      await input.usage.begin();
      await input.usage.settle("completed");
      return { ...diagnosis, outcome: "ticket", code: [] };
    };
    const worker = makeWorker({ prepare }, "Input must not access code, build or deliver");
    const receive = () =>
      f.routes.intake(
        new Request(must(saved.url), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            id: "feedback-42",
            title: "Invoice feedback",
            body: "Make exports easier",
          }),
        }),
      );
    expect((await receive())?.status).toBe(202);
    await worker.project(f.projectId);
    expect((await receive())?.status).toBe(202);
    await worker.project(f.projectId);
    expect(calls).toBe(1);
    const view = await f.controller.view(f.projectId, f.userId);
    expect(view).toMatchObject({ canManage: true, canDelegate: false });
    expect(view.incidents[0]).toMatchObject({ state: "prepared", occurrences: 2 });
    const tid = must(must(view.incidents[0]).ticketId);
    expect(
      await f.database.client`SELECT id FROM kabiro.requirement_revision WHERE ticket_id=${tid}`,
    ).toHaveLength(1);
    expect(
      await f.database
        .client`SELECT requirement_approval_id AS id FROM kabiro.ticket WHERE id=${tid} AND requirement_approval_id IS NOT NULL`,
    ).toHaveLength(0);
    expect(
      await f.database.client`SELECT id FROM kabiro.change WHERE ticket_id=${tid}`,
    ).toHaveLength(0);
    expect(
      await f.database.client`SELECT id FROM kabiro.agent_turn WHERE ticket_id=${tid}`,
    ).toHaveLength(0);
    expect(
      (
        await f.database.client`SELECT mode FROM kabiro.ticket_conversation WHERE ticket_id=${tid}`
      )[0]?.["mode"],
    ).toBe("plan");
    await expect(
      f.controller.save(f.projectId, f.userId, {
        id: uid(),
        commandId: uid(),
        expectedVersion: 0,
        name: "Disallowed Autofix",
        enabled: true,
        delegation: "application-fix-and-delivery",
        connectionIds: [f.source.id],
      }),
    ).rejects.toThrow("Developer");
  });
});

test.each([
  "terminal",
  "new-correction",
  "new-review",
  "concurrent-correction",
  "concurrent-review",
] as const)(
  "Monitoring settles only the current completed incomplete review: %s",
  async (cont) => {
    const f = await candidateReviewFixture(undefined, undefined, true);
    let worker: Worker | undefined;
    let admission: Promise<unknown> | undefined;
    let work: Promise<void> | undefined;
    const release = Promise.withResolvers<void>();
    const forbidden = deny("An incomplete review must not approve Delivery or create more work");
    try {
      const incidentID = must(f.monitoring).incidentID;
      const turn = await f.activeReview();
      await f.turns.settle(
        turn.id,
        turn.ownerToken,
        "completed",
        "App/source mismatch",
        async (sql) => {
          await sql`UPDATE kabiro.candidate_review SET state='incomplete',completed_at=now() WHERE id=${f.reviewID}`;
          await sql`UPDATE kabiro.change SET session_state='committed' WHERE id=${f.changeID}`;
        },
      );
      const delivery = createDeliveryController(
        f.database,
        {
          startVerification: forbidden,
          startStagingReplacement: forbidden,
          pause: forbidden,
          stop: forbidden,
        },
        { prompt: forbidden },
        forbidden,
        {
          client: new Proxy({} as ReturnType<typeof createForgejoClient>, { get: () => forbidden }),
          owner: "owned",
        },
      );
      const snapshot = await delivery.get(f.changeID);
      expect(snapshot).toMatchObject({
        reviewId: f.reviewID,
        reviewState: "incomplete",
        reviewCurrent: true,
        approvedAt: null,
      });
      const retained = async (
        sql: DatabaseTransaction | typeof f.database.client = f.database.client,
      ) => ({
        turns:
          await sql`SELECT id,state FROM kabiro.agent_turn WHERE change_id=${f.changeID} ORDER BY created_at,id`,
        reviews:
          await sql`SELECT id,state,turn_id FROM kabiro.candidate_review WHERE change_id=${f.changeID} ORDER BY ordinal`,
      });
      let before = await retained();
      let contTurnID: string | undefined;
      const retryID = uid();
      const admit = async (sql: DatabaseTransaction) => {
        await lockChangeWriterIn(sql, f.changeID);
        if (cont.endsWith("correction"))
          contTurnID = (
            await createChangeAdmission(f.database, buildModelID).admitIn(
              sql,
              f.changeID,
              f.userID,
              { kind: "change-repair", commandId: uid(), text: "Owned newer correction" },
            )
          ).turn.id;
        else
          await sql`INSERT INTO kabiro.candidate_review(id,verification_id,ordinal,change_id,commit_sha,base_sha,created_by,supersedes_id)
            SELECT ${retryID},verification_id,ordinal+1,change_id,commit_sha,base_sha,created_by,id FROM kabiro.candidate_review WHERE id=${f.reviewID}`;
        before = await retained(sql);
      };
      const concurrent = cont.startsWith("concurrent");
      const locked = Promise.withResolvers<number>();
      if (concurrent) {
        admission = f.database.client.begin(async (sql) => {
          await admit(sql);
          const [owner] = await sql<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
          locked.resolve(must(owner).pid);
          await release.promise;
        });
        void admission.catch(locked.reject);
      } else if (cont !== "terminal") {
        await f.database.client.begin(admit);
      }
      worker = createMonitoringWorker(
        f.database,
        workerDefaults(
          {} as WorkerInput["mcp"],
          "An incomplete review must not approve Delivery or create more work",
          {
            delivery: { get: async () => snapshot, approve: forbidden },
            signingKey: "owned-terminal-review",
            diagnose: forbidden,
            prepare: forbidden,
          },
        ),
      );
      if (concurrent) {
        const owner = await locked.promise;
        work = worker.project(f.projectID);
        await eventually(
          async () =>
            (
              await f.database.client<
                { w: number }[]
              >`SELECT count(*)::int AS w FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND ${owner}::int=ANY(pg_blocking_pids(pid))`
            )[0]?.w ?? 0,
          (w) => w === 1,
          "Monitoring did not wait for the newer continuation's writer transaction",
          5_000,
        );
        release.resolve();
        await Promise.all([admission, work]);
      } else {
        await worker.project(f.projectID);
      }
      await worker.project(f.projectID);
      const [inc] = await f.database.client<
        { state: string; reason: string | null; settled: boolean }[]
      >`SELECT state,reason,settled_at IS NOT NULL AS settled FROM kabiro.monitoring_incident WHERE id=${incidentID}`;
      expect(inc?.state).toBe(cont === "terminal" ? "blocked" : "implementing");
      expect(inc?.settled).toBe(cont === "terminal");
      if (cont === "terminal") expect(inc?.reason).toContain("human decision");
      expect(await retained()).toEqual(before);
      expect((await delivery.get(f.changeID))?.["approvedAt"]).toBeNull();
      if (cont !== "terminal") {
        if (cont.endsWith("review"))
          contTurnID = (await createReviewAdmission(f.database)(f.changeID, retryID, f.userID)).turn
            .id;
        const id = must(contTurnID);
        const claimed = await f.turns.claimPending(id);
        const token = must(claimed?.ownerToken);
        try {
          expect(await f.turns.validateExecution(id, token)).toBe(true);
        } finally {
          await f.turns.releasePending(id, token);
        }
      }
    } finally {
      release.resolve();
      await Promise.allSettled([admission, work]);
      await worker?.close();
      await f.dispose();
    }
  },
  60_000,
);

test("Input policies freeze explicit shared sources and inherited defaults, excluding personal sources", async () => {
  await withMonitoring(async ({ f }) => {
    const second = await f.addSource("project");
    const personal = await f.addSource("personal");
    for (const s of [f.source, personal])
      await f.mcp.library.choose(
        {
          libraryId: s.id,
          revisionId: s.revisionId,
          scope: s === personal ? "personal" : "project",
          projectId: f.projectId,
          role: "planning",
          state: "enable",
          expectedVersion: 0,
        },
        f.userId,
      );
    const inherited = await f.controller.save(f.projectId, f.userId, {
      id: uid(),
      commandId: uid(),
      expectedVersion: 0,
      name: "Inherited sources",
      enabled: true,
    });
    const explicit = await f.controller.save(f.projectId, f.userId, {
      id: uid(),
      commandId: uid(),
      expectedVersion: 0,
      name: "Two sources",
      enabled: true,
      connectionIds: [f.source.id, second.id],
    });
    for (const url of [must(inherited.url), must(explicit.url)])
      expect(
        (
          await f.routes.intake(
            new Request(url, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ title: "Feedback", id: uid() }),
            }),
          )
        )?.status,
      ).toBe(202);
    const auths = await Promise.all(
      (await f.controller.view(f.projectId, f.userId)).incidents.map((e) =>
        f.controller.authorize(e.id),
      ),
    );
    const inhAuth = auths.find((a) => !a.sourceIds.length);
    const expAuth = must(auths.find((a) => a.sourceIds.length));
    expect(inhAuth?.assignments.map((a) => a.connectionId)).toEqual([f.source.id]);
    expect(inhAuth?.assignments[0]?.required).toBe(false);
    expect(expAuth.assignments.map((a) => a.connectionId)).toEqual([f.source.id, second.id]);
    await expect(
      f.controller.save(f.projectId, f.userId, {
        id: uid(),
        commandId: uid(),
        expectedVersion: 0,
        name: "Private leak",
        enabled: true,
        connectionIds: [personal.id],
      }),
    ).rejects.toThrow("never personal");
    await f.database
      .client`UPDATE kabiro.library_item SET connection_state='revoked' WHERE kind='mcp' AND id=${second.id}`;
    await expect(f.controller.authorize(expAuth.id)).rejects.toThrow("Reconnect");
  }, false);
});

test("Autofix freezes shared configuration, creates one delegated scope and fences queued Build on disable", async () => {
  await withMonitoring(async ({ f, makeWorker }) => {
    const turns = createAgentTurnStore(f.database);
    const settings = createModelSettingsController(f.database);
    const skills = createSkillController(f.database);
    const adm = createChangeAdmission(f.database, (sql, ctx) =>
      settings.resolve("build", sql, ctx),
    );
    let diagnoses = 0,
      commissioned = 0;
    await settings.setPersonal(f.projectId, f.userId, {
      version: 0,
      planningModelId: "owned-personal-model",
      buildModelId: "owned-personal-model",
    });
    const privSrc = await f.addSource("personal");
    await f.mcp.library.choose(
      {
        libraryId: privSrc.id,
        revisionId: privSrc.revisionId,
        scope: "personal",
        projectId: f.projectId,
        role: "build",
        state: "enable",
        expectedVersion: 0,
      },
      f.userId,
    );
    const privSkill = { libraryId: uid(), revisionId: uid() };
    await skills.library.save(
      {
        ...privSkill,
        expectedRevision: 0,
        scope: "personal",
        content: {
          key: "owned-personal-guidance",
          name: "Private guidance",
          description: "Use for the owned fixture",
          instructions: "This private guidance must not reach background Autofix.",
          roles: ["build"],
          references: [],
        },
      },
      f.userId,
    );
    await skills.chooseLibrary(
      {
        ...privSkill,
        scope: "personal",
        projectId: f.projectId,
        role: "build",
        state: "enable",
        expectedVersion: 0,
      },
      f.userId,
      f.projectId,
    );
    const incidentId = await f.receive();
    const diagnose: typeof diagnoseMonitoringIncident = async (input) => {
      diagnoses++;
      expect(input.modelId).toBe("owned-shared-model");
      expect(input.assignment.connectionId).toBe(f.source.id);
      await input.authorize();
      await input.usage.begin();
      await input.usage.settle("completed");
      return diagnosis;
    };
    const over: Partial<WorkerInput> = {
      code: {
        codePaths: async () => ({ commitSha: codeCommit, paths: [], truncated: false }),
        code: deny("The controlled diagnosis has no additional reads"),
      },
      changes: {
        start: async (tid, userId, impl) => {
          if (!impl) throw new Error("Missing exact Build admission");
          expect(impl.expectedBaseSHA).toBe(codeCommit);
          commissioned++;
          await f.database.client.begin(async (sql) => {
            const [approved] = await sql<
              { id: string }[]
            >`SELECT requirement_approval_id AS id FROM kabiro.ticket WHERE id=${tid} AND requirement_approval_id IS NOT NULL`;
            if (!approved) throw new Error("Missing delegated requirements");
            const cid = uid();
            await sql`INSERT INTO kabiro.change(id,project_id,ticket_id,requirement_approval_id,branch_name,base_sha,state,created_by)
              VALUES(${cid},${f.projectId},${tid},${approved.id},${`kabiro/change-${cid.replaceAll("-", "").slice(0, 12)}`},${codeCommit},'active',${userId})`;
            await impl.admitBuild(sql, cid);
          });
          return null;
        },
      },
      agent: {
        admitStartIn: (sql, cid, userId, commandId) =>
          adm.admitIn(sql, cid, userId, { kind: "change-start", commandId }),
      },
      diagnose,
    };
    const one = makeWorker(over, "Pending Build cannot deliver");
    const two = makeWorker(over, "Pending Build cannot deliver");
    await Promise.all([one.project(f.projectId), two.project(f.projectId)]);
    expect(diagnoses).toBe(1);
    let view = await f.controller.view(f.projectId, f.userId);
    expect(view.incidents[0]?.state).toBe("implementing");
    await one.project(f.projectId);
    expect(commissioned).toBe(1);
    const initial = await turns.getByCommand(incidentId);
    if (initial?.authority.mode !== "build") throw new Error("Missing admitted Autofix Build");
    expect(initial.authority.modelId).toBe("owned-shared-model");
    expect(initial.authority.monitoringIncidentId).toBe(incidentId);
    expect(initial.authority.skillRevisionIds).not.toContain(privSkill.revisionId);
    expect((await f.mcp.library.assignments(initial.id)).map((s) => s.connectionId)).toEqual([
      f.source.id,
    ]);
    const [basis] = await f.database.client<{ incidentId: string; policyId: string }[]>`
      SELECT approved_monitoring_incident_id AS "incidentId",approved_monitoring_policy_id AS "policyId" FROM kabiro.ticket WHERE id=${view.incidents[0]?.ticketId ?? null} AND requirement_approval_id IS NOT NULL`;
    expect(basis).toEqual({ incidentId, policyId: must(view.hooks[0]).policyId });
    await f.receive();
    await one.project(f.projectId);
    expect(diagnoses).toBe(1);
    expect(commissioned).toBe(1);
    await f.controller.change(f.projectId, f.hookId, f.userId, "disable", {
      commandId: uid(),
      expectedVersion: 1,
    });
    const claimed = await turns.claimPending(initial.id);
    if (!claimed?.ownerToken) throw new Error("Missing owned pending lease");
    expect(await turns.validateExecution(initial.id, claimed.ownerToken)).toBe(false);
    expect(await turns.beginDispatch(initial.id, claimed.ownerToken)).toBeNull();
    await turns.releasePending(initial.id, claimed.ownerToken);
    await one.project(f.projectId);
    view = await f.controller.view(f.projectId, f.userId);
    expect(view.incidents[0]).toMatchObject({ state: "blocked", occurrences: 2 });
    expect(view.incidents[0]?.reason).toContain("disabled");
  });
});

test("Monitoring shutdown aborts and joins an admitted diagnosis before its database is closed", async () => {
  const entered = Promise.withResolvers<AbortSignal>(),
    finish = Promise.withResolvers<void>();
  let calls = 0;
  try {
    await withMonitoring(async ({ f, makeWorker }) => {
      const worker = makeWorker(
        {
          signingKey: "owned-shutdown-key",
          diagnose: async (input) => {
            calls++;
            if (!input.signal) throw new Error("Owned diagnosis cancellation signal missing");
            entered.resolve(input.signal);
            await finish.promise;
            throw new Error("Owned interrupted diagnosis");
          },
        },
        "Shutdown cannot trigger side effects",
      );
      await f.receive("owned-shutdown");
      const work = worker.project(f.projectId);
      const signal = await entered.promise;
      let drained = false;
      const closing = worker.close().then(() => {
        drained = true;
      });
      expect(signal.aborted).toBe(true);
      await Bun.sleep(5);
      expect(drained).toBe(false);
      await worker.project(f.projectId);
      expect(calls).toBe(1);
      finish.resolve();
      await Promise.all([work, closing]);
      expect(drained).toBe(true);
      expect(
        await f.database.client`SELECT id FROM kabiro.change WHERE project_id=${f.projectId}`,
      ).toHaveLength(0);
    });
  } finally {
    finish.resolve();
  }
}, 60_000);

test("insufficient and uncertain diagnoses never create Tickets or repeat paid inference after expiry", async () => {
  await withMonitoring(async ({ f, makeWorker }) => {
    let calls = 0;
    const worker = makeWorker(
      {
        code: {
          codePaths: async () => ({ commitSha: codeCommit, paths: [], truncated: false }),
          code: deny("No code in this controlled diagnosis"),
        },
        delivery: { get: async () => null, approve: async () => null },
        diagnose: async () => {
          calls++;
          return {
            ...diagnosis,
            outcome: "insufficient-context",
            explanation: "No matching incident context was found.",
            requirements: null,
            code: [],
          };
        },
      },
      "Non-fix diagnosis must not commission Build",
    );
    await f.receive("missing-context");
    await worker.project(f.projectId);
    expect((await f.controller.view(f.projectId, f.userId)).incidents[0]?.state).toBe(
      "insufficient-context",
    );
    await f.receive("missing-context");
    await worker.project(f.projectId);
    expect(calls).toBe(1);
    const interrupted = await f.receive("interrupted-diagnosis");
    await f.database
      .client`UPDATE kabiro.monitoring_incident SET state='diagnosing',owner_token=${uid()},owner_expires_at=now()-interval '1 second',started_at=now()-interval '3 minutes' WHERE id=${interrupted}`;
    await worker.sweep();
    expect(
      (
        await f.database.client<
          { state: string; ticketId: string | null }[]
        >`SELECT state,ticket_id AS "ticketId" FROM kabiro.monitoring_incident WHERE id=${interrupted}`
      )[0],
    ).toEqual({ state: "uncertain", ticketId: null });
    await worker.project(f.projectId);
    expect(calls).toBe(1);
    expect(
      await f.database.client`SELECT id FROM kabiro.ticket WHERE project_id=${f.projectId}`,
    ).toHaveLength(0);
  });
});

test.each(["credential-epoch", "source-policy", "hook-delegation", "owner-token"] as const)(
  "Monitoring rechecks %s before observations and publishing a diagnosis",
  async (rev) => {
    await withMonitoring(async ({ f, makeWorker }) => {
      let calls = 0;
      const newerOwner = uid();
      const incId = await f.receive(`owned-${rev}`);
      const worker = makeWorker(
        {
          signingKey: "owned-epoch-test-key",
          diagnose: async (input) => {
            calls++;
            await input.authorize();
            await input.observe({
              kind: "code",
              digest: "c".repeat(64),
              path: "src/invoice.ts",
              commitSha: codeCommit,
            });
            if (rev === "credential-epoch")
              await f.database
                .client`UPDATE kabiro.library_item SET credential_epoch=${uid()} WHERE kind='mcp' AND id=${f.source.id}`;
            else if (rev === "source-policy")
              await f.database
                .client`UPDATE kabiro.library_item SET connection_version=connection_version+1 WHERE kind='mcp' AND id=${f.source.id}`;
            else if (rev === "hook-delegation")
              await f.controller.change(f.projectId, f.hookId, f.userId, "disable", {
                commandId: uid(),
                expectedVersion: 1,
              });
            else
              await f.database
                .client`UPDATE kabiro.monitoring_incident SET owner_token=${newerOwner} WHERE id=${incId}`;
            await expect(input.authorize()).rejects.toThrow();
            await expect(
              input.observe({ kind: "code", digest: "d".repeat(64), path: "unpublished.ts" }),
            ).rejects.toThrow();
            return diagnosis;
          },
        },
        "A revoked diagnosis cannot create or deliver a Change",
      );
      await worker.project(f.projectId);
      await worker.project(f.projectId);
      expect(calls).toBe(1);
      const [inc] = await f.database.client<
        { state: string; ownerToken: string | null; diagnosis: unknown; ticketId: string | null }[]
      >`
        SELECT state,owner_token AS "ownerToken",NULLIF(meta->'diagnosis', 'null'::jsonb) AS diagnosis,ticket_id AS "ticketId" FROM kabiro.monitoring_incident WHERE id=${incId}`;
      expect(inc).toMatchObject({
        state: rev === "owner-token" ? "diagnosing" : "blocked",
        ownerToken: rev === "owner-token" ? newerOwner : null,
        diagnosis: null,
        ticketId: null,
      });
      const ev = await f.database.client<{ kind: string; path: string; digest: string }[]>`
        SELECT payload->>'kind' AS kind,payload->>'path' AS path,payload->>'digest' AS digest FROM kabiro.audit_event WHERE kind='monitoring.evidence' AND scope_type='incident' AND scope_id=${incId}`;
      expect([...ev]).toEqual([{ kind: "code", path: "src/invoice.ts", digest: "c".repeat(64) }]);
      expect(await f.database.client`SELECT id FROM kabiro.ticket`).toHaveLength(0);
      expect(
        await f.database
          .client`SELECT requirement_approval_id AS id FROM kabiro.ticket WHERE requirement_approval_id IS NOT NULL`,
      ).toHaveLength(0);
      expect(await f.database.client`SELECT id FROM kabiro.change`).toHaveLength(0);
    });
  },
);
