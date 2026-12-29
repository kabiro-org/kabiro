import { afterAll, beforeAll, expect, test } from "bun:test";
import { runtimeConnectorToken, runtimeProjectEntryToken } from "#domain/runtime";
import { type ActiveRun, activeRuns } from "../../apps/kabiro/src/agents/active-runs";
import { createBuildBrowserController } from "../../apps/kabiro/src/agents/agent/browser-controller";
import { createEnvironmentController } from "../../apps/kabiro/src/coding/environments/controller";
import type { StoredEnvironment } from "../../apps/kabiro/src/coding/environments/openbao";
import {
  createRuntimeBootstrapEndpoint,
  createSubstrateBrowsers,
} from "../../apps/kabiro/src/coding/runtime/api";
import { substrateInstallationConfiguration } from "../../apps/kabiro/src/coding/runtime/substrate-config";
import { createSubstrateControl } from "../../apps/kabiro/src/coding/runtime/substrate-control";
import { substrateActorSelector } from "../../apps/kabiro/src/coding/runtime/substrate-template";
import { activeSandboxesIn } from "../../apps/kabiro/src/platform/usage/policy";
import {
  applyEnv,
  createMemorySecrets,
  sha,
  uid,
  withOwnedResource,
} from "../fixtures/integration-helpers";
import { nativeProjectTemplate } from "../fixtures/native-project";
import { ownedPostgresServer } from "../fixtures/postgres-server";
import {
  buildInstallConfig,
  createMockSubstrateStore,
  dbClock,
  substrateFixture,
} from "../fixtures/substrate";

const secret = "owned-native-project-entry-secret";

test.each(["recover", "recover-workspace", "close"])(
  "native Browser %s removes orphaned Actors after parent restart",
  (mode) =>
    withOwnedResource(
      () => substrateFixture(sha("a"), "ticket"),
      async (f) => {
        const store = createMockSubstrateStore();
        const control = createSubstrateControl(async (method, request, options) => {
          if (method === "ListActors") {
            const { atespace } = request as { atespace: string };
            expect(options?.timeoutMs).toBe(5_000);
            return {
              actors: [...(store.spaces.get(atespace)?.entries() ?? [])]
                .filter(([key]) => key.startsWith("Actor:"))
                .map(([, value]) => value),
            };
          }
          return store.call(method, request, options);
        });
        const sessionId = uid();
        const name = `browser-${sessionId.replaceAll("-", "")}`;
        await control.ensureAtespace(f.atespace, "owned");
        for (const actorName of [name, "workspace-actor"]) {
          const ref = { atespace: f.atespace, name: actorName };
          await control.ensureActorTemplateExists({ metadata: ref });
          await control.ensureActor(ref, { metadata: ref, actorTemplate: ref });
        }
        const installation = buildInstallConfig(f.config, {
          tokenFile: "/unused/token",
          workerSelector: {},
        });
        const native = createSubstrateBrowsers(f.database, f.hub, secret, installation, {
          call: control,
        });
        if (mode === "close")
          await native.close({
            id: sessionId,
            turnID: uid(),
            attemptID: f.workspaceID,
            agentSessionID: "session",
            ownerID: uid(),
          });
        else await native.recover(mode === "recover-workspace" ? f.workspaceID : undefined);
        expect(await control.getActor({ atespace: f.atespace, name })).toBeNull();
        expect(store.spaces.get(f.atespace)?.has(`ActorTemplate:${name}`)).toBe(false);
        expect(
          await control.getActor({ atespace: f.atespace, name: "workspace-actor" }),
        ).not.toBeNull();
      },
    ),
  60_000,
);
let restorePg: (() => void) | undefined;
let pg: Awaited<ReturnType<typeof ownedPostgresServer>> | undefined;
beforeAll(async () => {
  if (!process.env["KABIRO_TEST_POSTGRES"]) {
    pg = await ownedPostgresServer();
    restorePg = applyEnv({ KABIRO_TEST_POSTGRES: JSON.stringify(pg.identity) });
  }
}, 60_000);
afterAll(async () => {
  restorePg?.();
  await pg?.dispose();
});

