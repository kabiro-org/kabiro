import { expect, test } from "bun:test";
import type {
  InheritedModelSettingsView,
  ModelProbeResult,
  ModelSettingsView,
} from "#domain/models";
import { runtimeModelToken } from "#domain/runtime";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { createModelConnections } from "../../apps/kabiro/src/agents/models/connections";
import { createModelSettingsController } from "../../apps/kabiro/src/agents/models/controller";
import { createModelRelay } from "../../apps/kabiro/src/agents/models/relay";
import type { StoredModelConnection } from "../../apps/kabiro/src/agents/models/secrets";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/turn-authority/api";
import { maximumHTTPRequestBytes } from "../../apps/kabiro/src/platform/server/http";
import {
  type ServerResult,
  serverCall,
} from "../../apps/kabiro/src/platform/server-functions/result";
import { buildModelID, fixture } from "../fixtures/change-agent-turns";
import {
  claimAndDispatchTurn,
  createMemorySecrets,
  seedUser,
  signInWithAdminPassword,
  uid,
  withMockHttpServer,
  withOwnedResource,
  withTestDb,
} from "../fixtures/integration-helpers";
import {
  authenticatedBootstrap,
  callKabiroFunction,
  decodeKabiroResponse as decodeResponse,
  kabiroFunctionRequest,
} from "../fixtures/server-functions";

const administrator = "01994a7d-0000-7000-8000-000000000001";
const probeResult = (
  modelId: string,
  status: ModelProbeResult["status"] = "ready",
): ModelProbeResult => ({
  status,
  modelId,
  toolCall: status === "ready",
  structuredOutput: status === "ready",
  limits: { requests: null, tokens: null, remainingRequests: null, remainingTokens: null },
});

const blankEnv = {
  KABIRO_MODEL_BASE_URL: "",
  KABIRO_MODEL_API_KEY: "",
  KABIRO_PLANNING_MODEL_BASE_URL: "",
  KABIRO_PLANNING_MODEL_API_KEY: "",
};

test(
  "connections enforce authority, secret masking, CAS, role probes, recovery, and bootstrap detection",
  () =>
    withTestDb(
      async (database, host) => {
        const stored = new Map<string, StoredModelConnection>();
        let [probes, reads, status] = [0, 0, "ready" as ModelProbeResult["status"]];
        const outsider = await seedUser(database.client, { name: "Outsider" });
        const ctrl = createModelConnections(
          database,
          createMemorySecrets(stored, {
            onRead: () => {
              reads++;
            },
          }),
          "hmac-key",
          [],
          async ({ modelId }) => {
            probes++;
            return probeResult(modelId, status);
          },
        );
        const settings = createModelSettingsController(database);
        await host.start();
        const cookie = await host.signIn();
        const boot = () => authenticatedBootstrap(host.base, { cookie });
        const init = await boot();
        const manager = init.session.user.id as string;
        expect(init.modelRelayConfigured).toBe(false);

        const connectionID = uid();
        const base = {
          commandID: uid(),
          connectionID,
          version: 0,
          provider: "anthropic" as const,
          endpoint: null,
          apiKey: "secret-1",
        };
        await expect(ctrl.save(outsider, base)).rejects.toThrow("System Manager");
        const saved = await ctrl.save(manager, base);
        expect(saved).toMatchObject({ version: 1, configured: true });
        expect(JSON.stringify(saved)).not.toContain("secret-1");

        const next = { ...base, version: 1, commandID: uid(), apiKey: "secret-2" };
        const race = await Promise.allSettled([
          ctrl.save(manager, next),
          ctrl.save(manager, { ...next, commandID: uid() }),
        ]);
        expect(race.map((v) => v.status).sort()).toEqual(["fulfilled", "rejected"]);
        await expect(
          ctrl.save(manager, {
            ...next,
            commandID: uid(),
            version: 2,
            endpoint: "https://bad.test/v1",
          }),
        ).rejects.toThrow("modelAllowedOrigins");

        const select = (
          role: "planning" | "build",
          modelId: string,
          settingsVersion: number,
          reasoningEffort?: "high" | "max",
        ) =>
          ctrl.selectRole(
            manager,
            {
              commandID: uid(),
              settingsVersion,
              connectionID,
              version: 1,
              role,
              modelId,
              confirmInference: true,
              ...(reasoningEffort ? { reasoningEffort } : {}),
            },
            new AbortController().signal,
          );
        expect((await select("planning", "fast", 0)).status).toBe("ready");
        expect((await boot()).modelRelayConfigured).toBe(false);
        expect((await select("build", "sol", 1, "high")).status).toBe("ready");
        const beforeBoot = { probes, reads };
        expect((await boot()).modelRelayConfigured).toBe(true);
        expect({ probes, reads }).toEqual(beforeBoot);

        const cur = await settings.get();
        status = "unsupported";
        await select("build", "bad", cur.version, "max");
        expect(await settings.get()).toEqual(cur);
        await expect(select("planning", "stale", 0)).rejects.toThrow("changed");

        const expired = uid();
        await database.client`INSERT INTO kabiro.usage_operation(id,project_id,user_id,purpose,engine,provider,model,created_at) VALUES(${`probe:${expired}`},NULL,${manager},'probe','mastra','openai','m',now()-interval '31 seconds')`;
        await ctrl.recover();
        const [row] =
          await database.client`SELECT outcome,settled_at FROM kabiro.usage_operation WHERE id=${`probe:${expired}`}`;
        expect(row).toMatchObject({ outcome: "unknown" });
        expect(row?.["settled_at"]).not.toBeNull();
      },
      { env: blankEnv, endTimeout: 2 },
    ),
  60_000,
);

