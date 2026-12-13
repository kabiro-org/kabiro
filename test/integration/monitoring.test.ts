import { describe, expect, test } from "bun:test";
import { createModelSettingsController } from "../../apps/kabiro/src/agents/models/controller";
import type { clarifyProjectInput } from "../../apps/kabiro/src/agents/orchestrator/input";
import { createSkillController } from "../../apps/kabiro/src/agents/skills/controller";
import { createMCPConnections } from "../../apps/kabiro/src/integrations/mcp/connections";
import { createMonitoringController } from "../../apps/kabiro/src/integrations/monitoring/controller";
import {
  monitoringDigest,
  monitoringSignals,
} from "../../apps/kabiro/src/integrations/monitoring/payload";
import {
  createMonitoringRateLimiter,
  MONITORING_RATE_LIMIT_MAX_REQUESTS,
  MONITORING_RATE_LIMIT_WINDOW_MS,
} from "../../apps/kabiro/src/integrations/monitoring/rate-limit";
import { createMonitoringRoutes } from "../../apps/kabiro/src/integrations/monitoring/routes";
import { createMonitoringWorker } from "../../apps/kabiro/src/integrations/monitoring/worker";
import { seedProjectGraph, withOwnedResource } from "../fixtures/integration-helpers";
import { eventually, kabiroProcess } from "../fixtures/kabiro-process";
import { monitoringFixture } from "../fixtures/monitoring";
import { fixtureValue } from "../fixtures/value";

const must = <T>(v: T | undefined, label = "fixture") => fixtureValue(v, label);
const deny = (msg: string) => async () => {
  throw new Error(msg);
};

