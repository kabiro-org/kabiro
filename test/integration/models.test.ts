import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { ticket, workspace, workspaceCodingSession } from "#db/schema";
import { codingAdmissionInput } from "#domain/agent-execution";
import { runtimeModelToken } from "#domain/runtime";
import { activeRuns } from "../../apps/kabiro/src/agents/active-runs";
import { prepareBuildRun } from "../../apps/kabiro/src/agents/agent/prepare-run";
import {
  createModelsController,
  type StoredModelConnection,
} from "../../apps/kabiro/src/agents/models/controller";
import { createModelRelay } from "../../apps/kabiro/src/agents/models/relay";
import { maximumHTTPRequestBytes } from "../../apps/kabiro/src/platform/server/http";
import {
  pruneUsageOperations,
  recordRelayUsage,
  recordedModelUsage,
  usageMonthPeriodKey,
} from "../../apps/kabiro/src/platform/usage/journal";
import {
  createMemorySecrets,
  seedTicketWorkspace,
  seedUser,
  uid,
  withMockHttpServer,
  withTestDb,
} from "../fixtures/integration-helpers";

const buildModelID = process.env["KABIRO_AGENT_MODEL_ID"] ?? "kabiro-coding-model";

test(
  "model connections, scoped hierarchy, Build admission, and >4MB relay enforce authority, CAS, and bounds",
  () =>
    withTestDb(async (db) => {
      const owned = await seedTicketWorkspace(db);
      const manager = await seedUser(db.client, { name: "Mgr", admin: true });
      const outsider = await seedUser(db.client, { name: "Outsider" });
      const stored = new Map<string, StoredModelConnection>();
      let discovered = ["discovered-alpha", "discovered-beta"];

      // 1. Model connections enforce System Manager authority, secret masking, CAS, origin allowlist, and role binding.
      const ctrl = createModelsController(db, {
        secrets: createMemorySecrets(stored),
        allowedOrigins: [],
        discover: async () => discovered,
        environment: {
          planningModelId: "system-model",
          buildModelId: "system-model",
          models: ["system-model", "project-model", "personal-model"],
          baseURL: undefined,
          apiKey: undefined,
        },
      });
      const connectionID = uid();
      const base = {
        connectionID,
        version: 0,
        provider: "openai" as const,
        endpoint: null,
        apiKey: "secret-1",
      };
      await expect(ctrl.save(outsider, base)).rejects.toThrow("System Manager");
      const saved = await ctrl.save(manager, base);
      expect([saved.version, saved.configured, JSON.stringify(saved).includes("secret-1")]).toEqual(
        [1, true, false],
      );
      discovered = [];
      const next = { ...base, version: 1, apiKey: "secret-2" };
      const race = await Promise.allSettled([ctrl.save(manager, next), ctrl.save(manager, next)]);
      expect(race.map((v) => v.status).sort()).toEqual(["fulfilled", "rejected"]);
      await expect(
        ctrl.save(manager, {
          ...next,
          version: 2,
          endpoint: "https://bad.test/v1",
        }),
      ).rejects.toThrow("modelAllowedOrigins");

      const select = (role: "planning" | "build", modelId: string) =>
        ctrl.selectRole(manager, { connectionID, role, modelId }, new AbortController().signal);
      expect(await select("planning", "fast")).toEqual({
        role: "planning",
        active: { connectionID, modelId: "fast" },
      });
      expect(await select("build", "sol")).toEqual({
        role: "build",
        active: { connectionID, modelId: "sol" },
      });
      expect(await ctrl.get()).toMatchObject({
        planningModelId: "fast",
        buildModelId: "sol",
        source: "administrator",
      });
      await expect(
        ctrl.selectRole(
          manager,
          { connectionID: uid(), role: "build", modelId: "missing" },
          new AbortController().signal,
        ),
      ).rejects.toThrow("not found");

      // 2. Scoped project & personal model hierarchy + idempotent Build admission.
      await expect(
        ctrl.setProject(owned.projectID, owned.userID, {
          version: 0,
          planningModelId: "project-model",
          buildModelId: "project-model",
        }),
      ).rejects.toThrow("Manager");
      await db.client`UPDATE kabiro.project_membership SET manage_project=true WHERE project_id=${owned.projectID} AND user_id=${owned.userID}`;
      await ctrl.setProject(owned.projectID, owned.userID, {
        version: 0,
        planningModelId: "project-model",
        buildModelId: "project-model",
      });
      await expect(
        ctrl.setPersonal(owned.projectID, owned.userID, {
          version: 0,
          planningModelId: "personal-model",
          buildModelId: "unapproved-model",
        }),
      ).rejects.toThrow();
      await ctrl.setPersonal(owned.projectID, owned.userID, {
        version: 0,
        planningModelId: "personal-model",
        buildModelId: "personal-model",
      });
      const buildOpts = {
        model: (
          sql: Parameters<typeof ctrl.resolveRole>[1],
          ctx: Parameters<typeof ctrl.resolveRole>[2],
        ) => ctrl.resolveRole("build", sql, ctx),
      };
      const prepared = await prepareBuildRun(
        db,
        owned.changeID,
        owned.userID,
        { kind: "change-start" },
        buildOpts,
      );
      expect(prepared.run.modelId).toBe("personal-model");
      expect(prepared.run.modelConnection).toEqual({ connectionID });
      expect(prepared.run.codingReasoning).toBe("medium");
      const systemView = await ctrl.getForManager(manager);
      expect(systemView.settings.buildModelId).toBe("sol");
      expect(systemView.data.roles.find((r) => r.role === "build")?.active).toEqual({
        connectionID,
        modelId: "sol",
      });
      await expect(ctrl.getForManager(outsider)).rejects.toThrow("System Manager");

      // 3. Model relay enforces auth/size/stop bounds and streams >4MB media payloads.
      const relayedModels: string[] = [];
      await withMockHttpServer(
        async (req) => {
          expect(req.headers.get("authorization")).toBe("Bearer key");
          relayedModels.push(((await req.json()) as { model: string }).model);
          return new Response("data: ok\n\n", {
            headers: { "content-type": "text/event-stream", "x-secret-header": "never" },
          });
        },
        async ({ url }) => {
          prepared.run.attemptId = owned.attemptID;
          await db.db
            .update(workspace)
            .set({ actorUid: crypto.randomUUID() })
            .where(eq(workspace.id, owned.attemptID));
          await db.db
            .update(ticket)
            .set({
              codingAdmission: codingAdmissionInput.parse({
                ...prepared.run,
                modelConnection: undefined,
                bootstrap: false,
                userText: "Admitted Build",
              }),
            })
            .where(eq(ticket.id, owned.changeID));
          expect(activeRuns.start(prepared.run)).toBe(true);
          try {
            await expect(
              prepareBuildRun(
                db,
                owned.changeID,
                owned.userID,
                { kind: "change-start" },
                buildOpts,
              ),
            ).rejects.toThrow("already owns active Build work");
            const secret = "relay-secret";
            const relay = createModelRelay(db, secret, { baseURL: `${url}/v1`, apiKey: "key" });
            const req = (
              body: BodyInit = JSON.stringify({
                model: buildModelID,
                stream: true,
                reasoning: { effort: "medium" },
              }),
              token?: string,
            ) =>
              new Request("http://kabiro.invalid/internal/model", {
                method: "POST",
                headers: {
                  authorization: `Bearer ${token ?? runtimeModelToken(secret, owned.attemptID, 1)}`,
                  "x-opencode-session-id": prepared.run.sessionId ?? "",
                  "content-type": "application/json",
                },
                body,
              });
            expect(
              (await relay(req(undefined, "invalid"), owned.attemptID, "responses")).status,
            ).toBe(401);
            for (const facts of [
              { codingStoppedAt: null, deliveryError: null },
              { codingStoppedAt: new Date() },
              { deliveryError: "Earlier failure" },
              { headSha: "a".repeat(40) },
            ]) {
              await db.db.update(ticket).set(facts).where(eq(ticket.id, owned.changeID));
              const authorized = await relay(req(), owned.attemptID, "responses");
              expect(authorized.status).toBe(200);
              await authorized.text();
            }
            const big = req();
            big.headers.set("content-length", String(maximumHTTPRequestBytes + 1));
            expect((await relay(big, owned.attemptID, "responses")).status).toBe(413);
            const media = JSON.stringify({
              model: buildModelID,
              stream: true,
              reasoning: { effort: "medium" },
              input: [
                {
                  role: "user",
                  content: [
                    {
                      type: "input_image",
                      image_url: `data:image/jpeg;base64,${Buffer.alloc(3_200_000, 0xab).toString("base64")}`,
                    },
                  ],
                },
              ],
            });
            const ok = await relay(req(media), owned.attemptID, "responses");
            expect([ok.status, ok.headers.get("x-secret-header")]).toEqual([200, null]);
            activeRuns.finish(prepared.run.id);
            await db.db
              .update(ticket)
              .set({ codingAdmission: null })
              .where(eq(ticket.id, owned.changeID));
            expect((await relay(req(), owned.attemptID, "responses")).status).toBe(403);
            const personalID = uid();
            await db.db.insert(workspace).values({
              id: personalID,
              projectId: owned.projectID,
              kind: "personal",
              ownerUserId: owned.userID,
              atespace: "personal-relay",
              branch: "main",
              revision: "a".repeat(40),
              actorName: "personal-relay",
              actorUid: uid(),
              createdBy: owned.userID,
            });
            const first = {
              id: uid(),
              workspaceId: personalID,
              opencodeSessionId: "ses_personal_one",
              admission: {
                id: uid(),
                commandId: uid(),
                kind: "build" as const,
                userId: owned.userID,
                modelId: "personal-one",
                skillRevisionIds: [],
              },
            };
            const second = {
              ...first,
              id: uid(),
              opencodeSessionId: "ses_personal_two",
              admission: { ...first.admission, id: uid(), modelId: "personal-two" },
            };
            await db.db.insert(workspaceCodingSession).values([first, second]);
            for (const session of [first, second]) {
              const request = new Request("http://kabiro.invalid/internal/model", {
                method: "POST",
                headers: {
                  authorization: `Bearer ${runtimeModelToken(secret, personalID, 1)}`,
                  "x-opencode-session-id": session.opencodeSessionId,
                  "content-type": "application/json",
                },
                body: JSON.stringify({ model: "wrong-model", stream: true }),
              });
              const result = await relay(request, personalID, "responses");
              expect(result.status).toBe(200);
              await result.text();
            }
            expect(relayedModels.slice(-2)).toEqual(["personal-one", "personal-two"]);
            await db.db
              .update(workspace)
              .set({ actorUid: null })
              .where(eq(workspace.id, personalID));
            const revoked = await relay(
              new Request("http://kabiro.invalid/internal/model", {
                method: "POST",
                headers: {
                  authorization: `Bearer ${runtimeModelToken(secret, personalID, 1)}`,
                  "x-opencode-session-id": first.opencodeSessionId,
                  "content-type": "application/json",
                },
                body: JSON.stringify({ model: "wrong-model", stream: true }),
              }),
              personalID,
              "responses",
            );
            expect(revoked.status).toBe(403);
          } finally {
            activeRuns.finish(prepared.run.id);
            activeRuns.clearProject(owned.projectID);
          }
        },
      );
    }),
  45_000,
);

