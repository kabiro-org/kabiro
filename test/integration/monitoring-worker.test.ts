import { expect, test } from "bun:test";
import type { createForgejoClient } from "#forge/forge";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/agent/turn-store";
import { createModelSettingsController } from "../../apps/kabiro/src/agents/models/controller";
import type { clarifyProjectInput } from "../../apps/kabiro/src/agents/orchestrator/input";
import { createSkillController } from "../../apps/kabiro/src/agents/skills/controller";
import { createDeliveryController } from "../../apps/kabiro/src/coding/delivery/controller";
import type { diagnoseMonitoringIncident } from "../../apps/kabiro/src/integrations/monitoring/diagnosis";
import { createMonitoringWorker } from "../../apps/kabiro/src/integrations/monitoring/worker";
import { candidateReviewFixture } from "../fixtures/candidate-review";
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

test("Inputs prepare one unapproved Ticket without dev authority, deduplicate webhooks and block non-dev autofix", async () => {
  await withMonitoring(async ({ f, makeWorker }) => {
    let calls = 0;
    await f.addSource("personal");
    await f.database
      .client`INSERT INTO kabiro.project_membership(project_id,user_id,role,manage_project,updated_by) VALUES(${f.projectId},${f.userId},'product-contributor',true,${f.userId})`;
    await f.database
      .client`UPDATE kabiro.account_access SET administrator_since=NULL WHERE user_id=${f.userId}`;
    const saved = await f.controller.save(f.projectId, f.userId, {
      id: uid(),
      commandId: uid(),
      expectedVersion: 0,
      name: "Product feedback",
      instructions: "Prepare actionable product feedback.",
      enabled: true,
    });
    const prepare: typeof clarifyProjectInput = async (input) => {
      calls++;
      expect(input.modelId).toBe("owned-shared-model");
      expect(input.assignments).toEqual([]);
      expect(input.skillAssignment.codeAccess).toBe(false);
      await input.authorize();
      await input.usage.begin();
      await input.usage.settle("completed");
      return { ...diagnosis, outcome: "ticket", code: [] };
    };
    const worker = makeWorker({ prepare }, "Input must not access code or deliver");
    const send = () =>
      f.routes.intake(
        new Request(must(saved.url), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: "feedback-42", title: "Invoice feedback", body: "Exports" }),
        }),
      );
    expect((await send())?.status).toBe(202);
    await worker.project(f.projectId);
    expect((await send())?.status).toBe(202);
    await worker.project(f.projectId);
    expect(calls).toBe(1);
    const view = await f.controller.view(f.projectId, f.userId);
    expect(view).toMatchObject({ canManage: true, canDelegate: false });
    expect(view.incidents[0]).toMatchObject({ state: "prepared", occurrences: 2 });
    const tid = must(must(view.incidents[0]).ticketId);
    expect(
      await f.database
        .client`SELECT id FROM kabiro.ticket WHERE id=${tid} AND requirement_approval_id IS NOT NULL`,
    ).toHaveLength(0);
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

test("Input policies freeze shared sources, exclude personal sources and enforce optimistic version updates", async () => {
  await withMonitoring(async ({ f }) => {
    const second = await f.addSource("project");
    const personal = await f.addSource("personal");
    const hookId = uid();
    const explicit = await f.controller.save(f.projectId, f.userId, {
      id: hookId,
      commandId: uid(),
      expectedVersion: 0,
      name: "Two sources",
      enabled: true,
      connectionIds: [f.source.id, second.id],
    });
    // Stale version fails on update and rotate; rotate disables hook and returns a fresh URL.
    await expect(
      f.controller.save(f.projectId, f.userId, {
        id: hookId,
        commandId: uid(),
        expectedVersion: 0,
        name: "Stale update",
        enabled: true,
      }),
    ).rejects.toThrow("changed");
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
    expect(
      (
        await f.routes.intake(
          new Request(must(explicit.url), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ title: "Feedback", id: uid() }),
          }),
        )
      )?.status,
    ).toBe(202);
    const inc = must((await f.controller.view(f.projectId, f.userId)).incidents[0]);
    const auth = await f.controller.authorize(inc.id);
    expect(auth.assignments.map((a) => a.connectionId)).toEqual([f.source.id, second.id]);
    await f.database
      .client`UPDATE kabiro.library_item SET connection_state='revoked' WHERE kind='mcp' AND id=${second.id}`;
    await expect(f.controller.authorize(inc.id)).rejects.toThrow("Reconnect");
    const rotated = await f.controller.change(f.projectId, hookId, f.userId, "rotate", {
      commandId: uid(),
      expectedVersion: 1,
    });
    expect(rotated.url).not.toBe(explicit.url);
    expect(
      (await f.controller.view(f.projectId, f.userId)).hooks.find((h) => h.id === hookId),
    ).toMatchObject({
      enabled: false,
      version: 2,
    });
  }, false);
});