test(
  "native v2 entry enforces container/capability/UID auth, frozen env, transport-override blocklist, disconnect, and stop",
  () =>
    withOwnedResource(
      () => substrateFixture(sha("a"), "personal"),
      async (f) => {
        const sql = f.database.client;
        await sql`INSERT INTO kabiro.model_connection(id,provider,endpoint,secret_key,discovered_models) VALUES(${uid()},'anthropic','https://api.anthropic.com/v1','personal-test-connection','["personal-claude"]'::jsonb)`;
        const stored = new Map<string, StoredEnvironment>();
        let reads = 0;
        const secrets = createMemorySecrets(stored, {
          onRead: () => {
            reads++;
          },
        });
        await sql`UPDATE kabiro.project_membership SET manage_project=true WHERE project_id=${f.projectID} AND user_id=${f.userID}`;
        const environments = createEnvironmentController(f.database, secrets);
        const variables = [
          { name: "RUNTIME", value: "owned-RUNTIME-value", runtime: true, verification: false },
          {
            name: "VERIFICATION_ONLY",
            value: "owned-VER-value",
            runtime: false,
            verification: true,
          },
          { name: "POSTGRES_PASSWORD", value: "owned-db-pass", runtime: true, verification: true },
        ];
        await environments.save(f.projectID, f.userID, "development", {
          version: 0,
          variables,
        });
        reads = 0;
        const readEnvIntent = async () => {
          const [proj] = await sql<
            {
              environments: Record<string, { version: number; secretKey?: string | null }> | null;
            }[]
          >`SELECT environments FROM kabiro.project WHERE id=${f.projectID}`;
          const cur = proj?.environments?.["development"];
          return {
            environment: "development" as const,
            version: cur ? Number(cur.version) : 0,
            secretKey: cur?.secretKey ?? null,
          };
        };
        const [workspaceID, actorUID] = [f.workspaceID, uid()];
        const buildSpec = (environment: Awaited<ReturnType<typeof readEnvIntent>>) =>
          JSON.stringify({
            environment,
            systemContract: {
              version: 1,
              apps: [],
              runtime: JSON.parse(nativeProjectTemplate.content),
            },
          });
        const spec = buildSpec(await readEnvIntent());
        await sql`INSERT INTO kabiro.workspace(id,project_id,kind,owner_user_id,branch,revision,atespace,actor_name,actor_uid,spec,created_by)
        VALUES(${workspaceID},${f.projectID},'personal',${f.userID},'main',${sha("a")},${`proj-${f.projectID.replaceAll("-", "")}`},${`runtime-${workspaceID.replaceAll("-", "")}`},${actorUID},${spec}::text::jsonb,${f.userID})
        ON CONFLICT (id) DO UPDATE SET actor_uid=EXCLUDED.actor_uid, spec=EXCLUDED.spec, updated_at=now()`;

        const endpoint = createRuntimeBootstrapEndpoint(
          f.database,
          secrets,
          secret,
          buildInstallConfig(f.config, {
            tokenFile: "/unused/owner-token",
            workerSelector: { pool: "owned" },
          }),
        );
        const call = (overrides: Record<string, string | null> = {}, method = "GET") => {
          const headers = new Headers({
            authorization: `Bearer ${runtimeProjectEntryToken(secret, f.projectID, "work")}`,
            "X-Kabiro-Project-ID": f.projectID,
            "X-Kabiro-Runtime-Actor-UID": actorUID,
            "X-Kabiro-Runtime-Container": "work",
          });
          for (const [k, v] of Object.entries(overrides))
            if (v === null) headers.delete(k);
            else headers.set(k, v);
          return endpoint(
            new Request("https://kabiro.test/internal/runtime-bootstrap", {
              method,
              headers,
            }),
          );
        };

        const ok = await call();
        expect([ok.status, ok.headers.get("cache-control")]).toEqual([200, "no-store"]);
        const expected = { version: 1, bundle: { variables: variables.filter((v) => v.runtime) } };
        const payload = await ok.json();
        expect(payload.environment).toEqual(expected);
        const agent = payload.assignment.processes.find(
          (p: { name: string }) => p.name === "agent",
        );
        const nativeConfig = JSON.parse(agent.env.KABIRO_OPENCODE_CONFIG);
        expect(nativeConfig.providers.kabiro.models["personal-claude"].package).toBe(
          "@opencode/ai/providers/anthropic",
        );
        expect(nativeConfig.providers.kabiro.settings.baseURL).toContain(
          `/internal/model/${workspaceID}/v1`,
        );
        expect(JSON.stringify(nativeConfig)).not.toContain("personal-test-connection");

        const before = reads;
        const token = runtimeConnectorToken(secret, workspaceID, 1);
        for (const over of [
          { authorization: null },
          { authorization: `Bearer ${token}` },
          { "X-Kabiro-Runtime-Container": "database" },
        ])
          expect((await call(over)).status).toBe(401);
        expect((await call({ "X-Kabiro-Runtime-Actor-UID": uid() })).status).toBe(404);
        expect(
          (
            await call({
              "X-Kabiro-Runtime-Container": "not-admitted",
              authorization: `Bearer ${runtimeProjectEntryToken(secret, f.projectID, "not-admitted")}`,
            })
          ).status,
        ).toBe(403);
        expect(reads).toBe(before);

        const secretKey = [...stored.keys()][0];
        const orig = secretKey ? stored.get(secretKey) : undefined;
        if (!secretKey || !orig) throw new Error("Missing secret");
        stored.delete(secretKey);
        expect((await call()).status).toBe(503);
        stored.set(secretKey, orig);

        await sql`UPDATE kabiro.workspace SET spec=spec - 'systemContract' WHERE id=${workspaceID}`;
        expect((await call()).status).toBe(403);

        await environments.save(f.projectID, f.userID, "development", {
          version: 1,
          variables: [
            { name: "HTTP_PROXY", value: "never-admit", runtime: true, verification: true },
          ],
        });
        expect(stored.size).toBe(2);
        expect(
          [...stored.keys()].every((k) => k.startsWith(`projects/${f.projectID}/development/`)),
        ).toBe(true);

        const actor2 = uid();
        const spec2 = buildSpec(await readEnvIntent());
        await sql`UPDATE kabiro.workspace SET actor_uid=${actor2}, spec=${spec2}::text::jsonb WHERE id=${workspaceID}`;
        const blocked = await call({ "X-Kabiro-Runtime-Actor-UID": actor2 });
        expect([blocked.status, (await blocked.text()).includes("never-admit")]).toEqual([
          403,
          false,
        ]);
      },
    ),
  30_000,
);