test(
  "usage accounting handles 64 concurrent writes without 40001 loss and prunes expired run buckets while retaining monthly totals",
  () =>
    withTestDb(async (db) => {
      const sql = db.client;
      const owned = await seedTicketWorkspace(db);
      const now = new Date();
      const monthKey = usageMonthPeriodKey("UTC", now);

      // 1. 64 concurrent same-project relay writes succeed with exact aggregate total (zero 40001 failures).
      const writes = await Promise.allSettled(
        Array.from({ length: 64 }, (_, i) =>
          recordRelayUsage(
            db,
            {
              id: uid(),
              projectID: owned.projectID,
              ticketID: owned.ticketID,
              runID: `burst-run-${i}`,
              userID: owned.userID,
              purpose: "coding",
              provider: "openai",
              model: "gpt-4o",
              createdAt: now,
            },
            { input: 3, output: 2, cacheRead: 0 },
          ),
        ),
      );
      expect(writes.filter((w) => w.status === "fulfilled")).toHaveLength(64);
      const [projectBucket] =
        await sql`SELECT tokens::text AS tokens FROM kabiro.usage_period_total WHERE scope_key=${`project:${owned.projectID}`} AND period_key=${monthKey}`;
      expect(projectBucket?.["tokens"]).toBe(String(64 * 5));

      // 2. Concurrent upserts on the same operation ID never double-count: GREATEST(10,20)+GREATEST(5,10) = 30, not 45.
      const opId = uid();
      const opBase = {
        id: opId,
        projectID: owned.projectID,
        ticketID: owned.ticketID,
        runID: "concurrent-op-run",
        userID: owned.userID,
        purpose: "coding" as const,
        provider: "openai",
        model: "gpt-4o",
      };
      const sinkA = recordedModelUsage(db, opBase);
      const sinkB = recordedModelUsage(db, opBase);
      await sinkA.begin();
      await Promise.all([
        sinkA.record({
          source: "step",
          eventID: "s1",
          counters: { input: 10, output: 5, cacheRead: 0 },
        }),
        sinkB.record({
          source: "step",
          eventID: "s2",
          counters: { input: 20, output: 10, cacheRead: 0 },
        }),
      ]);
      const [runBucket] =
        await sql`SELECT tokens::text AS tokens FROM kabiro.usage_period_total WHERE scope_key='run:concurrent-op-run' AND period_key='run'`;
      const [opRow] =
        await sql`SELECT (input_tokens + output_tokens)::text AS tokens FROM kabiro.usage_operation WHERE id=${opId}`;
      expect(opRow?.["tokens"]).toBe("30");
      expect(runBucket?.["tokens"]).toBe("30");

      // 3. Retention prunes expired journal rows AND expired run:* buckets while retaining monthly buckets.
      const pruned = await pruneUsageOperations(db, new Date(now.getFullYear() + 2, 11, 31));
      expect(pruned).toBe(true);
      const [afterPrune] = await sql`
        SELECT
          (SELECT count(*)::int FROM kabiro.usage_operation) AS journal_rows,
          (SELECT count(*)::int FROM kabiro.usage_period_total WHERE period_key = 'run') AS run_buckets,
          (SELECT count(*)::int FROM kabiro.usage_period_total WHERE period_key = ${monthKey}) AS month_buckets`;
      expect(afterPrune).toEqual({ journal_rows: 0, run_buckets: 0, month_buckets: 1 });
    }),
  45_000,
);