test("Autofix ignores personal overrides, commissions one delegated Build and fences queued work on disable", async () => {
  await withMonitoring(async ({ f, makeWorker }) => {
    const turns = createAgentTurnStore(f.database);
    const settings = createModelSettingsController(f.database);
    const skills = createSkillController(f.database);
    const adm = createChangeAdmission(f.database, (sql, ctx) =>
      settings.resolve("build", sql, ctx),
    );
    let diagnoses = 0;
    let commissioned = 0;
    await settings.setPersonal(f.projectId, f.userId, {
      version: 0,
      planningModelId: "owned-personal-model",
      buildModelId: "owned-personal-model",
    });
    const privSkill = { libraryId: uid(), revisionId: uid() };
    await skills.library.save(
      {
        ...privSkill,
        expectedRevision: 0,
        scope: "personal",
        content: {
          key: "personal-guidance",
          name: "Private guidance",
          description: "Private",
          instructions: "Must not reach background Autofix.",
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
    const worker = makeWorker(
      {
        code: {
          codePaths: async () => ({ commitSha: codeCommit, paths: [], truncated: false }),
          code: deny("No additional reads"),
        },
        changes: {
          start: async (tid, userId, impl) => {
            if (!impl) throw new Error("Missing Build admission");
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
      },
      "Pending Build cannot deliver",
    );
    await worker.project(f.projectId);
    await worker.project(f.projectId);
    expect(diagnoses).toBe(1);
    expect(commissioned).toBe(1);
    const initial = await turns.getByCommand(incidentId);
    if (initial?.authority.mode !== "build") throw new Error("Missing admitted Build");
    expect(initial.authority.modelId).toBe("owned-shared-model");
    expect(initial.authority.skillRevisionIds).not.toContain(privSkill.revisionId);

    // Disabling the hook blocks execution of the queued Build turn and blocks the incident.
    await f.controller.change(f.projectId, f.hookId, f.userId, "disable", {
      commandId: uid(),
      expectedVersion: 1,
    });
    const claimed = await turns.claimPending(initial.id);
    if (!claimed?.ownerToken) throw new Error("Missing pending lease");
    expect(await turns.validateExecution(initial.id, claimed.ownerToken)).toBe(false);
    await turns.releasePending(initial.id, claimed.ownerToken);
    await worker.project(f.projectId);
    expect((await f.controller.view(f.projectId, f.userId)).incidents[0]).toMatchObject({
      state: "blocked",
    });
  });
});

test("Monitoring settles insufficient/expired diagnoses safely and settles terminal incomplete reviews as blocked", async () => {
  await withMonitoring(async ({ f, makeWorker }) => {
    let calls = 0;
    const worker = makeWorker(
      {
        code: {
          codePaths: async () => ({ commitSha: codeCommit, paths: [], truncated: false }),
          code: deny("No code reads"),
        },
        diagnose: async () => {
          calls++;
          return {
            ...diagnosis,
            outcome: "insufficient-context",
            explanation: "No matching context.",
            requirements: null,
            code: [],
          };
        },
      },
      "Non-fix must not commission Build",
    );
    await f.receive("missing-context");
    await worker.project(f.projectId);
    expect((await f.controller.view(f.projectId, f.userId)).incidents[0]?.state).toBe(
      "insufficient-context",
    );
    const interrupted = await f.receive("interrupted-diagnosis");
    await f.database
      .client`UPDATE kabiro.monitoring_incident SET state='diagnosing',owner_token=${uid()},owner_expires_at=now()-interval '1 second',started_at=now()-interval '3 minutes' WHERE id=${interrupted}`;
    await worker.sweep();
    const [inc] = await f.database.client<
      { state: string; ticketId: string | null }[]
    >`SELECT state,ticket_id AS "ticketId" FROM kabiro.monitoring_incident WHERE id=${interrupted}`;
    expect(inc).toEqual({ state: "uncertain", ticketId: null });
    expect(calls).toBe(1);
  });

  // Incomplete candidate review settles as blocked without approving Delivery.
  const rf = await candidateReviewFixture(undefined, undefined, true);
  const forbidden = deny("Incomplete review must not deliver");
  let worker: Worker | undefined;
  try {
    const turn = await rf.activeReview();
    await rf.turns.settle(turn.id, turn.ownerToken, "completed", "Mismatch", async (sql) => {
      await sql`UPDATE kabiro.candidate_review SET state='incomplete',completed_at=now() WHERE id=${rf.reviewID}`;
      await sql`UPDATE kabiro.change SET session_state='committed' WHERE id=${rf.changeID}`;
    });
    const delivery = createDeliveryController(
      rf.database,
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
    const snapshot = await delivery.get(rf.changeID);
    worker = createMonitoringWorker(
      rf.database,
      workerDefaults({} as WorkerInput["mcp"], "Must not deliver", {
        delivery: { get: async () => snapshot, approve: forbidden },
        diagnose: forbidden,
        prepare: forbidden,
      }),
    );
    await worker.project(rf.projectID);
    const [inc] = await rf.database.client<
      { state: string; reason: string | null }[]
    >`SELECT state,reason FROM kabiro.monitoring_incident WHERE id=${must(rf.monitoring).incidentID}`;
    expect(inc?.state).toBe("blocked");
    expect(inc?.reason).toContain("human decision");
  } finally {
    await worker?.close();
    await rf.dispose();
  }
}, 60_000);

test.each(["credential-epoch", "source-policy", "hook-delegation", "owner-token"] as const)(
  "Monitoring rechecks %s before observations and publishing a diagnosis",
  async (rev) => {
    await withMonitoring(async ({ f, makeWorker }) => {
      const newerOwner = uid();
      const incId = await f.receive(`revoked-${rev}`);
      const worker = makeWorker(
        {
          diagnose: async (input) => {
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
        "Revoked diagnosis cannot create a Change",
      );
      await worker.project(f.projectId);
      const [inc] = await f.database.client<
        { state: string; ownerToken: string | null; ticketId: string | null }[]
      >`SELECT state,owner_token AS "ownerToken",ticket_id AS "ticketId" FROM kabiro.monitoring_incident WHERE id=${incId}`;
      expect(inc).toMatchObject({
        state: rev === "owner-token" ? "diagnosing" : "blocked",
        ownerToken: rev === "owner-token" ? newerOwner : null,
        ticketId: null,
      });
      expect(await f.database.client`SELECT id FROM kabiro.ticket`).toHaveLength(0);
    });
  },
);

test("Monitoring shutdown aborts and joins an in-flight diagnosis", async () => {
  const entered = Promise.withResolvers<AbortSignal>();
  const finish = Promise.withResolvers<void>();
  try {
    await withMonitoring(async ({ f, makeWorker }) => {
      const worker = makeWorker({
        diagnose: async (input) => {
          if (!input.signal) throw new Error("Missing signal");
          entered.resolve(input.signal);
          await finish.promise;
          throw new Error("Interrupted");
        },
      });
      await f.receive("shutdown");
      const work = worker.project(f.projectId);
      const signal = await entered.promise;
      let drained = false;
      const closing = worker.close().then(() => {
        drained = true;
      });
      expect(signal.aborted).toBe(true);
      await Bun.sleep(5);
      expect(drained).toBe(false);
      finish.resolve();
      await Promise.all([work, closing]);
      expect(drained).toBe(true);
    });
  } finally {
    finish.resolve();
  }
}, 60_000);