test(
  "native Browser provisions once, relays HTTP/WS channels, tracks compute, and fences closeTurn",
  () =>
    withOwnedResource(
      () => substrateFixture(sha("a"), "ticket"),
      async (f) => {
        let sessionToken = "";
        type Res = {
          metadata: {
            name: string;
            atespace: string;
            uid: string;
            version: string;
            createTime: string;
          };
          [k: string]: unknown;
        };
        const [templates, actors] = [new Map<string, Res>(), new Map<string, Res>()];
        const tweaks: {
          before?: (method: string, input: Record<string, unknown>) => Promise<void>;
        } = {};
        const mockStore = createMockSubstrateStore(f.config.runtime, {
          now: () => dbClock(f.database.client),
          allowOverwrite: true,
          before: (method, input) => tweaks.before?.(method, input),
          onCreateActor: async (incoming) =>
            !/^browser-/.test((incoming["metadata"] as { name: string }).name)
              ? await f.createdActor()
              : undefined,
          onSet: (kind, name, value) =>
            void (kind === "Actor" ? actors : templates).set(name, value as Res),
          onDelete: (kind, name) => void (kind === "Actor" ? actors : templates).delete(name),
        });
        const bucket = mockStore.bucket(f.atespace);
        bucket.set("Atespace", structuredClone(f.space));
        bucket.set(`ActorTemplate:${f.template.metadata.name}`, structuredClone(f.template));
        const { call: rpc, calls } = mockStore;
        const sql = f.database.client;
        await f.controller(rpc);
        const installation = substrateInstallationConfiguration(
          buildInstallConfig(f.config, {
            tokenFile: "/unused/owner-token",
            workerSelector:
              f.config.workerSelector ?? substrateActorSelector("owned-native-secret", f.attemptID),
          }),
        );
        const turnID = uid();
        const agentSessionID = `ses_owned_${turnID.replaceAll("-", "")}`;
        const turn: ActiveRun = {
          id: turnID,
          commandId: uid(),
          kind: "build",
          projectId: f.projectID,
          ticketId: f.ticketID,
          conversationId: null,
          changeId: f.changeID,
          userId: f.userID,
          modelId: "owned-browser-model",
          skillRevisionIds: [],
          attemptId: f.attemptID,
          sessionId: agentSessionID,
          promptId: `msg_${turnID.replaceAll("-", "")}`,
          abort: new AbortController(),
          startedAt: Date.now(),
        };
        if (!activeRuns.start(turn)) throw new Error("Active browser run conflict");
        await f.execution(rpc).start(f.userID);
        await sql`UPDATE kabiro.ticket SET opencode_session_id=${agentSessionID}, updated_at=now() WHERE id=${f.changeID}`;
        f.hub.hasAppChannel = (_attempt, name) => name === "app";
        f.hub.parentOperation = async (_attempt, op) => {
          const req = JSON.parse(String(op["data"]));
          return {
            data: JSON.stringify({
              sessionId: req.sessionId,
              turnId: turn.id,
              runtimeAttemptId: f.attemptID,
              app: req.call.arguments.app,
              headCommit: sha("a"),
              workingTreeModified: false,
              observedAt: new Date().toISOString(),
            }),
          };
        };
        const webm = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4]);
        const control = createSubstrateControl((method, request, options) =>
          method === "ListActors"
            ? Promise.resolve({ actors: [...actors.values()] })
            : rpc(method, request, options),
        );
        const native = createSubstrateBrowsers(
          f.database,
          f.hub,
          "owned-browser-secret",
          installation,
          {
            call: control,
            browser: {
              image: `registry.test/browser@sha256:${"b".repeat(64)}`,
              routerURL: "wss://atenet-router.ate-system.svc",
              caFile: "/unused/ca",
              credentialFile: "/unused/client",
            },
            async connect(cfg, signal) {
              expect(cfg).not.toHaveProperty("image");
              signal?.throwIfAborted();
              sessionToken = cfg.token;
              return {
                operation: async () => ({
                  data: JSON.stringify({ content: [{ type: "text", text: "OK" }], page: "/" }),
                }),
                openRecordingStream: async () => ({
                  body: new ReadableStream<Uint8Array<ArrayBuffer>>({
                    start(c) {
                      c.enqueue(webm);
                      c.close();
                    },
                  }),
                  contentLength: webm.byteLength,
                }),
                close() {},
              };
            },
          },
        );
        const controller = createBuildBrowserController(f.database, "owned-browser-secret", native);
        const grant = await controller.prepare(turn.id);
        const auth = await controller.authorizeRuntime(
          grant.attemptID,
          turn.id,
          `Bearer ${grant.runtimeBearer}`,
        );
        if (!auth) throw new Error("Browser auth unavailable");
        calls.length = 0;

        const before = await activeSandboxesIn(f.database.db, f.projectID, control);
        const open = () =>
          controller.call(auth.session, { name: "browser_open", arguments: { app: "app" } });
        try {
          expect((await open()).structuredContent?.headCommit).toBe(sha("a"));
          const activeActorCount = actors.size;
          await native.recover(f.attemptID);
          expect(actors.size).toBe(activeActorCount);
          expect(calls.filter((c) => c.method.startsWith("Create")).map((c) => c.method)).toEqual([
            "CreateAtespace",
            "CreateAtespaceAccessPolicy",
            "CreateActorTemplate",
            "CreateActor",
            "CreateActorEgressPolicy",
          ]);
          f.hub.requestBrowserApp = async (_a, app, _r, path) => {
            expect([app, path]).toEqual(["app", "/api/state"]);
            return new Response("owned App");
          };
          const req = () =>
            new Request("http://browser.internal/api/state", {
              headers: { "x-kabiro-browser-token": sessionToken },
            });
          expect(
            await (await native.proxyApp(req(), auth.session.id, "app", "/api/state")).text(),
          ).toBe("owned App");
          expect(
            (await native.proxyApp(req(), auth.session.id, "foreign", "/api/state")).status,
          ).toBe(403);

          const [enteredDelete, releaseDelete] = [
            Promise.withResolvers<void>(),
            Promise.withResolvers<void>(),
          ];
          tweaks.before = async (method) => {
            if (method === "DeleteActor") {
              enteredDelete.resolve();
              await releaseDelete.promise;
            }
          };
          const closing = controller.closeTurn(turn.id);
          try {
            await enteredDelete.promise;
            expect(
              await controller.authorizeRuntime(
                grant.attemptID,
                turn.id,
                `Bearer ${grant.runtimeBearer}`,
              ),
            ).toBeNull();
            const blocked = open();
            void blocked.catch(() => {});
            releaseDelete.resolve();
            await expect(blocked).rejects.toMatchObject({ code: "conflict" });
          } finally {
            releaseDelete.resolve();
          }
          await closing;
          const isBrowser = (name: string) => /^browser-/.test(name);
          expect([
            [...actors.values()].find((a) => isBrowser(a.metadata.name)),
            [...templates.values()].find((t) => isBrowser(t.metadata.name)),
            await activeSandboxesIn(f.database.db, f.projectID, control),
          ]).toEqual([undefined, undefined, before]);
        } finally {
          await controller.closeTurn(turn.id);
        }
      },
    ),
  30_000,
);