async function withEnv<T>(overrides: Record<string, string>, run: () => Promise<T>): Promise<T> {
  const previous = Object.keys(overrides).map((k) => [k, process.env[k]] as const);
  Object.assign(process.env, overrides);
  try {
    return await run();
  } finally {
    for (const [k, v] of previous) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

async function withDb<T>(
  run: (db: ReturnType<Awaited<ReturnType<typeof kabiroProcess>>["connect"]>) => Promise<T>,
) {
  return withOwnedResource(kabiroProcess, async (host) => {
    const database = host.connect();
    try {
      return await run(database);
    } finally {
      await database.client.end();
    }
  });
}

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
const workerEnv = {
  KABIRO_PROJECT_AGENT_MODEL: "owned-shared-model",
  KABIRO_AGENT_MODEL_ID: "owned-shared-model",
  KABIRO_MODEL_IDS: "owned-personal-model",
  KABIRO_PLANNING_MODEL_BASE_URL: "http://127.0.0.1:1/v1",
  KABIRO_PLANNING_MODEL_API_KEY: "owned-unused-model-key",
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
  const execute = () =>
    withOwnedResource(monitoringFixture, async (f) => {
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
      }
    });
  return models ? withEnv(workerEnv, execute) : execute();
}

describe("monitoring sweep", () => {
  test("Monitoring sweeps reach the tail and wrap to new arrivals while the first fifty projects stay busy", async () => {
    const finish = Promise.withResolvers<void>();
    await withEnv(
      {
        KABIRO_PROJECT_AGENT_MODEL: "owned-sweep-model",
        KABIRO_PLANNING_MODEL_BASE_URL: "http://127.0.0.1:1/v1",
        KABIRO_PLANNING_MODEL_API_KEY: "owned-unused-key",
      },
      () =>
        withDb(async (database) => {
          const userId = crypto.randomUUID();
          const controller = createMonitoringController(
            database,
            "owned-sweep-key",
            "https://kabiro.example",
            () => {},
          );
          const mcp = createMCPConnections(
            database,
            {
              configured: false,
              read: async () => undefined,
              create: deny("The sweep fixture does not use credentials"),
            },
            "owned-sweep-key",
            "https://kabiro.example",
          );
          const starts: string[] = [];
          const worker = createMonitoringWorker(database, {
            mcp,
            code: {
              codePaths: deny("The sweep fixture has no source reads"),
              code: deny("The sweep fixture has no source reads"),
            },
            signingKey: "owned-sweep-key",
            prepare: async (input) => {
              starts.push(input.projectId);
              await finish.promise;
              return {
                outcome: "insufficient-context",
                explanation: "Owned controlled preparation with no model calls.",
                title: "Owned sweep",
                requirements: null,
                code: [],
              };
            },
          });
          const seed = async (ordinal: number) => {
            const id = `10000000-0000-4000-8000-${String(ordinal).padStart(12, "0")}`;
            const hookId = crypto.randomUUID();
            await seedProjectGraph(database.client, {
              existingUserId: userId,
              projectId: id,
              projectSlug: `owned-sweep-${ordinal}`,
              projectName: "Owned sweep Project",
              repositoryUrl: "https://forge.example/owned/sweep.git",
              membership: false,
            });
            await controller.save(id, userId, {
              id: hookId,
              commandId: crypto.randomUUID(),
              expectedVersion: 0,
              name: "Owned sweep Input",
              enabled: true,
            });
            for (const event of [1, 2])
              await database.client`INSERT INTO kabiro.monitoring_incident(id,hook_id,project_id,policy_id,hook_version,fingerprint,title,state,meta)
                SELECT ${crypto.randomUUID()},id,project_id,policy_id,version,${monitoringDigest(String(event))},'Owned sweep','queued',
                  ${JSON.stringify({ payloadDigest: monitoringDigest("owned-payload"), context: "Owned controlled context" })}::jsonb
                FROM kabiro.monitoring_hook WHERE id=${hookId}`;
            return id;
          };
          try {
            await database.client`INSERT INTO auth."user"(id,name,email,email_verified) VALUES(${userId},'Owned sweep manager',${`${userId}@sweep.test`},true)`;
            await database.client`UPDATE kabiro.account_access SET administrator_since=COALESCE(administrator_since,now()) WHERE user_id=${userId}`;
            const initial: string[] = [];
            for (let ordinal = 10; ordinal <= 600; ordinal += 10) initial.push(await seed(ordinal));
            await worker.sweep();
            await eventually(
              async () => starts.length,
              (n) => n === 50,
              "The first bounded sweep did not admit fifty projects",
            );
            expect([...starts].sort()).toEqual(initial.slice(0, 50));
            const earlyArrival = await seed(15);
            const lateArrival = await seed(650);
            await worker.sweep();
            await eventually(
              async () => starts.length,
              (n) => n === 62,
              "Persistent busy projects starved the tail or new arrivals",
            );
            expect([...starts].sort()).toEqual([...initial, earlyArrival, lateArrival].sort());
            await worker.sweep();
            expect(starts).toHaveLength(62);
            const [counts] = await database.client<{ diagnosing: number; queued: number }[]>`
              SELECT count(*) FILTER (WHERE state='diagnosing')::int AS diagnosing,count(*) FILTER (WHERE state='queued')::int AS queued FROM kabiro.monitoring_incident`;
            expect(counts).toEqual({ diagnosing: 62, queued: 62 });
          } finally {
            finish.resolve();
            await worker.close();
          }
        }),
    );
  }, 60_000);
});

describe("monitoring webhooks", () => {
  test("monitoring binds a shared source and Project, deduplicates occurrences and fences changed delegation", async () => {
    await withDb(async (database) => {
      const [manager, contributor, project, foreign, connection, revision, hook] = [
        crypto.randomUUID(),
        crypto.randomUUID(),
        crypto.randomUUID(),
        crypto.randomUUID(),
        crypto.randomUUID(),
        crypto.randomUUID(),
        crypto.randomUUID(),
      ];
      const woken: string[] = [];
      const rateLimiter = createMonitoringRateLimiter();
      const controller = createMonitoringController(
        database,
        "owned-monitoring-key",
        "https://kabiro.example",
        (id) => woken.push(id),
        { rateLimiter },
      );
      const routes = createMonitoringRoutes(controller);
      const post = (url: string, value: unknown, extra: RequestInit = {}) =>
        routes.intake(
          new Request(url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(value),
            ...extra,
          }),
        );
      const alert = {
        title: "Application exception",
        fingerprint: "owned-defect",
        projectId: foreign,
        context: { stack: "src/invoice.ts:17", token: "must-not-persist" },
      };
      for (const id of [manager, contributor])
        await database.client`INSERT INTO auth."user"(id,name,email,email_verified) VALUES(${id},'Owned monitoring account',${`${id}@monitoring.test`},true)`;
      await database.client`UPDATE kabiro.account_access SET administrator_since=COALESCE(administrator_since,now()) WHERE user_id=${manager}`;
      for (const id of [project, foreign])
        await seedProjectGraph(database.client, {
          existingUserId: manager,
          projectId: id,
          projectSlug: `monitoring-${id}`,
          projectName: "Owned monitoring Project",
          repositoryUrl: "https://example.invalid/owned.git",
          membership: false,
        });
      await database.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,manage_project,updated_by)
        VALUES(${project},${contributor},'product-contributor',true,${manager})`;
      const tool = {
        name: "read_issue",
        description: "Read an issue",
        inputSchema: { type: "object" },
        digest: "b".repeat(64),
        readOnlyHint: true,
      };
      const rev = {
        id: revision,
        revision: 1,
        content: {
          name: "Owned source",
          description: "Read monitoring data",
          provider: "custom",
          endpoint: "https://source.example/mcp",
          authentication: "none",
          roles: ["planning", "build"],
        },
        contentDigest: "a".repeat(64),
        createdBy: manager,
        createdAt: new Date().toISOString(),
      };
      await database.client`INSERT INTO kabiro.library_item(
          id,kind,scope,project_id,latest_revision,revisions,
          connection_revision_id,connection_state,connection_version,
          credential_epoch,tools,allowed_tools,authorized_by)
        VALUES(${connection},'mcp','project',${project},1,${JSON.stringify([rev])}::jsonb,
          ${revision},'ready',2,${crypto.randomUUID()},${JSON.stringify([tool])}::jsonb,
          ${JSON.stringify([{ name: tool.name, digest: tool.digest }])}::jsonb,${manager})`;

      const input = {
        id: hook,
        commandId: crypto.randomUUID(),
        expectedVersion: 0,
        name: "Owned alerts",
        connectionIds: [connection],
        enabled: true,
      };
      await expect(controller.save(foreign, manager, input)).rejects.toThrow("another Project");
      const created = await controller.save(project, manager, input);
      const url = must(created.url ?? undefined, "created.url");
      expect(url).toMatch(/^https:\/\/kabiro.example\/hooks\/inputs\//);
      expect(
        (
          await post(url.replace("/hooks/inputs/", "/hooks/monitoring/"), {
            title: "Retained URL route check",
            status: "resolved",
          })
        )?.status,
      ).toBe(202);
      await expect(controller.save(project, manager, input)).rejects.toMatchObject({
        code: "conflict",
      });
      await expect(
        controller.save(project, manager, { ...input, name: "Changed command" }),
      ).rejects.toMatchObject({ code: "conflict" });

      const key = must(url.split("/").at(-1), "key");
      expect((await post(url.replace(key, "x".repeat(43)), alert))?.status).toBe(404);
      expect(
        (
          await post(url, alert, {
            headers: { origin: "https://foreign.example", "content-type": "application/json" },
          })
        )?.status,
      ).toBe(404);
      for (const r of await Promise.all(Array.from({ length: 8 }, () => post(url, alert))))
        expect(r?.status).toBe(202);
      let view = await controller.view(project, manager);
      expect(view.incidents).toHaveLength(1);
      expect(view.incidents[0]?.occurrences).toBe(8);
      expect(woken).toEqual([project]);
      expect((await controller.view(foreign, manager)).incidents).toEqual([]);
      const [incident] = await database.client<
        { id: string; context: string; projectId: string }[]
      >`
        SELECT id,meta->>'context' AS context,project_id AS "projectId" FROM kabiro.monitoring_incident WHERE hook_id=${hook}`;
      const incidentId = must(incident, "incident").id;
      expect(incident?.context).not.toContain("must-not-persist");
      expect(incident?.projectId).toBe(project);
      expect((await controller.authorize(incidentId)).assignments[0]?.connectionId).toBe(
        connection,
      );
      expect(
        (await post(url, { ...alert, status: "resolved", fingerprint: "resolved" }))?.status,
      ).toBe(202);
      expect((await post(url, [], {}))?.status).toBe(400);
      expect((await post(url, alert, { body: "{" }))?.status).toBe(400);
      expect((await post(url, alert, { body: "x".repeat(128 * 1024 + 1) }))?.status).toBe(409);

      // Fill remaining tokens up to 119 so the next request is the 120th (allowed) and the 121st returns 429.
      const used = rateLimiter.snapshot(hook)?.count ?? 0;
      for (let i = used; i < MONITORING_RATE_LIMIT_MAX_REQUESTS - 1; i++) {
        expect(rateLimiter.consume(hook)).toBe(true);
      }
      expect((await post(url, alert))?.status).toBe(202);
      const limited = await post(url, alert);
      expect(limited?.status).toBe(429);
      expect(limited?.headers.get("retry-after")).toBe("60");
      const rotated = await controller.change(project, hook, manager, "rotate", {
        commandId: crypto.randomUUID(),
        expectedVersion: 1,
      });
      const rotatedUrl = must(rotated.url ?? undefined, "rotated.url");
      expect(rotatedUrl).not.toBe(url);
      await expect(controller.authorize(incidentId)).rejects.toThrow("disabled");
      expect((await post(url, alert))?.status).toBe(404);
      expect((await post(rotatedUrl, alert))?.status).toBe(404);

      await controller.save(project, manager, {
        ...input,
        commandId: crypto.randomUUID(),
        expectedVersion: 2,
      });
      controller.resetRateLimit(hook);
      expect((await post(rotatedUrl, alert))?.status).toBe(202);
      view = await controller.view(project, manager);
      expect(view.incidents[0]?.occurrences).toBe(10);
      expect(view.hooks[0]?.lastReceivedAt).toBeTruthy();
      await expect(controller.authorize(incidentId)).rejects.toThrow("delegation");
      const [stored] = await database.client<
        { data: string }[]
      >`SELECT row_to_json(hook)::text AS data FROM kabiro.monitoring_hook hook WHERE id=${hook}`;
      expect(stored?.data).not.toContain(key);
      expect(stored?.data).not.toContain(rotatedUrl.split("/").at(-1));
      expect((await post(rotatedUrl, { ...alert, fingerprint: "second-defect" }))?.status).toBe(
        202,
      );
      const newest = must(
        (await controller.view(project, manager)).incidents[0],
        "newest incident",
      );
      await database.client`UPDATE kabiro.library_item SET connection_state='revoked' WHERE kind='mcp' AND id=${connection}`;
      await expect(controller.authorize(newest.id)).rejects.toThrow("Reconnect");
      expect(await controller.view(project, contributor)).toMatchObject({
        canManage: true,
        canDisable: true,
      });
      await controller.change(project, hook, contributor, "disable", {
        commandId: crypto.randomUUID(),
        expectedVersion: 3,
      });
      expect((await controller.view(project, contributor)).hooks[0]?.enabled).toBe(false);
    });
  });

  test("Input intake serializes the fifty-unsettled bound, rolls back overflow and still counts duplicates", async () => {
    let clock = 1_700_000_000_000;
    const rateLimiter = createMonitoringRateLimiter({ now: () => clock });
    await withOwnedResource(
      () => monitoringFixture({ rateLimiter }),
      async (f) => {
        const key = must(f.url.split("/").at(-1), "owned webhook key");
        const receive = (fingerprints: string[]) =>
          f.controller.receive(
            f.hookId,
            key,
            monitoringDigest(fingerprints),
            fingerprints.flatMap((fp) =>
              monitoringSignals({ title: "Owned bounded request", fingerprint: fp }),
            ),
          );
        const count = async () =>
          (
            await f.database.client<
              { count: number }[]
            >`SELECT count(*)::integer AS count FROM kabiro.monitoring_incident WHERE hook_id=${f.hookId}`
          )[0]?.count;
        expect(await receive(Array.from({ length: 49 }, (_, i) => `request-${i}`))).toMatchObject({
          accepted: 49,
        });
        for (const [state, fp] of [
          ["diagnosing", "request-0"],
          ["diagnosing", "request-1"],
        ] as const)
          await f.database.client`UPDATE kabiro.monitoring_incident SET state=${state}
            WHERE hook_id=${f.hookId} AND fingerprint=${monitoringSignals({ fingerprint: fp })[0]?.fingerprint ?? ""}`;
        await expect(receive(["overflow-first", "overflow-second"])).rejects.toThrow(
          "50 unsettled",
        );
        expect(await count()).toBe(49);

        const competing = await Promise.allSettled([receive(["last-a"]), receive(["last-b"])]);
        expect(competing.filter((r) => r.status === "fulfilled")).toHaveLength(1);
        expect(competing.filter((r) => r.status === "rejected")).toHaveLength(1);
        expect(await count()).toBe(50);
        expect(await receive(["request-0"])).toMatchObject({ accepted: 0, duplicates: 1 });
        expect(await count()).toBe(50);
        expect(
          await f.controller.receive(
            f.hookId,
            key,
            monitoringDigest("resolved"),
            monitoringSignals({
              title: "Owned resolved",
              fingerprint: "ignored",
              status: "resolved",
            }),
          ),
        ).toMatchObject({ accepted: 0, duplicates: 0, ignored: 1 });

        await f.database.client`UPDATE kabiro.monitoring_incident SET state='prepared'
          WHERE hook_id=${f.hookId} AND fingerprint=${monitoringSignals({ fingerprint: "request-1" })[0]?.fingerprint ?? ""}`;
        expect(await receive(["after-settlement"])).toMatchObject({ accepted: 1 });
        expect(await count()).toBe(51);

        // Exhaust the current window, then advance past the 1-minute window to confirm clean reset.
        while (rateLimiter.consume(f.hookId)) {
          // Drain remaining tokens in the current window.
        }
        expect(await receive(["request-0"])).toMatchObject({ limited: true });
        clock += MONITORING_RATE_LIMIT_WINDOW_MS + 1;
        expect(await receive(["request-0"])).toMatchObject({ limited: false, duplicates: 1 });
        expect(rateLimiter.snapshot(f.hookId)).toMatchObject({ count: 1, current: true });
      },
    );
  });
});

describe("monitoring worker", () => {
  test("Inputs prepare one unapproved Ticket without dev authority, deduplicate webhooks and never delegate auto-merge", async () => {
    await withMonitoring(async ({ f, makeWorker }) => {
      let calls = 0;
      await f.addSource("personal");
      await f.database
        .client`INSERT INTO kabiro.project_membership(project_id,user_id,role,manage_project,updated_by) VALUES(${f.projectId},${f.userId},'product-contributor',true,${f.userId})`;
      await f.database
        .client`UPDATE kabiro.account_access SET administrator_since=NULL WHERE user_id=${f.userId}`;
      const saved = await f.controller.save(f.projectId, f.userId, {
        id: crypto.randomUUID(),
        commandId: crypto.randomUUID(),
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
            body: JSON.stringify({
              id: "feedback-42",
              title: "Invoice feedback",
              body: "Exports",
            }),
          }),
        );
      expect((await send())?.status).toBe(202);
      await worker.project(f.projectId);
      expect((await send())?.status).toBe(202);
      await worker.project(f.projectId);
      expect(calls).toBe(1);
      const view = await f.controller.view(f.projectId, f.userId);
      expect(view).toMatchObject({ canManage: true });
      expect(view.incidents[0]).toMatchObject({ state: "prepared", occurrences: 2 });
      const tid = must(must(view.incidents[0]).ticketId);
      expect(
        await f.database
          .client`SELECT id FROM kabiro.ticket WHERE id=${tid} AND approved_requirement_revision_id IS NOT NULL`,
      ).toHaveLength(0);
    });
  });

  test("Input policies freeze shared sources, exclude personal sources and enforce optimistic version updates", async () => {
    await withMonitoring(async ({ f }) => {
      const second = await f.addSource("project");
      const personal = await f.addSource("personal");
      const hookId = crypto.randomUUID();
      const explicit = await f.controller.save(f.projectId, f.userId, {
        id: hookId,
        commandId: crypto.randomUUID(),
        expectedVersion: 0,
        name: "Two sources",
        enabled: true,
        connectionIds: [f.source.id, second.id],
      });
      // Stale version fails on update and rotate; rotate disables hook and returns a fresh URL.
      await expect(
        f.controller.save(f.projectId, f.userId, {
          id: hookId,
          commandId: crypto.randomUUID(),
          expectedVersion: 0,
          name: "Stale update",
          enabled: true,
        }),
      ).rejects.toThrow("changed");
      await expect(
        f.controller.save(f.projectId, f.userId, {
          id: crypto.randomUUID(),
          commandId: crypto.randomUUID(),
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
              body: JSON.stringify({ title: "Feedback", id: crypto.randomUUID() }),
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
        commandId: crypto.randomUUID(),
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

  test("Monitoring diagnosis ignores personal overrides, prepares an unapproved Ticket for human review and blocks queued work on disable", async () => {
    await withMonitoring(async ({ f, makeWorker }) => {
      const settings = createModelSettingsController(f.database);
      const skills = createSkillController(f.database);
      let diagnoses = 0;
      await settings.setPersonal(f.projectId, f.userId, {
        version: 0,
        planningModelId: "owned-personal-model",
        buildModelId: "owned-personal-model",
      });
      const privSkill = { libraryId: crypto.randomUUID(), revisionId: crypto.randomUUID() };
      await skills.library.save(
        {
          ...privSkill,
          expectedRevision: 0,
          scope: "personal",
          content: {
            key: "personal-guidance",
            name: "Private guidance",
            description: "Private",
            instructions: "Must not reach background monitoring.",
            roles: ["planning"],
            references: [],
          },
        },
        f.userId,
      );
      await skills.chooseLibrary(
        {
          libraryId: privSkill.libraryId,
          scope: "personal",
          projectId: f.projectId,
          role: "planning",
          state: "enable",
        },
        f.userId,
        f.projectId,
      );
      const incidentId = await f.receive();
      const prepare: typeof clarifyProjectInput = async (input) => {
        diagnoses++;
        expect(input.modelId).toBe("owned-shared-model");
        expect(input.assignments[0]?.connectionId).toBe(f.source.id);
        expect(input.skillAssignment.revisionIds).not.toContain(privSkill.revisionId);
        await input.authorize();
        await input.usage.begin();
        await input.usage.settle("completed");
        return diagnosis;
      };
      const worker = makeWorker(
        { prepare },
        "Monitoring must prepare Tickets for human review, never auto-commission or auto-merge",
      );
      await worker.project(f.projectId);
      await worker.project(f.projectId);
      expect(diagnoses).toBe(1);
      const [prepared] = await f.database.client<
        { state: string; ticketId: string | null }[]
      >`SELECT state,ticket_id AS "ticketId" FROM kabiro.monitoring_incident WHERE id=${incidentId}`;
      expect(prepared?.state).toBe("prepared");
      const tid = must(prepared?.ticketId ?? undefined);
      expect(
        await f.database
          .client`SELECT id FROM kabiro.ticket WHERE id=${tid} AND approved_requirement_revision_id IS NOT NULL`,
      ).toHaveLength(0);
      expect(await f.database.client`SELECT id FROM kabiro.change`).toHaveLength(0);
      expect(await f.database.client`SELECT id FROM kabiro.agent_turn`).toHaveLength(0);

      // Disabling the hook blocks queued work without running inference or creating a Ticket.
      const secondIncident = await f.receive("second-defect");
      await f.controller.change(f.projectId, f.hookId, f.userId, "disable", {
        commandId: crypto.randomUUID(),
        expectedVersion: 1,
      });
      await worker.project(f.projectId);
      expect(diagnoses).toBe(1);
      const [blocked] = await f.database.client<
        { state: string; ticketId: string | null }[]
      >`SELECT state,ticket_id AS "ticketId" FROM kabiro.monitoring_incident WHERE id=${secondIncident}`;
      expect(blocked).toEqual({ state: "blocked", ticketId: null });
    });
  });

  test("Monitoring settles insufficient and expired diagnoses safely", async () => {
    await withMonitoring(async ({ f, makeWorker }) => {
      let calls = 0;
      const worker = makeWorker(
        {
          prepare: async () => {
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
        "Non-fix must not trigger side effects",
      );
      await f.receive("missing-context");
      await worker.project(f.projectId);
      expect((await f.controller.view(f.projectId, f.userId)).incidents[0]?.state).toBe(
        "insufficient-context",
      );
      const interrupted = await f.receive("interrupted-diagnosis");
      await f.database
        .client`UPDATE kabiro.monitoring_incident SET state='diagnosing',owner_token=${crypto.randomUUID()},owner_expires_at=now()-interval '1 second',started_at=now()-interval '3 minutes' WHERE id=${interrupted}`;
      await worker.sweep();
      const [inc] = await f.database.client<
        { state: string; ticketId: string | null }[]
      >`SELECT state,ticket_id AS "ticketId" FROM kabiro.monitoring_incident WHERE id=${interrupted}`;
      expect(inc).toEqual({ state: "uncertain", ticketId: null });
      expect(calls).toBe(1);
    });
  }, 60_000);

  test.each(["credential-epoch", "source-policy", "hook-delegation", "owner-token"] as const)(
    "Monitoring rechecks %s before observations and publishing a diagnosis",
    async (rev) => {
      await withMonitoring(async ({ f, makeWorker }) => {
        const newerOwner = crypto.randomUUID();
        const incId = await f.receive(`revoked-${rev}`);
        const worker = makeWorker(
          {
            prepare: async (input) => {
              await input.authorize();
              await input.observe({
                kind: "code",
                digest: "c".repeat(64),
                path: "src/invoice.ts",
                commitSha: codeCommit,
              });
              if (rev === "credential-epoch")
                await f.database
                  .client`UPDATE kabiro.library_item SET credential_epoch=${crypto.randomUUID()} WHERE kind='mcp' AND id=${f.source.id}`;
              else if (rev === "source-policy")
                await f.database
                  .client`UPDATE kabiro.library_item SET connection_version=connection_version+1 WHERE kind='mcp' AND id=${f.source.id}`;
              else if (rev === "hook-delegation")
                await f.controller.change(f.projectId, f.hookId, f.userId, "disable", {
                  commandId: crypto.randomUUID(),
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
          "Revoked diagnosis cannot create a Ticket",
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
          prepare: async (input) => {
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
});
