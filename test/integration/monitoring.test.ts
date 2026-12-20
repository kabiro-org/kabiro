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
import {
  seedDeveloper,
  seedMember,
  seedProjectGraph,
  seedUser,
  type TestDb,
  uid,
  withEnv,
  withOwnedResource,
  withTestDb,
} from "../fixtures/integration-helpers";
import { eventually } from "../fixtures/kabiro-process";
import { monitoringFixture } from "../fixtures/monitoring";
import { fixtureValue } from "../fixtures/value";

const must = <T>(v: T | undefined, label = "fixture") => fixtureValue(v, label);
const deny = (msg: string) => async () => {
  throw new Error(msg);
};
const withDb = <T>(run: (db: TestDb) => Promise<T>) => withTestDb((db) => run(db));

const diagnosis = {
  outcome: "fix" as const,
  explanation: "The source dereferences an absent invoice.",
  title: "Handle an absent invoice",
  requirements: {
    summary: "Return the existing not-found result for absent invoices.",
    acceptanceCriteria: ["An absent invoice no longer throws.", "Existing invoices still work."],
    nonGoals: ["No infrastructure, dependency or access-policy changes."],
  },
  code: [{ path: "src/invoice.ts", commitSha: "a".repeat(40) }],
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

const incidentState = async (db: TestDb, id: string) =>
  (
    await db.client<{ state: string; ticketId: string | null }[]>`
      SELECT state, ticket_id AS "ticketId" FROM kabiro.monitoring_incident WHERE id=${id}`
  )[0];

const postJson = (
  routes: ReturnType<typeof createMonitoringRoutes>,
  url: string,
  body: unknown,
  extra: RequestInit = {},
) =>
  routes.intake(
    new Request(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      ...extra,
    }),
  );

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
            const fail = deny(msg);
            const w = createMonitoringWorker(f.database, {
              mcp: f.mcp,
              code: { codePaths: fail, code: fail },
              signingKey: "owned-worker-key",
              ...over,
            });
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

