import { describe, expect, test } from "bun:test";
import { createCanvas } from "@napi-rs/canvas";
import type {
  InheritedModelSettingsView,
  ModelProbeResult,
  ModelSettingsView,
} from "#domain/models";
import { runtimeModelToken } from "#domain/runtime";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/agent/turn-store";
import { createModelConnections } from "../../apps/kabiro/src/agents/models/connections";
import { createModelSettingsController } from "../../apps/kabiro/src/agents/models/controller";
import { createModelRelay } from "../../apps/kabiro/src/agents/models/relay";
import type {
  ModelSecrets,
  StoredModelConnection,
} from "../../apps/kabiro/src/agents/models/secrets";
import { createProjectAgentController } from "../../apps/kabiro/src/agents/orchestrator/controller";
import { maximumHTTPRequestBytes } from "../../apps/kabiro/src/platform/server/http";
import {
  type ServerResult,
  serverCall,
} from "../../apps/kabiro/src/platform/server-functions/result";
import { buildModelID, fixture } from "../fixtures/change-agent-turns";
import { withMockHttpServer, withOwnedResource } from "../fixtures/integration-helpers";
import { kabiroProcess } from "../fixtures/kabiro-process";
import {
  authenticatedBootstrap,
  callKabiroFunction,
  decodeKabiroResponse as decodeResponse,
  kabiroFunctionRequest,
} from "../fixtures/server-functions";

const administrator = "01994a7d-0000-7000-8000-000000000001";
const emptyLimits = {
  requests: null,
  tokens: null,
  remainingRequests: null,
  remainingTokens: null,
};

type Db = ReturnType<Awaited<ReturnType<typeof kabiroProcess>>["connect"]>;

const memSecrets = (
  stored: Map<string, StoredModelConnection>,
  onRead?: () => void,
): ModelSecrets => ({
  configured: true,
  read: async (k) => {
    onRead?.();
    return stored.get(k);
  },
  create: async (k, v) => {
    stored.set(k, v);
  },
});

async function withStartedFixture<T>(
  run: (ctx: {
    proc: Awaited<ReturnType<typeof kabiroProcess>>;
    firstProcess: Awaited<ReturnType<Awaited<ReturnType<typeof kabiroProcess>>["start"]>>;
    database: Db;
    owned: Awaited<ReturnType<typeof fixture>>;
  }) => Promise<T>,
  env?: Record<string, string>,
  cleanup?: (database: Db, owned: Awaited<ReturnType<typeof fixture>>) => Promise<void>,
) {
  return withOwnedResource(
    () => kabiroProcess(undefined, env),
    async (proc) => {
      const database = proc.connect();
      let owned: Awaited<ReturnType<typeof fixture>> | undefined;
      try {
        const firstProcess = await proc.start();
        owned = await fixture(undefined, undefined, database);
        return await run({ proc, firstProcess, database, owned });
      } finally {
        if (owned) {
          await cleanup?.(database, owned);
          await owned.dispose();
        } else await database.client.end();
      }
    },
  );
}