test("scoped model commands enforce hierarchy, CAS, locks, and idempotent Build admission", () => {
  const models = ["system-model", "project-model", "personal-model"];
  const envCfg = {
    planningModelId: "system-model",
    buildModelId: "system-model",
    models,
    baseURL: undefined,
    apiKey: undefined,
  };
  return withTestDb(
    async (database, proc) => {
      await proc.start();
      const owned = await fixture(undefined, undefined, database);
      try {
        const adminCookie = await proc.signIn();
        const email = `mgr-${uid()}@kabiro.local`;
        await database.client`UPDATE auth."user" SET email = ${email} WHERE id = ${owned.userID}`;
        const cookie = await signInWithAdminPassword(
          database.client,
          proc.base,
          owned.userID,
          email,
          administrator,
        );
        const headers = { cookie, origin: proc.base, "content-type": "application/json" };
        const adminHdrs = { ...headers, cookie: adminCookie };
        const callFn = (
          name: Parameters<typeof callKabiroFunction>[1],
          args: unknown[],
          h = headers,
        ) => callKabiroFunction(proc.base, name, args as never, h);
        const read = () =>
          serverCall(
            callFn("getProjectModels", [owned.projectID]),
          ) as Promise<InheritedModelSettingsView>;
        const write = async (scope: "project" | "personal", body: unknown) => {
          const res = await decodeResponse<ServerResult<unknown>>(
            await fetch(
              await kabiroFunctionRequest(
                proc.base,
                scope === "personal" ? "savePersonalModels" : "saveProjectModels",
                [owned.projectID, body],
                headers,
              ),
            ),
          );
          return res?.ok ? 200 : (res?.status ?? 500);
        };

        const init = await read();
        expect(await write("project", init.project)).toBe(403);
        expect(await callFn("getModelSettings", [])).toMatchObject({ ok: false, status: 403 });

        await database.client`UPDATE kabiro.project_membership SET manage_project = true WHERE project_id = ${owned.projectID} AND user_id = ${owned.userID}`;
        const rule = {
          modelId: "project-model",
          models: ["project-model", "personal-model"],
          allowOverride: true,
        };
        const proj = { ...init.project, planning: rule, build: rule };
        expect([await write("project", proj), await write("project", proj)]).toEqual([200, 409]);

        const personal = {
          version: 0,
          planningModelId: "personal-model",
          buildModelId: "personal-model",
        };
        expect(await write("personal", { ...personal, buildModelId: "system-model" })).toBe(409);
        expect(
          (await Promise.all([write("personal", personal), write("personal", personal)])).sort(),
        ).toEqual([200, 409]);
        expect((await read()).effective.build).toMatchObject({
          modelId: "personal-model",
          source: "personal",
        });

        const settings = createModelSettingsController(database, envCfg);
        const admission = createChangeAdmission(database, (sql, ctx) =>
          settings.resolve("build", sql, ctx),
        );
        const turns = createAgentTurnStore(database);
        const cmdId = uid();
        const turn1 = await admission.admit(owned.changeID, owned.userID, {
          kind: "change-start",
          commandId: cmdId,
        });
        expect(turn1.turn.authority.modelId).toBe("personal-model");
        const owner = await turns.claimPending(turn1.turn.id);
        if (!owner?.ownerToken) throw new Error("Turn not claimed");
        await turns.failPending(owner.id, owner.ownerToken, "Done");
        expect(
          (
            await admission.admit(owned.changeID, owned.userID, {
              kind: "change-start",
              commandId: cmdId,
            })
          ).turn.id,
        ).toBe(turn1.turn.id);

        const lock = {
          version: 0,
          planningModelId: "system-model",
          buildModelId: "system-model",
          rules: {
            planning: { models, allowOverride: false },
            build: { models: ["system-model"], allowOverride: false },
          },
        };
        expect(
          (
            await fetch(
              await kabiroFunctionRequest(proc.base, "saveModelSettings", [lock], {
                ...adminHdrs,
                origin: "https://other.invalid",
              }),
            )
          ).status,
        ).toBe(403);
        expect((await callFn("saveModelSettings", [lock], adminHdrs)).ok).toBe(true);
        expect((await read()).effective.build).toMatchObject({
          allowOverride: false,
          lockedReason: "Locked by System Manager",
        });
        expect(
          ((await serverCall(callFn("getModelSettings", [], adminHdrs))) as ModelSettingsView)
            .buildModelId,
        ).toBe("system-model");

        await database.client`DELETE FROM kabiro.project_membership WHERE project_id = ${owned.projectID} AND user_id = ${owned.userID}`;
        await expect(
          admission.admit(owned.changeID, owned.userID, {
            kind: "change-prompt",
            commandId: uid(),
            text: "No",
          }),
        ).rejects.toMatchObject({ code: "not-found" });
      } finally {
        await owned.dispose();
      }
    },
    {
      env: {
        KABIRO_PROJECT_AGENT_MODEL: "system-model",
        KABIRO_AGENT_MODEL_ID: "system-model",
        KABIRO_MODEL_IDS: models.join(","),
      },
    },
  );
}, 60_000);