describe("monitoring", () => {
  test("sweeps reach the tail and wrap to new arrivals while the first fifty projects stay busy", async () => {
    const finish = Promise.withResolvers<void>();
    await withEnv(
      {
        KABIRO_PROJECT_AGENT_MODEL: "owned-sweep-model",
        KABIRO_PLANNING_MODEL_BASE_URL: "http://127.0.0.1:1/v1",
        KABIRO_PLANNING_MODEL_API_KEY: "owned-unused-key",
      },
      () =>
        withDb(async (database) => {
          const userId = uid();
          const mcp = createMCPConnections(
            database,
            { configured: false, read: async () => undefined, put: deny("No credentials") },
            "https://kabiro.example",
          );
          const starts: string[] = [];
          const fail = deny("No source reads");
          const worker = createMonitoringWorker(database, {
            mcp,
            code: { codePaths: fail, code: fail },
            signingKey: "owned-sweep-key",
            prepare: async (input) => {
              starts.push(input.projectId);
              await finish.promise;
              return {
                outcome: "insufficient-context",
                explanation: "Controlled.",
                title: "Sweep",
                requirements: null,
                code: [],
              };
            },
          });
          const seedBatch = async (ordinals: number[]) => {
            const ids = ordinals.map(
              (o) => `10000000-0000-4000-8000-${String(o).padStart(12, "0")}`,
            );
            const slugs = ordinals.map((o) => `owned-sweep-${o}`);
            const hookIds = ordinals.map(() => uid());
            const digests = [monitoringDigest("1"), monitoringDigest("2")];
            await database.client.begin(async (sql) => {
              await sql`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
                SELECT id,slug,'Sweep','https://forge.example/owned/sweep.git','main','.kabiro/actor-template.json',${userId}
                FROM unnest(${ids}::uuid[],${slugs}::text[]) AS t(id,slug)`;
              await sql`INSERT INTO kabiro.monitoring_hook(id,project_id,name,secret_digest,delegated_by)
                SELECT hook_id,project_id,'Sweep','owned',${userId}
                FROM unnest(${hookIds}::uuid[],${ids}::uuid[]) AS t(hook_id,project_id)`;
              await sql`INSERT INTO kabiro.monitoring_incident(id,hook_id,project_id,fingerprint,title,state,context)
                SELECT gen_random_uuid(),t.hook_id,t.project_id,fp,'Sweep','queued','Context'
                FROM unnest(${hookIds}::uuid[],${ids}::uuid[]) AS t(hook_id,project_id)
                CROSS JOIN unnest(${digests}::text[]) AS fp`;
            });
            return ids;
          };
          try {
            await seedUser(database.client, { id: userId, name: "Sweep manager", admin: true });
            const initial = await seedBatch(Array.from({ length: 52 }, (_, i) => (i + 1) * 10));
            await worker.sweep();
            await eventually(
              async () => starts.length,
              (n) => n === 50,
              "Expected 50 projects",
            );
            expect([...starts].sort()).toEqual(initial.slice(0, 50));
            const arrivals = await seedBatch([15, 550]);
            await worker.sweep();
            await eventually(
              async () => starts.length,
              (n) => n === 54,
              "Expected tail + arrivals",
            );
            expect([...starts].sort()).toEqual([...initial, ...arrivals].sort());
            await worker.sweep();
            expect(starts).toHaveLength(54);
            const [counts] = await database.client<{ diagnosing: number; queued: number }[]>`
              SELECT count(*) FILTER (WHERE state='diagnosing')::int AS diagnosing,count(*) FILTER (WHERE state='queued')::int AS queued FROM kabiro.monitoring_incident`;
            expect(counts).toEqual({ diagnosing: 54, queued: 54 });
          } finally {
            finish.resolve();
            await worker.close();
          }
        }),
    );
  }, 15_000);

  test("webhooks bind shared sources, deduplicate occurrences, enforce rate limits, and fence delegation", async () => {
    await withDb(async (database) => {
      const [manager, contributor, project, foreign, connection, revision, hook] = Array.from(
        { length: 7 },
        uid,
      ) as [string, string, string, string, string, string, string];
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
      const alert = {
        title: "Application exception",
        fingerprint: "owned-defect",
        projectId: foreign,
        context: { stack: "src/invoice.ts:17", token: "must-not-persist" },
      };
      await seedUser(database.client, { id: manager, name: "Monitoring account", admin: true });
      for (const id of [project, foreign])
        await seedProjectGraph(database.client, {
          existingUserId: manager,
          projectId: id,
          projectSlug: `monitoring-${id}`,
          projectName: "Monitoring Project",
          repositoryUrl: "https://example.invalid/owned.git",
          membership: false,
        });
      await seedDeveloper(database.client, project, manager, {
        id: contributor,
        name: "Contributor",
        role: "product-contributor",
        manageProject: true,
      });
      await database.client`INSERT INTO kabiro.library_item(
          id,kind,scope,project_id,latest_revision,current_revision_id,current_content,
          current_content_digest,current_created_by,connection_revision_id,connection_state,connection_version,
          tools,allowed_tools,authorized_by)
        VALUES(${connection},'mcp','project',${project},1,${revision},
          ${JSON.stringify({ name: "Owned source", description: "Read", provider: "custom", endpoint: "https://source.example/mcp", authentication: "none", roles: ["planning", "build"] })}::text::jsonb,
          ${"a".repeat(64)},${manager},${revision},'ready',2,
          ${JSON.stringify([{ name: "read_issue", description: "Read", inputSchema: { type: "object" }, readOnlyHint: true }])}::text::jsonb,
          ${JSON.stringify(["read_issue"])}::text::jsonb,${manager})`;

      const input = {
        id: hook,
        commandId: uid(),
        expectedVersion: 0,
        name: "Alerts",
        connectionIds: [connection],
        enabled: true,
      };
      await expect(controller.save(foreign, manager, input)).rejects.toThrow("another Project");
      const url = must((await controller.save(project, manager, input)).url ?? undefined, "url");
      expect(url).toMatch(/^https:\/\/kabiro.example\/hooks\/inputs\//);
      expect(
        await postJson(routes, url.replace("/hooks/inputs/", "/hooks/monitoring/"), {
          title: "Legacy",
          status: "resolved",
        }),
      ).toBeUndefined();
      await expect(controller.save(project, manager, input)).rejects.toMatchObject({
        code: "conflict",
      });
      await expect(
        controller.save(project, manager, { ...input, name: "Changed" }),
      ).rejects.toMatchObject({ code: "conflict" });

      const key = must(url.split("/").at(-1), "key");
      expect((await postJson(routes, url.replace(key, "x".repeat(43)), alert))?.status).toBe(404);
      expect(
        (
          await postJson(routes, url, alert, {
            headers: { origin: "https://foreign.example", "content-type": "application/json" },
          })
        )?.status,
      ).toBe(404);
      for (const r of await Promise.all(
        Array.from({ length: 8 }, () => postJson(routes, url, alert)),
      ))
        expect(r?.status).toBe(202);
      expect((await controller.view(project, manager)).incidents[0]?.occurrences).toBe(8);
      expect(woken).toEqual([project]);
      expect((await controller.view(foreign, manager)).incidents).toEqual([]);
      const [incident] = await database.client<
        { id: string; context: string; projectId: string }[]
      >`
        SELECT id,context,project_id AS "projectId" FROM kabiro.monitoring_incident WHERE hook_id=${hook}`;
      const incidentId = must(incident, "incident").id;
      expect(incident?.context).not.toContain("must-not-persist");
      expect(incident?.projectId).toBe(project);
      expect((await controller.authorize(incidentId)).assignments[0]?.connectionId).toBe(
        connection,
      );
      expect(
        (await postJson(routes, url, { ...alert, status: "resolved", fingerprint: "resolved" }))
          ?.status,
      ).toBe(202);
      expect((await postJson(routes, url, []))?.status).toBe(400);
      expect((await postJson(routes, url, alert, { body: "{" }))?.status).toBe(400);
      expect(
        (await postJson(routes, url, alert, { body: "x".repeat(128 * 1024 + 1) }))?.status,
      ).toBe(409);

      for (
        let i = rateLimiter.snapshot(hook)?.count ?? 0;
        i < MONITORING_RATE_LIMIT_MAX_REQUESTS - 1;
        i++
      )
        expect(rateLimiter.consume(hook)).toBe(true);
      expect((await postJson(routes, url, alert))?.status).toBe(202);
      const limited = await postJson(routes, url, alert);
      expect(limited?.status).toBe(429);
      expect(limited?.headers.get("retry-after")).toBe("60");

      const rotatedUrl = must(
        (
          await controller.change(project, hook, manager, "rotate", {
            commandId: uid(),
            expectedVersion: 1,
          })
        ).url ?? undefined,
        "rotated",
      );
      expect(rotatedUrl).not.toBe(url);
      await expect(controller.authorize(incidentId)).rejects.toThrow("disabled");
      expect((await postJson(routes, url, alert))?.status).toBe(404);
      expect((await postJson(routes, rotatedUrl, alert))?.status).toBe(404);

      await controller.save(project, manager, { ...input, commandId: uid(), expectedVersion: 2 });
      controller.resetRateLimit(hook);
      expect((await postJson(routes, rotatedUrl, alert))?.status).toBe(202);
      const view = await controller.view(project, manager);
      expect(view.incidents[0]?.occurrences).toBe(10);
      expect(view.hooks[0]?.lastReceivedAt).toBeTruthy();
      const [stored] = await database.client<{ data: string }[]>`
        SELECT row_to_json(hook)::text AS data FROM kabiro.monitoring_hook hook WHERE id=${hook}`;
      expect(stored?.data).not.toContain(key);
      expect(stored?.data).not.toContain(rotatedUrl.split("/").at(-1));
      expect(
        (await postJson(routes, rotatedUrl, { ...alert, fingerprint: "second-defect" }))?.status,
      ).toBe(202);
      const newest = must((await controller.view(project, manager)).incidents[0], "newest");
      await database.client`UPDATE kabiro.library_item SET connection_state='revoked' WHERE id=${connection}`;
      await expect(controller.authorize(newest.id)).rejects.toThrow("Reconnect");
      expect(await controller.view(project, contributor)).toMatchObject({ canManage: true });
      await controller.change(project, hook, contributor, "disable", {
        commandId: uid(),
        expectedVersion: 3,
      });
      expect((await controller.view(project, contributor)).hooks[0]?.enabled).toBe(false);
    });
  }, 30_000);

  test("intake serializes the fifty-unsettled bound, rolls back overflow, and resets rate-limit windows", async () => {
    let clock = 1_700_000_000_000;
    const rateLimiter = createMonitoringRateLimiter({ now: () => clock });
    await withOwnedResource(
      () => monitoringFixture({ rateLimiter }),
      async (f) => {
        const key = must(f.url.split("/").at(-1), "key");
        const receive = (fps: string[]) =>
          f.controller.receive(
            f.hookId,
            key,
            fps.flatMap((fp) => monitoringSignals({ title: "Bounded", fingerprint: fp })),
          );
        const count = async () =>
          (
            await f.database.client<
              { count: number }[]
            >`SELECT count(*)::int AS count FROM kabiro.monitoring_incident WHERE hook_id=${f.hookId}`
          )[0]?.count;
        expect(await receive(Array.from({ length: 49 }, (_, i) => `request-${i}`))).toMatchObject({
          accepted: 49,
        });
        await f.database
          .client`UPDATE kabiro.monitoring_incident SET state='diagnosing' WHERE hook_id=${f.hookId} AND fingerprint=${monitoringSignals({ fingerprint: "request-0" })[0]?.fingerprint ?? ""}`;
        await expect(receive(["overflow-first", "overflow-second"])).rejects.toThrow(
          "50 unsettled",
        );
        expect(await count()).toBe(49);

        const competing = await Promise.allSettled([receive(["last-a"]), receive(["last-b"])]);
        expect(competing.filter((r) => r.status === "fulfilled")).toHaveLength(1);
        expect(competing.filter((r) => r.status === "rejected")).toHaveLength(1);
        expect(await count()).toBe(50);
        expect(await receive(["request-0"])).toMatchObject({ accepted: 0, duplicates: 1 });
        expect(
          await f.controller.receive(
            f.hookId,
            key,
            monitoringSignals({ title: "Resolved", fingerprint: "ignored", status: "resolved" }),
          ),
        ).toMatchObject({ accepted: 0, duplicates: 0, ignored: 1 });

        await f.database
          .client`UPDATE kabiro.monitoring_incident SET state='prepared' WHERE hook_id=${f.hookId} AND fingerprint=${monitoringSignals({ fingerprint: "request-1" })[0]?.fingerprint ?? ""}`;
        expect(await receive(["after-settlement"])).toMatchObject({ accepted: 1 });
        expect(await count()).toBe(51);

        while (rateLimiter.consume(f.hookId)) {}
        expect(await receive(["request-0"])).toMatchObject({ limited: true });
        clock += MONITORING_RATE_LIMIT_WINDOW_MS + 1;
        expect(await receive(["request-0"])).toMatchObject({ limited: false, duplicates: 1 });
        expect(rateLimiter.snapshot(f.hookId)).toMatchObject({ count: 1, current: true });
      },
    );
  }, 30_000);

  test("diagnosis ignores personal overrides, prepares unapproved Tickets, settles edge cases, and freezes shared sources", async () => {
    await withMonitoring(async ({ f, makeWorker }) => {
      // 1. Personal model/skill overrides are ignored; diagnosis prepares unapproved Ticket and settles insufficient/expired/disabled cases.
      await createModelSettingsController(f.database).setPersonal(f.projectId, f.userId, {
        version: 0,
        planningModelId: "owned-personal-model",
        buildModelId: "owned-personal-model",
      });
      const skills = createSkillController(f.database);
      const privSkill = { libraryId: uid(), revisionId: uid() };
      await skills.library.save(
        {
          ...privSkill,
          expectedRevision: 0,
          scope: "personal",
          content: {
            key: "personal-guidance",
            name: "Private",
            description: "Private",
            instructions: "No background.",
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

      let diagnoses = 0;
      const incidentId = await f.receive();
      const worker = makeWorker(
        {
          prepare: async (input) => {
            diagnoses++;
            expect([
              input.modelId,
              input.assignments[0]?.connectionId,
              input.skillAssignment.revisionIds.includes(privSkill.revisionId),
            ]).toEqual(["owned-shared-model", f.source.id, false]);
            await input.authorize();
            await input.usage.begin();
            await input.usage.settle("completed");
            return diagnoses === 1
              ? diagnosis
              : {
                  ...diagnosis,
                  outcome: "insufficient-context",
                  explanation: "None.",
                  requirements: null,
                  code: [],
                };
          },
        },
        "Monitoring must never auto-commission or auto-merge",
      );
      await worker.project(f.projectId);
      await worker.project(f.projectId);
      const prepared = await incidentState(f.database, incidentId);
      expect([
        diagnoses,
        prepared?.state,
        (
          await f.database
            .client`SELECT id FROM kabiro.ticket WHERE id=${must(prepared?.ticketId ?? undefined)} AND approved_requirement_revision_id IS NOT NULL`
        ).length,
        (await f.database.client`SELECT id FROM kabiro.change`).length,
        (await f.database.client`SELECT id FROM kabiro.agent_turn`).length,
      ]).toEqual([1, "prepared", 0, 0, 0]);

      const missingId = await f.receive("missing-context");
      await worker.project(f.projectId);
      expect((await incidentState(f.database, missingId))?.state).toBe("insufficient-context");
      const interrupted = await f.receive("interrupted-diagnosis");
      await f.database
        .client`UPDATE kabiro.monitoring_incident SET state='diagnosing',started_at=now()-interval '11 minutes' WHERE id=${interrupted}`;
      await worker.sweep();
      expect([await incidentState(f.database, interrupted), diagnoses]).toEqual([
        { state: "blocked", ticketId: null },
        2,
      ]);

      const secondIncident = await f.receive("second-defect");
      await f.controller.change(f.projectId, f.hookId, f.userId, "disable", {
        commandId: uid(),
        expectedVersion: 1,
      });
      await worker.project(f.projectId);
      expect([diagnoses, await incidentState(f.database, secondIncident)]).toEqual([
        2,
        { state: "blocked", ticketId: null },
      ]);

      // 2. Explicit shared sources freeze, personal sources are refused, and product-contributor prepares unapproved Tickets.
      const [second, personal] = [await f.addSource("project"), await f.addSource("personal")];
      const hookId = uid();
      const explicit = await f.controller.save(f.projectId, f.userId, {
        id: hookId,
        commandId: uid(),
        expectedVersion: 0,
        name: "Two sources",
        enabled: true,
        connectionIds: [f.source.id, second.id],
      });
      await expect(
        f.controller.save(f.projectId, f.userId, {
          id: hookId,
          commandId: uid(),
          expectedVersion: 0,
          name: "Stale",
          enabled: true,
        }),
      ).rejects.toThrow("changed");
      await expect(
        f.controller.save(f.projectId, f.userId, {
          id: uid(),
          commandId: uid(),
          expectedVersion: 0,
          name: "Private",
          enabled: true,
          connectionIds: [personal.id],
        }),
      ).rejects.toThrow("never personal");
      expect(
        (await postJson(f.routes, must(explicit.url), { title: "Feedback", id: uid() }))?.status,
      ).toBe(202);
      const inc = must((await f.controller.view(f.projectId, f.userId)).incidents[0]);
      expect((await f.controller.authorize(inc.id)).assignments.map((a) => a.connectionId)).toEqual(
        [f.source.id, second.id],
      );
      await f.database
        .client`UPDATE kabiro.library_item SET connection_state='revoked' WHERE id=${second.id}`;
      await expect(f.controller.authorize(inc.id)).rejects.toThrow("Reconnect");
      const rotated = await f.controller.change(f.projectId, hookId, f.userId, "rotate", {
        commandId: uid(),
        expectedVersion: 1,
      });
      expect(rotated.url).not.toBe(explicit.url);
      expect(
        (await f.controller.view(f.projectId, f.userId)).hooks.find((h) => h.id === hookId),
      ).toMatchObject({ enabled: false, version: 2 });
      await f.database.client`DELETE FROM kabiro.monitoring_incident WHERE id=${inc.id}`;

      let feedbackCalls = 0;
      await seedMember(f.database.client, f.projectId, f.userId, {
        role: "product-contributor",
        manageProject: true,
      });
      await f.database.client`UPDATE auth."user" SET administrator_since=NULL WHERE id=${f.userId}`;
      const feedbackHook = await f.controller.save(f.projectId, f.userId, {
        id: uid(),
        commandId: uid(),
        expectedVersion: 0,
        name: "Product feedback",
        instructions: "Prepare actionable product feedback.",
        enabled: true,
      });
      const prepare: typeof clarifyProjectInput = async (input) => {
        feedbackCalls++;
        expect([input.modelId, input.assignments, input.skillAssignment.codeAccess]).toEqual([
          "owned-shared-model",
          [],
          false,
        ]);
        await input.authorize();
        await input.usage.begin();
        await input.usage.settle("completed");
        return { ...diagnosis, outcome: "ticket", code: [] };
      };
      const fbWorker = makeWorker({ prepare }, "Input must not access code or deliver");
      const send = () =>
        postJson(f.routes, must(feedbackHook.url), {
          id: "feedback-42",
          title: "Invoice feedback",
          body: "Exports",
        });
      expect((await send())?.status).toBe(202);
      await fbWorker.project(f.projectId);
      expect((await send())?.status).toBe(202);
      await fbWorker.project(f.projectId);
      const view = await f.controller.view(f.projectId, f.userId);
      const feedbackInc = must(view.incidents[0]);
      expect([
        feedbackCalls,
        view.canManage,
        feedbackInc.state,
        feedbackInc.occurrences,
        (
          await f.database
            .client`SELECT id FROM kabiro.ticket WHERE id=${must(feedbackInc.ticketId)} AND approved_requirement_revision_id IS NOT NULL`
        ).length,
      ]).toEqual([1, true, "prepared", 2, 0]);
    });
  }, 60_000);

  test.each([
    "source-revoked",
    "source-tools-removed",
    "hook-delegation",
    "diagnosis-expired",
  ] as const)(
    "rechecks %s before publishing a diagnosis",
    async (rev) => {
      await withMonitoring(async ({ f, makeWorker }) => {
        const incId = await f.receive(`revoked-${rev}`);
        const worker = makeWorker(
          {
            prepare: async (input) => {
              await input.authorize();
              if (rev === "source-revoked")
                await f.database
                  .client`UPDATE kabiro.library_item SET connection_state='revoked' WHERE id=${f.source.id}`;
              else if (rev === "source-tools-removed")
                await f.database
                  .client`UPDATE kabiro.library_item SET allowed_tools='[]'::jsonb WHERE id=${f.source.id}`;
              else if (rev === "hook-delegation")
                await f.controller.change(f.projectId, f.hookId, f.userId, "disable", {
                  commandId: uid(),
                  expectedVersion: 1,
                });
              else {
                await f.database
                  .client`UPDATE kabiro.monitoring_incident SET started_at=now()-interval '11 minutes' WHERE id=${incId}`;
                await worker.sweep();
              }
              return diagnosis;
            },
          },
          "Revoked diagnosis cannot create a Ticket",
        );
        await worker.project(f.projectId);
        expect(await incidentState(f.database, incId)).toMatchObject({
          state: "blocked",
          ticketId: null,
        });
        expect(await f.database.client`SELECT id FROM kabiro.ticket`).toHaveLength(0);
      });
    },
    30_000,
  );

  test("OTLP /v1/traces ingests error spans as incidents and merges observed service topology", async () => {
    await withMonitoring(async ({ f }) => {
      const response = await postJson(f.routes, `${f.url}/v1/traces`, {
        resourceSpans: [
          {
            resource: {
              attributes: [{ key: "service.name", value: { stringValue: "billing-api" } }],
            },
            scopeSpans: [
              {
                spans: [
                  {
                    traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
                    spanId: "00f067aa0ba902b7",
                    name: "POST /charges",
                    kind: 2,
                    status: { code: 2, message: "Stripe timeout on checkout" },
                    attributes: [
                      { key: "peer.service", value: { stringValue: "postgres" } },
                      { key: "http.route", value: { stringValue: "/charges" } },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      });
      expect(response?.status).toBe(200);
      const outcome = (await response?.json()) as {
        incidentsAccepted: number;
        servicesObserved: number;
      };
      expect(outcome.incidentsAccepted).toBe(1);
      expect(outcome.servicesObserved).toBeGreaterThanOrEqual(1);
      const [row] = await f.database.client<{ otel_topology: { services?: unknown[] } | null }[]>`
        SELECT otel_topology FROM kabiro.project WHERE id = ${f.projectId}`;
      expect((row?.otel_topology?.services ?? []).length).toBeGreaterThanOrEqual(1);
      const incidents = await f.database.client<{ title: string }[]>`
        SELECT title FROM kabiro.monitoring_incident WHERE project_id = ${f.projectId}`;
      expect(incidents).toHaveLength(1);
    });
  }, 30_000);

  test("shutdown aborts and joins an in-flight diagnosis", async () => {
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
