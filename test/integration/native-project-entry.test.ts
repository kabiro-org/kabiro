import { afterAll, beforeAll, expect, test } from "bun:test";
import { runtimeConnectorTokens, runtimeProjectEntryTokenV2 } from "#domain/runtime";
import type { SubstrateBrowserRelay } from "#runtime-kubernetes/substrate-browser-client";
import { createSubstrateControl } from "#runtime-kubernetes/substrate-control";
import { type ActiveRun, activeRuns } from "../../apps/kabiro/src/agents/active-runs";
import { createBuildBrowserController } from "../../apps/kabiro/src/agents/agent/browser-controller";
import { createEnvironmentController } from "../../apps/kabiro/src/coding/environments/controller";
import type { StoredEnvironment } from "../../apps/kabiro/src/coding/environments/openbao";
import { createRuntimeEnvironmentByActorEndpoint } from "../../apps/kabiro/src/coding/environments/runtime";
import { createSubstrateBrowsers } from "../../apps/kabiro/src/coding/runtime/api";
import { substrateActorSelector } from "../../apps/kabiro/src/coding/runtime/substrate";
import { substrateInstallationConfiguration } from "../../apps/kabiro/src/coding/runtime/substrate-config";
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
        const stored = new Map<string, StoredEnvironment>();
        let [reads, connected] = [0, false];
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
          commandID: uid(),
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
            connectorURL: "wss://kabiro.test/internal/runtime-connect",
            egressHosts: [],
            workerSelector: {},
            environment,
            projectTemplate: nativeProjectTemplate,
          });
        const spec = buildSpec(await readEnvIntent());
        await sql`INSERT INTO kabiro.workspace(id,project_id,kind,owner_user_id,branch,revision,state,atespace,actor_name,actor_uid,spec,created_by)
        VALUES(${workspaceID},${f.projectID},'personal',${f.userID},'main',${sha("a")},'starting',${`proj-${f.projectID.replaceAll("-", "")}`},${`runtime-${workspaceID.replaceAll("-", "")}`},${actorUID},${spec}::text::jsonb,${f.userID})
        ON CONFLICT (id) DO UPDATE SET state='starting', actor_uid=EXCLUDED.actor_uid, spec=EXCLUDED.spec, updated_at=now()`;

        const endpoint = createRuntimeEnvironmentByActorEndpoint(f.database, secrets, secret, {
          sourceConnected: (id) => id === workspaceID && connected,
        });
        const call = (overrides: Record<string, string | null> = {}, method = "GET") => {
          const headers = new Headers({
            authorization: `Bearer ${runtimeProjectEntryTokenV2(secret, f.projectID, "work")}`,
            "X-Kabiro-Project-ID": f.projectID,
            "X-Kabiro-Runtime-Actor-UID": actorUID,
            "X-Kabiro-Runtime-Container": "work",
          });
          for (const [k, v] of Object.entries(overrides))
            if (v === null) headers.delete(k);
            else headers.set(k, v);
          return endpoint(
            new Request("https://kabiro.test/internal/runtime-environment/by-actor", {
              method,
              headers,
            }),
          );
        };

        expect([(await call()).status, reads]).toEqual([409, 0]);
        connected = true;
        const ok = await call();
        expect([ok.status, ok.headers.get("cache-control")]).toEqual([200, "no-store"]);
        const expected = { version: 1, bundle: { variables: variables.filter((v) => v.runtime) } };
        expect((await ok.json()).environment).toEqual(expected);

        const before = reads;
        const tokens = runtimeConnectorTokens(secret, workspaceID, 1);
        for (const over of [
          { authorization: null },
          { authorization: `Bearer ${tokens.parent}` },
          { "X-Kabiro-Runtime-Container": "database" },
        ])
          expect((await call(over)).status).toBe(401);
        expect((await call({ "X-Kabiro-Runtime-Actor-UID": uid() })).status).toBe(404);
        expect(
          (
            await call({
              "X-Kabiro-Runtime-Container": "not-admitted",
              authorization: `Bearer ${runtimeProjectEntryTokenV2(secret, f.projectID, "not-admitted")}`,
            })
          ).status,
        ).toBe(403);
        expect(reads).toBe(before);

        await environments.save(f.projectID, f.userID, "development", {
          commandID: uid(),
          version: 1,
          variables: [
            { name: "HTTP_PROXY", value: "never-admit", runtime: true, verification: true },
          ],
        });
        expect((await (await call()).json()).environment).toEqual(expected);

        const [key, orig] = [...stored.entries()][0] ?? [];
        if (!key || !orig) throw new Error("Missing secret");
        stored.delete(key);
        expect((await call()).status).toBe(503);
        stored.set(key, orig);
        const origRead = secrets.read;
        secrets.read = async (k) => {
          connected = false;
          return origRead(k);
        };
        expect((await call()).status).toBe(409);
        secrets.read = origRead;
        connected = true;

        await sql`UPDATE kabiro.workspace SET state='stopped' WHERE id=${workspaceID}`;
        expect((await call()).status).toBe(404);
        await sql`UPDATE kabiro.workspace SET state='starting', spec=spec - 'projectTemplate' WHERE id=${workspaceID}`;
        expect((await call()).status).toBe(403);

        const actor2 = uid();
        const spec2 = buildSpec(await readEnvIntent());
        await sql`UPDATE kabiro.workspace SET state='starting', actor_uid=${actor2}, spec=${spec2}::text::jsonb WHERE id=${workspaceID}`;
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
        let relay: SubstrateBrowserRelay | undefined;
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
        await sql`UPDATE kabiro.workspace SET state='ready', ready_at=now() WHERE id=${f.attemptID}`;
        await sql`UPDATE kabiro.ticket SET opencode_session_id=${agentSessionID}, delivery_state='building', updated_at=now() WHERE id=${f.changeID}`;
        f.hub.hasAppChannel = (_attempt, name) => name === "app";
        f.hub.parentOperation = async (_attempt, op) => {
          const req = JSON.parse(String(op["data"]));
          return {
            data: JSON.stringify({
              sessionId: req.sessionId,
              turnId: turn.id,
              runtimeAttemptId: f.attemptID,
              generation: 1,
              app: req.call.arguments.app,
              headCommit: sha("a"),
              workingTreeModified: false,
              observedAt: new Date().toISOString(),
            }),
          };
        };
        const webm = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4]);
        const native = createSubstrateBrowsers(
          f.database,
          f.hub,
          "owned-browser-secret",
          installation,
          {
            call: createSubstrateControl(rpc),
            browser: {
              image: `registry.test/browser@sha256:${"b".repeat(64)}`,
              routerURL: "wss://atenet-router.ate-system.svc",
              caFile: "/unused/ca",
              credentialFile: "/unused/client",
            },
            async connect(cfg, callbacks, signal) {
              expect(cfg).not.toHaveProperty("image");
              signal?.throwIfAborted();
              relay = callbacks;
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
                downloadRecording: async () => Buffer.from(webm),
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

        const before = await activeSandboxesIn(f.database.db, f.projectID);
        const open = () =>
          controller.call(auth.session, { name: "browser_open", arguments: { app: "app" } });
        try {
          expect((await open()).structuredContent?.headCommit).toBe(sha("a"));
          expect(calls.filter((c) => c.method.startsWith("Create")).map((c) => c.method)).toEqual([
            "CreateActorTemplate",
            "CreateActor",
          ]);
          f.hub.requestBrowserApp = async (_a, app, _r, path) => {
            expect([app, path]).toEqual(["app", "/api/state"]);
            return new Response("owned App");
          };
          const req = () => new Request("http://browser.internal/api/state");
          expect(await (await relay?.requestApp("app", req(), "/api/state"))?.text()).toBe(
            "owned App",
          );
          await expect(relay?.requestApp("foreign", req(), "/api/state")).rejects.toThrow(
            "not declared",
          );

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
            await activeSandboxesIn(f.database.db, f.projectID),
          ]).toEqual([undefined, undefined, before]);
        } finally {
          await controller.closeTurn(turn.id);
        }
      },
    ),
  30_000,
);