test(
  "relay enforces model/reasoning/size/stop bounds and streams >4MB media payloads",
  () =>
    withOwnedResource(
      () => fixture(),
      (owned) =>
        withMockHttpServer(
          async (req) => {
            expect(req.headers.get("authorization")).toBe("Bearer key");
            return new Response("data: ok\n\n", {
              headers: { "content-type": "text/event-stream", "x-secret-header": "never" },
            });
          },
          async ({ url }) => {
            const admitted = await createChangeAdmission(owned.database, buildModelID).admit(
              owned.changeID,
              owned.userID,
              { kind: "change-start", commandId: uid() },
            );
            const owner = await claimAndDispatchTurn(owned.database, admitted.turn.id, {
              leaseMs: 60_000,
            });
            await owned.database
              .client`UPDATE kabiro.agent_turn SET coding_runtime_attempt_id = ${owned.attemptID} WHERE id = ${owner.id}`;
            await owned.database
              .client`UPDATE kabiro.change SET session_active_turn_id = ${owner.id}, session_state = 'working', opencode_session_id = (SELECT coding_session_id FROM kabiro.agent_turn WHERE id = ${owner.id}) WHERE id = ${owned.changeID}`;

            const secret = "relay-secret";
            const relay = createModelRelay(owned.database, secret, {
              baseURL: `${url}/v1`,
              apiKey: "key",
            });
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
                  "content-type": "application/json",
                },
                body,
              });

            for (const [r, ep, st] of [
              [
                req(JSON.stringify({ model: "other", reasoning: { effort: "medium" } })),
                "responses",
                403,
              ],
              [req(undefined, "invalid"), "responses", 401],
              [req(), "chat/completions", 403],
              [
                req(JSON.stringify({ model: buildModelID, reasoning: { effort: "high" } })),
                "responses",
                403,
              ],
            ] as const)
              expect((await relay(r, owned.attemptID, ep)).status).toBe(st);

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
            expect(ok.status).toBe(200);
            expect(ok.headers.get("x-secret-header")).toBeNull();
            await owned.database
              .client`UPDATE kabiro.change SET session_state='stopped' WHERE id=${owned.changeID}`;
            expect((await relay(req(), owned.attemptID, "responses")).status).toBe(403);
          },
        ),
    ),
  45_000,
);