async function withEnv<T>(overrides: Record<string, string>, run: () => Promise<T>): Promise<T> {
  const prev = Object.fromEntries(Object.keys(overrides).map((k) => [k, process.env[k]]));
  Object.assign(process.env, overrides);
  try {
    return await run();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

async function withModelDb<T>(
  run: (ctx: {
    database: Db;
    manager: string;
    stored: Map<string, StoredModelConnection>;
  }) => Promise<T>,
  manager = crypto.randomUUID(),
) {
  return withOwnedResource(kabiroProcess, async (host) => {
    const database = host.connect();
    const stored = new Map<string, StoredModelConnection>();
    try {
      await database.client`INSERT INTO auth."user"(id, name, email, email_verified) VALUES (${manager}, 'Model manager', ${`${manager}@provider.test`}, true)`;
      await database.client`UPDATE kabiro.account_access SET administrator_since=COALESCE(administrator_since,now()) WHERE user_id=${manager}`;
      return await run({ database, manager, stored });
    } finally {
      await database.client.end({ timeout: 2 });
    }
  });
}

async function signInWithAdminPassword(
  database: Db,
  base: string,
  userId: string,
  email: string,
): Promise<string> {
  await database.client`INSERT INTO auth.account(id, account_id, provider_id, user_id, password)
    SELECT ${crypto.randomUUID()}, ${userId}, 'credential', ${userId}, password FROM auth.account WHERE user_id = ${administrator} AND provider_id = 'credential'`;
  const login = await fetch(`${base}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { origin: base, "content-type": "application/json" },
    body: JSON.stringify({ email, password: "owned-process-password-not-a-secret" }),
  });
  expect(login.status).toBe(200);
  return login.headers
    .getSetCookie()
    .map((i) => i.split(";")[0])
    .join("; ");
}

async function admitActiveRelayTurn(
  database: Db,
  owned: Awaited<ReturnType<typeof fixture>>,
  modelId: string,
  leaseMs?: number,
) {
  const admitted = await createChangeAdmission(database, modelId).admit(
    owned.changeID,
    owned.userID,
    { kind: "change-start", commandId: crypto.randomUUID() },
  );
  const turns = createAgentTurnStore(database);
  const owner = await turns.claimPending(admitted.turn.id, leaseMs);
  if (!owner?.ownerToken) throw new Error("Owned turn was not claimed");
  await turns.beginDispatch(owner.id, owner.ownerToken);
  await database.client`UPDATE kabiro.agent_turn SET coding_runtime_attempt_id = ${owned.attemptID} WHERE id = ${owner.id}`;
  await database.client`UPDATE kabiro.change SET session_active_turn_id = ${owner.id}, session_state = 'working',
    opencode_session_id = (SELECT coding_session_id FROM kabiro.agent_turn WHERE id = ${owner.id}) WHERE id = ${owned.changeID}`;
  return admitted.turn;
}

async function failPendingTurn(
  turns: ReturnType<typeof createAgentTurnStore>,
  turnId: string,
  reason: string,
) {
  const owner = await turns.claimPending(turnId);
  if (!owner?.ownerToken) throw new Error("Owned turn was not claimed");
  await turns.failPending(owner.id, owner.ownerToken, reason);
}

describe("model connections", () => {
  test("provider connections enforce System Manager authority, mask secrets, validate origins and version atomically", async () => {
    await withModelDb(async ({ database, manager, stored }) => {
      const outsider = crypto.randomUUID();
      const connectionID = crypto.randomUUID();
      await database.client`INSERT INTO auth."user"(id, name, email, email_verified) VALUES (${outsider}, 'Outsider', ${`${outsider}@provider.test`}, true)`;
      const controller = createModelConnections(database, memSecrets(stored), "provider-hmac-key");
      const input = {
        commandID: crypto.randomUUID(),
        connectionID,
        version: 0,
        provider: "anthropic" as const,
        endpoint: null,
        apiKey: "secret-first-key",
      };

      await expect(controller.save(outsider, input)).rejects.toThrow("System Manager");
      await expect(controller.list(outsider)).rejects.toThrow("System Manager");
      const saved = await controller.save(manager, input);
      expect(saved).toMatchObject({ version: 1, configured: true, provider: "anthropic" });
      expect(JSON.stringify(saved)).not.toContain("secret-first-key");
      const persisted =
        await database.client`SELECT row_to_json(row) AS data FROM kabiro.model_settings row WHERE scope_type='connection' AND connection_id=${connectionID}`;
      expect(persisted).toHaveLength(1);
      expect(JSON.stringify(persisted)).not.toContain("secret-first-key");

      // Concurrent updates at version 1 admit exactly one; both historical versions resolve with HMAC check.
      const next = {
        ...input,
        version: 1,
        commandID: crypto.randomUUID(),
        apiKey: "secret-second-key",
      };
      const parallel = await Promise.allSettled([
        controller.save(manager, next),
        controller.save(manager, { ...next, commandID: crypto.randomUUID() }),
      ]);
      expect(parallel.filter((v) => v.status === "fulfilled")).toHaveLength(1);
      expect(parallel.filter((v) => v.status === "rejected")).toHaveLength(1);
      expect((await controller.resolve(connectionID, 1)).apiKey).toBe("secret-first-key");
      expect((await controller.resolve(connectionID, 2)).apiKey).toBe("secret-second-key");
      expect((await controller.get(connectionID, manager)).version).toBe(2);

      await expect(
        controller.save(manager, {
          ...next,
          commandID: crypto.randomUUID(),
          version: 2,
          endpoint: "https://not-allowed.test/v1",
        }),
      ).rejects.toThrow("modelAllowedOrigins");
    });
  }, 60_000);

  test("role selection probes models, adopts settings atomically, fences superseded probes and settles abandoned usage", async () => {
    await withModelDb(async ({ database, manager, stored }) => {
      const slow = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      let status: ModelProbeResult["status"] = "ready";
      const observed: unknown[] = [];
      const controller = createModelConnections(
        database,
        memSecrets(stored),
        "role-probe-hmac-key",
        [],
        async ({ modelId, reasoningEffort }) => {
          observed.push({ modelId, reasoningEffort });
          if (modelId === "slow-model") {
            entered.resolve();
            await slow.promise;
          }
          return {
            status,
            modelId,
            toolCall: status === "ready",
            structuredOutput: status === "ready",
            limits: emptyLimits,
          };
        },
      );
      const select = (input: Parameters<typeof controller.selectRole>[1]) =>
        controller.selectRole(manager, input, new AbortController().signal);
      const settings = createModelSettingsController(database);

      try {
        const connection = await controller.save(manager, {
          commandID: crypto.randomUUID(),
          connectionID: crypto.randomUUID(),
          version: 0,
          provider: "openai",
          endpoint: null,
          apiKey: "test-openai-key",
        });

        const probeRole = (
          role: "planning" | "build",
          modelId: string,
          settingsVersion: number,
          extra: { commandID?: string; reasoningEffort?: "low" | "medium" | "high" | "max" } = {},
        ) =>
          select({
            commandID: extra.commandID ?? crypto.randomUUID(),
            settingsVersion,
            connectionID: connection.connectionID,
            version: 1,
            role,
            modelId,
            confirmInference: true,
            ...(extra.reasoningEffort ? { reasoningEffort: extra.reasoningEffort } : {}),
          });

        // Concurrent probes on version 0: fast wins, delayed slow probe settles as superseded.
        const pending = probeRole("planning", "slow-model", 0);
        await entered.promise;
        const fastCommandID = crypto.randomUUID();
        expect(
          (await probeRole("planning", "fast-model", 0, { commandID: fastCommandID })).status,
        ).toBe("ready");
        slow.resolve();
        expect((await pending).status).toBe("superseded");
        expect(await controller.roles(manager)).toContainEqual(
          expect.objectContaining({
            role: "planning",
            active: { connectionID: connection.connectionID, version: 1, modelId: "fast-model" },
            check: {
              commandID: fastCommandID,
              state: "finished",
              result: {
                status: "ready",
                modelId: "fast-model",
                toolCall: true,
                structuredOutput: true,
                limits: emptyLimits,
              },
            },
          }),
        );

        // Build role adopts model + OpenAI reasoning effort; unsupported probes leave settings unchanged.
        const buildCommandID = crypto.randomUUID();
        expect(
          (
            await probeRole("build", "owned-sol", 1, {
              commandID: buildCommandID,
              reasoningEffort: "high",
            })
          ).status,
        ).toBe("ready");
        const current = await settings.get();
        expect(current).toMatchObject({ planningModelId: "fast-model", buildModelId: "owned-sol" });
        expect(current.rules.build.reasoningEffort).toBe("high");

        status = "unsupported";
        await probeRole("build", "unsupported-model", current.version, { reasoningEffort: "max" });
        expect(await settings.get()).toEqual(current);
        expect(await controller.roles(manager)).toContainEqual(
          expect.objectContaining({
            role: "build",
            active: { connectionID: connection.connectionID, version: 1, modelId: "owned-sol" },
            check: {
              commandID: buildCommandID,
              state: "finished",
              result: {
                status: "ready",
                modelId: "owned-sol",
                toolCall: true,
                structuredOutput: true,
                limits: emptyLimits,
              },
            },
          }),
        );

        // Stale settingsVersion is rejected before probing.
        const callsBefore = observed.length;
        await expect(probeRole("planning", "stale-model", 0)).rejects.toThrow("changed");
        expect(observed).toHaveLength(callsBefore);

        // recover() settles expired unsettled probe usage operations without touching fresh ones.
        const expired = crypto.randomUUID();
        const fresh = crypto.randomUUID();
        for (const id of [expired, fresh])
          await database.client`INSERT INTO kabiro.usage_operation(id,project_id,user_id,purpose,engine,provider,model,created_at)
            VALUES(${`probe:${id}`},NULL,${manager},'probe','mastra','openai',${`model-${id}`},
              CASE WHEN ${id === fresh} THEN now() ELSE now()-interval '31 seconds' END)`;
        await controller.recover();
        const [expRow] =
          await database.client`SELECT outcome,settled_at FROM kabiro.usage_operation WHERE id=${`probe:${expired}`}`;
        const [freshRow] =
          await database.client`SELECT settled_at FROM kabiro.usage_operation WHERE id=${`probe:${fresh}`}`;
        expect(expRow?.["outcome"]).toBe("unknown");
        expect(expRow?.["settled_at"]).not.toBeNull();
        expect(freshRow?.["settled_at"]).toBeNull();
      } finally {
        slow.resolve();
      }
    });
  }, 60_000);
});

describe("model inheritance", () => {
  const systemModel = "system-model";
  const inheritanceModels = [systemModel, "project-model", "personal-model"];
  const inheritanceEnv = {
    planningModelId: systemModel,
    buildModelId: systemModel,
    models: inheritanceModels,
    baseURL: undefined,
    apiKey: undefined,
  };

  test(
    "scoped model commands enforce hierarchy, roles, Reset and CAS across restart",
    () =>
      withStartedFixture(
        async ({ proc, firstProcess, database, owned }) => {
          const settings = createModelSettingsController(database, inheritanceEnv);
          const adminCookie = await proc.signIn();
          const email = `model-manager-${crypto.randomUUID()}@kabiro.local`;
          await database.client`UPDATE auth."user" SET email = ${email} WHERE id = ${owned.userID}`;
          const cookie = await signInWithAdminPassword(database, proc.base, owned.userID, email);
          const headers = { cookie, origin: proc.base, "content-type": "application/json" };
          const projectID = owned.projectID;
          const read = async () =>
            (await serverCall(
              callKabiroFunction(proc.base, "getProjectModels", [projectID], headers),
            )) as InheritedModelSettingsView;
          const write = async (scope: "project" | "personal", body: unknown) => {
            const result = await decodeResponse<ServerResult<unknown>>(
              await fetch(
                await kabiroFunctionRequest(
                  proc.base,
                  scope === "personal" ? "savePersonalModels" : "saveProjectModels",
                  [projectID, body],
                  headers,
                ),
              ),
            );
            if (!result) throw new Error("Scoped model command returned no result");
            return result.ok ? 200 : result.status;
          };

          const initial = await read();
          expect(initial.canManageProject).toBe(false);
          expect(initial.effective.build.source).toBe("system");
          expect(await write("project", initial.project)).toBe(403);
          expect(
            await callKabiroFunction(proc.base, "getModelSettings", [], headers),
          ).toMatchObject({
            ok: false,
            status: 403,
          });
          expect(
            await callKabiroFunction(proc.base, "getProjectModels", [crypto.randomUUID()], headers),
          ).toMatchObject({ ok: false, status: 404 });

          await database.client`UPDATE kabiro.project_membership SET manage_project = true WHERE project_id = ${owned.projectID} AND user_id = ${owned.userID}`;
          const roleRule = {
            modelId: "project-model",
            models: ["project-model", "personal-model"],
            allowOverride: true,
          };
          const project = { ...initial.project, planning: roleRule, build: roleRule };
          expect(await write("project", project)).toBe(200);
          expect(await write("project", project)).toBe(409);
          expect((await read()).effective.build.source).toBe("project");

          const personal = {
            version: 0,
            planningModelId: "personal-model",
            buildModelId: "personal-model",
          };
          expect(await write("personal", { ...personal, userId: administrator })).toBe(400);
          expect(await write("personal", { ...personal, buildModelId: "system-model" })).toBe(409);
          expect(
            (await Promise.all([write("personal", personal), write("personal", personal)])).sort(),
          ).toEqual([200, 409]);
          const selected = await read();
          expect(selected.effective.build).toMatchObject({
            modelId: "personal-model",
            source: "personal",
          });
          expect(await settings.getInherited(owned.projectID, administrator)).toMatchObject({
            personal: { version: 0 },
            effective: { build: { modelId: "project-model" } },
          });

          await proc.kill(firstProcess);
          await proc.start();
          expect(await read()).toEqual(selected);
          expect(
            await write("personal", {
              ...selected.personal,
              planningModelId: null,
              buildModelId: null,
            }),
          ).toBe(200);
          expect((await read()).effective.build.source).toBe("project");

          expect(
            await write("project", {
              ...(await read()).project,
              build: { ...roleRule, allowOverride: false },
            }),
          ).toBe(200);
          expect(
            await write("personal", { ...(await read()).personal, buildModelId: "personal-model" }),
          ).toBe(409);
          expect((await read()).effective.build.lockedReason).toBe("Locked by Project Manager");

          expect(
            (
              await callKabiroFunction(
                proc.base,
                "saveModelSettings",
                [
                  {
                    version: 0,
                    planningModelId: "system-model",
                    buildModelId: "system-model",
                    rules: {
                      planning: { models: inheritanceModels, allowOverride: true },
                      build: { models: ["system-model"], allowOverride: false },
                    },
                  },
                ],
                { ...headers, cookie: adminCookie },
              )
            ).ok,
          ).toBe(true);
          const locked = await read();
          expect(locked.effective.build).toMatchObject({
            allowOverride: false,
            lockedReason: "Locked by System Manager",
            available: false,
          });
          expect(
            await write("project", {
              ...locked.project,
              build: { modelId: "personal-model", models: inheritanceModels, allowOverride: true },
            }),
          ).toBe(409);
          expect(
            await write("project", {
              ...locked.project,
              build: { modelId: null, models: null, allowOverride: null },
            }),
          ).toBe(200);
          const reset = await read();
          expect(reset.effective.build).toMatchObject({ modelId: "system-model", available: true });

          await database.client`DELETE FROM kabiro.project_membership WHERE project_id = ${owned.projectID} AND user_id = ${owned.userID}`;
          expect(
            await callKabiroFunction(proc.base, "getProjectModels", [projectID], headers),
          ).toMatchObject({ ok: false, status: 404 });
          expect(
            await write("personal", {
              ...reset.personal,
              planningModelId: null,
              buildModelId: null,
            }),
          ).toBe(404);
        },
        {
          KABIRO_PROJECT_AGENT_MODEL: systemModel,
          KABIRO_AGENT_MODEL_ID: systemModel,
          KABIRO_MODEL_IDS: inheritanceModels.join(","),
        },
        async (database, owned) => {
          const fixtureEmail = `build-turn-${owned.projectID.replaceAll("-", "").slice(0, 12)}@kabiro.local`;
          await database.client`UPDATE auth."user" SET email = ${fixtureEmail} WHERE id = ${owned.userID}`;
        },
      ),
    60_000,
  );

  test(
    "Build resolves the initiating human's model once; other viewers and settings cannot replace it",
    () =>
      withStartedFixture(
        async ({ database, owned }) => {
          const settings = createModelSettingsController(database, inheritanceEnv);
          await settings.setProject(owned.projectID, administrator, {
            version: 0,
            planning: { modelId: "project-model", models: null, allowOverride: null },
            build: { modelId: "project-model", models: null, allowOverride: null },
          });
          await settings.setPersonal(owned.projectID, owned.userID, {
            version: 0,
            planningModelId: "personal-model",
            buildModelId: "personal-model",
          });
          const requestedModels: string[] = [];
          await withMockHttpServer(
            async (request) => {
              const body = (await request.json()) as { model: string; stream?: boolean };
              requestedModels.push(body.model);
              const content = JSON.stringify({
                output: { kind: "answer", message: "Controlled planning response", citations: [] },
              });
              const common = { id: "chatcmpl-inherited-planning", created: 1, model: body.model };
              const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
              if (!body.stream)
                return Response.json({
                  ...common,
                  object: "chat.completion",
                  choices: [
                    { index: 0, message: { role: "assistant", content }, finish_reason: "stop" },
                  ],
                  usage,
                });
              const chunk = (delta: object, finish_reason: string | null, u?: object) =>
                `data: ${JSON.stringify({ ...common, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }], ...(u ? { usage: u } : {}) })}\n\n`;
              return new Response(
                `${chunk({ role: "assistant", content }, null)}${chunk({}, "stop", usage)}data: [DONE]\n\n`,
                { headers: { "content-type": "text/event-stream" } },
              );
            },
            ({ url }) =>
              withEnv(
                {
                  KABIRO_PROJECT_AGENT_MODEL: systemModel,
                  KABIRO_AGENT_MODEL_ID: systemModel,
                  KABIRO_MODEL_IDS: inheritanceModels.join(","),
                  KABIRO_MODEL_BASE_URL: `${url}/v1`,
                  KABIRO_MODEL_API_KEY: "owned-inheritance-test-key",
                  KABIRO_PLANNING_MODEL_BASE_URL: `${url}/v1`,
                  KABIRO_PLANNING_MODEL_API_KEY: "owned-inheritance-test-key",
                },
                async () => {
                  const commandId = crypto.randomUUID();
                  await createProjectAgentController(database).message(
                    owned.projectID,
                    undefined,
                    "Investigate inherited models",
                    owned.userID,
                    commandId,
                  );
                  expect(requestedModels).toEqual(["personal-model"]);
                  expect(
                    await createAgentTurnStore(database).getByCommand(commandId),
                  ).toMatchObject({
                    state: "completed",
                    authority: { modelId: "personal-model" },
                  });
                },
              ),
          );

          const admission = createChangeAdmission(database, (sql, ctx) =>
            settings.resolve("build", sql, ctx),
          );
          const turns = createAgentTurnStore(database);
          const first = await admission.admit(owned.changeID, owned.userID, {
            kind: "change-start",
            commandId: crypto.randomUUID(),
          });
          expect(first.turn.authority.modelId).toBe("personal-model");
          await failPendingTurn(turns, first.turn.id, "Owned model admission");
          await settings.setPersonal(owned.projectID, owned.userID, {
            version: 1,
            planningModelId: null,
            buildModelId: null,
          });
          await settings.set(
            {
              version: 0,
              planningModelId: "system-model",
              buildModelId: "system-model",
              rules: {
                planning: { models: inheritanceModels, allowOverride: false },
                build: { models: inheritanceModels, allowOverride: false },
              },
            },
            administrator,
          );
          const next = await admission.admit(owned.changeID, administrator, {
            kind: "change-prompt",
            commandId: crypto.randomUUID(),
            text: "Continue shared work",
          });
          expect(next.turn.authority.modelId).toBe("system-model");
          await failPendingTurn(turns, next.turn.id, "Owned shared admission");
          expect(
            await database.client.begin((sql) =>
              settings.resolve("planning", sql, {
                projectID: owned.projectID,
                userID: owned.userID,
              }),
            ),
          ).toBe("system-model");
          await database.client`DELETE FROM kabiro.project_membership WHERE project_id = ${owned.projectID} AND user_id = ${owned.userID}`;
          await expect(
            admission.admit(owned.changeID, owned.userID, {
              kind: "change-start",
              commandId: first.turn.commandId,
            }),
          ).rejects.toMatchObject({ code: "not-found" });
          await expect(
            admission.admit(owned.changeID, owned.userID, {
              kind: "change-prompt",
              commandId: crypto.randomUUID(),
              text: "No revoked admission",
            }),
          ).rejects.toMatchObject({ code: "not-found" });
          await expect(
            createProjectAgentController(database).message(
              owned.projectID,
              undefined,
              "No revoked planning",
              owned.userID,
              crypto.randomUUID(),
            ),
          ).rejects.toMatchObject({ code: "not-found" });
        },
        undefined,
        async (database, owned) => {
          await database.client`DELETE FROM kabiro.ticket_conversation WHERE project_id = ${owned.projectID} AND created_by = ${owned.userID}`;
        },
      ),
    60_000,
  );
});

describe("model relay media", () => {
  test("the admitted model can receive retained browser screenshots beyond the old text-only relay bound", async () => {
    const canvas = createCanvas(1280, 720);
    const ctx = canvas.getContext("2d");
    const image = ctx.createImageData(1280, 720);
    let seed = 41;
    for (let i = 0; i < image.data.length; i += 4) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      image.data[i] = seed & 255;
      image.data[i + 1] = (seed >>> 8) & 255;
      image.data[i + 2] = (seed >>> 16) & 255;
      image.data[i + 3] = 255;
    }
    ctx.putImageData(image, 0, 0);
    const jpeg = canvas.encodeSync("jpeg", 75);
    expect(jpeg.byteLength).toBeLessThan(2_000_000);
    const screenshot = {
      type: "input_image",
      image_url: `data:image/jpeg;base64,${jpeg.toString("base64")}`,
    };
    const content: unknown[] = [
      { type: "input_text", text: "Inspect the retained browser observations" },
    ];
    const body = () =>
      JSON.stringify({
        model: buildModelID,
        stream: true,
        reasoning: { effort: "medium" },
        input: [{ role: "user", content }],
      });
    while (Buffer.byteLength(body()) <= 4_194_304) content.push(screenshot);
    const payload = body();
    const uploadedPrefix = Promise.withResolvers<void>();
    const finishUpload = Promise.withResolvers<void>();
    let pending: Promise<Response> | undefined;
    let calls = 0;
    let revokeDuringDrain = false;

    await withOwnedResource(
      () => fixture(),
      (owned) =>
        withMockHttpServer(
          async (request) => {
            calls++;
            expect(request.headers.get("authorization")).toBe("Bearer owned-media-provider-key");
            expect(await request.text()).toBe(payload);
            return new Response("data: owned-browser-observation\n\n", {
              headers: { "content-type": "text/event-stream" },
            });
          },
          async ({ url }) => {
            try {
              const turn = await admitActiveRelayTurn(owned.database, owned, buildModelID);
              const secret = "owned-media-relay-secret";
              const epoch = async () => {
                const [row] = await owned.database.client<{ epoch: string }[]>`
                  SELECT COALESCE((meta->>'codingModelRequestEpoch')::bigint, 0)::text AS epoch FROM kabiro.agent_turn WHERE id=${turn.id}`;
                if (!row) throw new Error("Owned relay epoch missing");
                return BigInt(row.epoch);
              };
              const beforeEpoch = await epoch();
              const relay = createModelRelay(
                owned.database,
                secret,
                { baseURL: `${url}/v1`, apiKey: "owned-media-provider-key" },
                async (turnID, attemptID, sessionID) => {
                  expect(turnID).toBe(turn.id);
                  expect(attemptID).toBe(owned.attemptID);
                  const [intent] = await owned.database
                    .client`SELECT coding_session_id AS session_id FROM kabiro.agent_turn WHERE id=${turn.id}`;
                  expect(sessionID).toBe(intent?.["session_id"]);
                  if (revokeDuringDrain)
                    await owned.database
                      .client`UPDATE kabiro.change SET session_state='stopped',session_stop_pending=true WHERE id=${owned.changeID}`;
                },
              );
              const postRelay = (reqBody: BodyInit, headers: Record<string, string> = {}) =>
                relay(
                  new Request("http://kabiro.invalid/internal/model", {
                    method: "POST",
                    headers: {
                      authorization: `Bearer ${runtimeModelToken(secret, owned.attemptID, 1)}`,
                      ...headers,
                    },
                    body: reqBody,
                  }),
                  owned.attemptID,
                  "responses",
                );

              const response = await postRelay(payload, { "content-type": "application/json" });
              expect(response.status).toBe(200);
              expect(await response.text()).toBe("data: owned-browser-observation\n\n");
              expect(calls).toBe(1);
              expect(await epoch()).toBe(beforeEpoch + 1n);

              revokeDuringDrain = true;
              expect(
                (
                  await postRelay(
                    JSON.stringify({
                      model: buildModelID,
                      reasoning: { effort: "medium" },
                      input: [],
                    }),
                  )
                ).status,
              ).toBe(403);
              expect(calls).toBe(1);
              expect(await epoch()).toBe(beforeEpoch + 1n);

              revokeDuringDrain = false;
              await owned.database
                .client`UPDATE kabiro.change SET session_state='working',session_stop_pending=false WHERE id=${owned.changeID}`;
              let phase = 0;
              pending = postRelay(
                new ReadableStream({
                  async pull(controller) {
                    if (phase++ === 0)
                      controller.enqueue(new TextEncoder().encode(payload.slice(0, -1)));
                    else {
                      uploadedPrefix.resolve();
                      await finishUpload.promise;
                      controller.enqueue(new TextEncoder().encode(payload.slice(-1)));
                      controller.close();
                    }
                  },
                }),
              );
              await uploadedPrefix.promise;
              await owned.database
                .client`UPDATE kabiro.change SET session_state='stopped' WHERE id=${owned.changeID}`;
              finishUpload.resolve();
              expect((await pending).status).toBe(403);
              expect(calls).toBe(1);
              expect(await epoch()).toBe(beforeEpoch + 1n);
            } finally {
              finishUpload.resolve();
              await pending?.then((r) => r.body?.cancel()).catch(() => {});
            }
          },
        ),
    );
  }, 30_000);
});

describe("model settings", () => {
  const planning = "planning-original";
  const build = "build-original";
  const alternative = "approved-alternative";
  const settingsModels = [planning, build, alternative];
  const settingsEnv = {
    planningModelId: planning,
    buildModelId: build,
    models: settingsModels,
    baseURL: undefined,
    apiKey: undefined,
  };

  test("administrator commands enforce auth, origin, catalogue and CAS and survive restart", async () => {
    await withOwnedResource(
      () =>
        kabiroProcess(undefined, {
          KABIRO_PROJECT_AGENT_MODEL: planning,
          KABIRO_AGENT_MODEL_ID: build,
          KABIRO_MODEL_IDS: settingsModels.join(","),
        }),
      async (proc) => {
        const first = await proc.start();
        const cookie = await proc.signIn();
        const headers = { cookie, origin: proc.base, "content-type": "application/json" };
        const fn = <N extends Parameters<typeof callKabiroFunction>[1]>(
          name: N,
          args: unknown[],
          h: Record<string, string> = headers,
        ) => callKabiroFunction(proc.base, name, args as never, h);
        const rawFn = async (name: string, args: unknown[], h: Record<string, string> = headers) =>
          decodeResponse(await fetch(await kabiroFunctionRequest(proc.base, name, args, h)));

        expect(
          (await fetch(await kabiroFunctionRequest(proc.base, "getModelSettings", []))).status,
        ).toBe(401);
        const database = proc.connect();
        const outsider = crypto.randomUUID();
        const outsiderEmail = `nonadmin-${outsider}@kabiro.local`;
        try {
          await database.client`INSERT INTO auth."user"(id, name, email, email_verified) VALUES (${outsider}, 'Nonadministrator', ${outsiderEmail}, true)`;
          const outsiderCookie = await signInWithAdminPassword(
            database,
            proc.base,
            outsider,
            outsiderEmail,
          );
          expect(await fn("getModelSettings", [], { cookie: outsiderCookie })).toMatchObject({
            ok: false,
            status: 403,
          });
        } finally {
          await database.client.end();
        }

        const initial = (await serverCall(fn("getModelSettings", []))) as ModelSettingsView;
        expect(initial).toMatchObject({
          version: 0,
          source: "environment",
          planningModelId: planning,
          buildModelId: build,
        });
        expect(initial.rules.build.reasoningEffort).toBe("medium");
        expect(JSON.stringify(initial)).not.toContain("owned-unused-model-token");
        const body = {
          version: 0,
          planningModelId: alternative,
          buildModelId: alternative,
          rules: {
            ...initial.rules,
            build: { ...initial.rules.build, reasoningEffort: "high" as const },
          },
        };
        expect(
          await rawFn("saveModelSettings", [
            {
              ...body,
              rules: { ...body.rules, build: { ...body.rules.build, reasoningEffort: "none" } },
            },
          ]),
        ).toMatchObject({
          ok: false,
          status: 400,
        });
        expect(
          (
            await fetch(
              await kabiroFunctionRequest(proc.base, "saveModelSettings", [body], {
                ...headers,
                origin: "https://other.invalid",
              }),
            )
          ).status,
        ).toBe(403);
        expect(
          await fn("saveModelSettings", [{ ...body, buildModelId: "unapproved" }]),
        ).toMatchObject({
          ok: false,
          status: 409,
        });
        expect(
          await rawFn("saveModelSettings", [{ ...body, apiKey: "not-allowed" }]),
        ).toMatchObject({
          ok: false,
          status: 400,
        });
        const concurrent = await Promise.all([1, 2].map(() => fn("saveModelSettings", [body])));
        expect(concurrent.map((r) => (r.ok ? 200 : r.status)).sort()).toEqual([200, 409]);
        const saved = (await serverCall(fn("getModelSettings", []))) as ModelSettingsView;
        expect(saved).toMatchObject({ version: 1, source: "administrator" });
        expect(saved.rules.build.reasoningEffort).toBe("high");
        await proc.kill(first);
        await proc.start();
        expect(await serverCall(fn("getModelSettings", []))).toEqual(saved);
        for (const path of [
          "/api/model-settings",
          "/api/model-settings/check",
          "/api/model-connections",
        ])
          expect((await fetch(`${proc.base}${path}`, { headers })).status).toBe(404);
      },
    );
  }, 60_000);

  test(
    "admission freezes models across changed defaults and command replay",
    () =>
      withStartedFixture(
        async ({ proc, database, owned }) => {
          const settings = createModelSettingsController(database, settingsEnv);
          const admission = createChangeAdmission(database, (sql, ctx) =>
            settings.resolve("build", sql, ctx),
          );
          const turns = createAgentTurnStore(database);
          const commandId = crypto.randomUUID();
          const first = await admission.admit(owned.changeID, owned.userID, {
            kind: "change-start",
            commandId,
          });
          expect(first.turn.authority).toMatchObject({ modelId: build, codingReasoning: "medium" });
          const firstIntent = await admission.intent(first.turn.id);
          expect(firstIntent.text).toContain("Kabiro Build goal v1:");
          expect(firstIntent.text).not.toContain("kabiro-build-result");
          await failPendingTurn(turns, first.turn.id, "Owned admission only");

          await settings.set(
            {
              version: 0,
              planningModelId: alternative,
              buildModelId: alternative,
              rules: {
                planning: { models: settingsModels, allowOverride: true },
                build: { models: settingsModels, allowOverride: true, reasoningEffort: "high" },
              },
            },
            administrator,
          );
          await withOwnedResource(
            () => fixture(undefined, undefined, proc.connect()),
            async (another) => {
              const start = await createChangeAdmission(another.database, (sql, ctx) =>
                settings.resolve("build", sql, ctx),
              ).admit(another.changeID, another.userID, {
                kind: "change-start",
                commandId: crypto.randomUUID(),
                codingReasoning: "max",
              });
              expect(start.turn.authority).toMatchObject({
                modelId: alternative,
                codingReasoning: "max",
              });
              expect(start.turn.command).toMatchObject({ codingReasoning: "max" });
              await expect(
                createChangeAdmission(another.database, alternative).admit(
                  another.changeID,
                  another.userID,
                  {
                    kind: "change-start",
                    commandId: start.turn.command.commandId,
                    codingReasoning: "medium",
                  },
                ),
              ).rejects.toThrow("different input");
              await failPendingTurn(
                createAgentTurnStore(another.database),
                start.turn.id,
                "Owned model admission",
              );
              const updatedReasoning = await createChangeAdmission(
                another.database,
                alternative,
              ).admit(another.changeID, another.userID, {
                kind: "change-start",
                commandId: crypto.randomUUID(),
                codingReasoning: "medium",
              });
              expect(updatedReasoning.turn.authority).toMatchObject({ codingReasoning: "medium" });
            },
          );

          const withdrawn = createModelSettingsController(database, {
            ...settingsEnv,
            models: [planning, build],
          });
          await expect(
            database.client.begin((sql) =>
              withdrawn.resolve("build", sql, { projectID: owned.projectID, userID: owned.userID }),
            ),
          ).rejects.toThrow("no longer approved");
          const replay = await admission.admit(owned.changeID, owned.userID, {
            kind: "change-start",
            commandId,
          });
          expect(replay.turn.id).toBe(first.turn.id);
          expect(replay.turn.authority).toMatchObject({
            modelId: build,
            codingReasoning: "medium",
          });
          const next = await admission.admit(owned.changeID, owned.userID, {
            kind: "change-prompt",
            commandId: crypto.randomUUID(),
            text: "Continue",
          });
          expect(next.turn.authority).toMatchObject({
            modelId: alternative,
            codingReasoning: "high",
          });
          await failPendingTurn(turns, next.turn.id, "Owned admission only");

          await withEnv(
            {
              KABIRO_PROJECT_AGENT_MODEL: planning,
              KABIRO_MODEL_IDS: settingsModels.join(","),
              KABIRO_MODEL_BASE_URL: "http://127.0.0.1:9/v1",
            },
            async () => {
              const id = crypto.randomUUID();
              await createProjectAgentController(database)
                .message(owned.projectID, undefined, "Investigate only", owned.userID, id)
                .catch(() => {});
              expect((await turns.getByCommand(id))?.authority.modelId).toBe(alternative);
              await settings.set(
                { version: 1, planningModelId: planning, buildModelId: build },
                administrator,
              );
              expect((await turns.getByCommand(id))?.authority.modelId).toBe(alternative);
            },
          );
        },
        undefined,
        async (database, owned) => {
          await database.client`DELETE FROM kabiro.ticket_conversation WHERE project_id = ${owned.projectID} AND created_by = ${owned.userID}`;
        },
      ),
    60_000,
  );

  test("relay streams the active exact model and rejects revoked/runtime/token authority", () => {
    let calls = 0;
    const [inFlight, finishInFlight] = [
      Promise.withResolvers<void>(),
      Promise.withResolvers<void>(),
    ];
    return withStartedFixture(async ({ database, owned }) => {
      try {
        await withMockHttpServer(
          async (request) => {
            calls += 1;
            expect(request.headers.get("authorization")).toBe("Bearer owned-provider-key");
            expect(((await request.json()) as { model: string }).model).toBe(build);
            if (calls === 2) {
              inFlight.resolve();
              await finishInFlight.promise;
            }
            return new Response("data: owned-stream\n\n", {
              headers: {
                "content-type": "text/event-stream",
                "x-secret-header": "never-forward",
              },
            });
          },
          async ({ url }) => {
            await admitActiveRelayTurn(database, owned, build, 60_000);
            const secret = "owned-relay-secret";
            const attemptID = owned.attemptID;
            const relay = createModelRelay(database, secret, {
              baseURL: `${url}/v1`,
              apiKey: "owned-provider-key",
            });
            const req = (
              model = build,
              token = runtimeModelToken(secret, attemptID, 1),
              body = JSON.stringify({ model, stream: true, reasoning: { effort: "medium" } }),
            ) =>
              new Request("http://kabiro.invalid/internal/model", {
                method: "POST",
                headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
                body,
              });
            const callRelay = (r: Request, endpoint = "responses") => relay(r, attemptID, endpoint);

            for (const [r, endpoint, status] of [
              [req(alternative), "responses", 403],
              [req(build, "invalid"), "responses", 401],
              [req(build, runtimeModelToken(secret, attemptID, 2)), "responses", 401],
              [req(build, undefined, "not-json"), "responses", 400],
              [req(), "models", 404],
              [req(), "chat/completions", 403],
              [
                req(
                  build,
                  undefined,
                  JSON.stringify({
                    model: build,
                    reasoning: { effort: "medium" },
                    input: [{ type: "configuration_update", reasoning: { effort: "low" } }],
                  }),
                ),
                "responses",
                403,
              ],
            ] as const)
              expect((await callRelay(r, endpoint)).status).toBe(status);

            const oversized = req();
            oversized.headers.set("content-length", String(maximumHTTPRequestBytes + 1));
            expect((await callRelay(oversized)).status).toBe(413);
            let remaining = maximumHTTPRequestBytes;
            let cancelled = false;
            const whitespace = new TextEncoder().encode(" ".repeat(65_536));
            const streamed = new Request("http://kabiro.invalid/internal/model", {
              method: "POST",
              headers: { authorization: `Bearer ${runtimeModelToken(secret, attemptID, 1)}` },
              body: new ReadableStream({
                pull(controller) {
                  if (remaining > 0) {
                    controller.enqueue(whitespace);
                    remaining -= whitespace.byteLength;
                  } else controller.enqueue(new TextEncoder().encode("{}"));
                },
                cancel() {
                  cancelled = true;
                },
              }),
            });
            expect((await callRelay(streamed)).status).toBe(413);
            expect(cancelled).toBe(true);
            for (const effort of [undefined, "none", "low", "high"])
              expect(
                (
                  await callRelay(
                    req(build, undefined, JSON.stringify({ model: build, reasoning: { effort } })),
                  )
                ).status,
              ).toBe(403);
            expect(calls).toBe(0);

            const response = await callRelay(req());
            expect(response.status).toBe(200);
            expect(await response.text()).toBe("data: owned-stream\n\n");
            expect(response.headers.get("x-secret-header")).toBeNull();
            expect(calls).toBe(1);
            const dispatched = callRelay(req());
            await inFlight.promise;
            await database.client`UPDATE kabiro.change SET session_state = 'stopped' WHERE id = ${owned.changeID}`;
            expect((await callRelay(req())).status).toBe(403);
            expect(calls).toBe(2);
            finishInFlight.resolve();
            expect(await (await dispatched).text()).toBe("data: owned-stream\n\n");
          },
        );
      } finally {
        finishInFlight.resolve();
      }
    });
  }, 60_000);

  describe("managed model connection bootstrap", () => {
    test("bootstrap recognizes a managed Coding connection without deployment credentials or another probe", async () => {
      await withOwnedResource(
        () =>
          kabiroProcess(undefined, {
            KABIRO_MODEL_BASE_URL: "",
            KABIRO_MODEL_API_KEY: "",
            KABIRO_PLANNING_MODEL_BASE_URL: "",
            KABIRO_PLANNING_MODEL_API_KEY: "",
          }),
        async (host) => {
          const database = host.connect();
          const stored = new Map<string, StoredModelConnection>();
          let probes = 0;
          let reads = 0;
          const connections = createModelConnections(
            database,
            memSecrets(stored, () => {
              reads++;
            }),
            "owned-bootstrap-connection-key",
            [],
            async ({ modelId }) => {
              probes++;
              return {
                status: "ready",
                modelId,
                toolCall: true,
                structuredOutput: true,
                limits: emptyLimits,
              };
            },
          );
          try {
            await host.start();
            const cookie = await host.signIn();
            const bootstrap = () => authenticatedBootstrap(host.base, { cookie });
            const initial = await bootstrap();
            const userID = initial.session.user.id as string;
            expect(initial.modelRelayConfigured).toBe(false);
            const connectionID = crypto.randomUUID();
            await connections.save(userID, {
              commandID: crypto.randomUUID(),
              connectionID,
              version: 0,
              provider: "openai",
              endpoint: null,
              apiKey: "owned-model-bootstrap-not-a-real-key",
            });
            for (const role of ["planning", "build"] as const) {
              const settings = await createModelSettingsController(database).get();
              await connections.selectRole(
                userID,
                {
                  commandID: crypto.randomUUID(),
                  settingsVersion: settings.version,
                  connectionID,
                  version: 1,
                  role,
                  modelId: `owned-${role}-model`,
                  confirmInference: true,
                },
                new AbortController().signal,
              );
              const before = { probes, reads };
              expect((await bootstrap()).modelRelayConfigured).toBe(role === "build");
              expect({ probes, reads }).toEqual(before);
            }
            expect(probes).toBe(2);
          } finally {
            await database.client.end();
          }
        },
      );
    }, 60_000);
  });
});
