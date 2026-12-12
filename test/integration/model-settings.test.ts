import { describe, expect, test } from "bun:test";
import { modelSettingsView } from "#domain/models";
import { runtimeModelToken } from "#domain/runtime";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/agent/turn-store";
import { createModelConnections } from "../../apps/kabiro/src/agents/models/connections";
import { createModelSettingsController } from "../../apps/kabiro/src/agents/models/controller";
import { createModelRelay } from "../../apps/kabiro/src/agents/models/relay";
import type { StoredModelConnection } from "../../apps/kabiro/src/agents/models/secrets";
import { createProjectAgentController } from "../../apps/kabiro/src/agents/orchestrator/controller";
import { maximumHTTPRequestBytes } from "../../apps/kabiro/src/platform/server/http";
import { serverCall } from "../../apps/kabiro/src/platform/server-functions/result";
import { fixture } from "../fixtures/change-agent-turns";
import { kabiroProcess } from "../fixtures/kabiro-process";
import {
  authenticatedBootstrap,
  callKabiroFunction,
  decodeKabiroResponse as decodeResponse,
  kabiroFunctionRequest,
} from "../fixtures/server-functions";

const uid = () => crypto.randomUUID();
const planning = "planning-original";
const build = "build-original";
const alternative = "approved-alternative";
const models = [planning, build, alternative];
const environment = {
  planningModelId: planning,
  buildModelId: build,
  models,
  baseURL: undefined,
  apiKey: undefined,
};
const administrator = "01994a7d-0000-7000-8000-000000000001";

function withTempEnv(values: Record<string, string>) {
  const prev = Object.fromEntries(Object.keys(values).map((k) => [k, process.env[k]]));
  Object.assign(process.env, values);
  return () => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
}

test("administrator commands enforce auth, origin, catalogue and CAS and survive restart", async () => {
  const process = await kabiroProcess(undefined, {
    KABIRO_PROJECT_AGENT_MODEL: planning,
    KABIRO_AGENT_MODEL_ID: build,
    KABIRO_MODEL_IDS: models.join(","),
  });
  try {
    const first = await process.start();
    const cookie = await process.signIn();
    const headers = { cookie, origin: process.base, "content-type": "application/json" };
    const fn = <N extends Parameters<typeof callKabiroFunction>[1]>(
      name: N,
      args: unknown[],
      h: Record<string, string> = headers,
    ) => callKabiroFunction(process.base, name, args as never, h);
    const rawFn = async (name: string, args: unknown[], h: Record<string, string> = headers) =>
      decodeResponse(await fetch(await kabiroFunctionRequest(process.base, name, args, h)));

    expect(
      (await fetch(await kabiroFunctionRequest(process.base, "getModelSettings", []))).status,
    ).toBe(401);
    const database = process.connect();
    const outsider = uid(),
      outsiderEmail = `nonadmin-${outsider}@kabiro.local`;
    try {
      await database.client`INSERT INTO auth."user"(id, name, email, email_verified) VALUES (${outsider}, 'Nonadministrator', ${outsiderEmail}, true)`;
      await database.client`INSERT INTO auth.account(id, account_id, provider_id, user_id, password)
        SELECT ${uid()}, ${outsider}, 'credential', ${outsider}, password FROM auth.account WHERE user_id = ${administrator} AND provider_id = 'credential'`;
      const login = await fetch(`${process.base}/api/auth/sign-in/email`, {
        method: "POST",
        headers: { origin: process.base, "content-type": "application/json" },
        body: JSON.stringify({
          email: outsiderEmail,
          password: "owned-process-password-not-a-secret",
        }),
      });
      expect(login.status).toBe(200);
      const outsiderCookie = login.headers
        .getSetCookie()
        .map((i) => i.split(";")[0])
        .join("; ");
      expect(await fn("getModelSettings", [], { cookie: outsiderCookie })).toMatchObject({
        ok: false,
        status: 403,
      });
    } finally {
      await database.client.end();
    }

    const initial = modelSettingsView.parse(await serverCall(fn("getModelSettings", [])));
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
          await kabiroFunctionRequest(process.base, "saveModelSettings", [body], {
            ...headers,
            origin: "https://other.invalid",
          }),
        )
      ).status,
    ).toBe(403);
    expect(await fn("saveModelSettings", [{ ...body, buildModelId: "unapproved" }])).toMatchObject({
      ok: false,
      status: 409,
    });
    expect(await rawFn("saveModelSettings", [{ ...body, apiKey: "not-allowed" }])).toMatchObject({
      ok: false,
      status: 400,
    });
    const concurrent = await Promise.all([1, 2].map(() => fn("saveModelSettings", [body])));
    expect(concurrent.map((r) => (r.ok ? 200 : r.status)).sort()).toEqual([200, 409]);
    const saved = modelSettingsView.parse(await serverCall(fn("getModelSettings", [])));
    expect(saved).toMatchObject({ version: 1, source: "administrator" });
    expect(saved.rules.build.reasoningEffort).toBe("high");
    await process.kill(first);
    await process.start();
    expect(await serverCall(fn("getModelSettings", []))).toEqual(saved);
    for (const path of [
      "/api/model-settings",
      "/api/model-settings/check",
      "/api/model-connections",
    ])
      expect((await fetch(`${process.base}${path}`, { headers })).status).toBe(404);
  } finally {
    await process.dispose();
  }
}, 60_000);

test("admission freezes models across changed defaults and command replay", async () => {
  const process = await kabiroProcess();
  const database = process.connect();
  let owned: Awaited<ReturnType<typeof fixture>> | undefined;
  try {
    await process.start();
    owned = await fixture(undefined, undefined, database);
    const settings = createModelSettingsController(database, environment);
    const admission = createChangeAdmission(database, (sql, ctx) =>
      settings.resolve("build", sql, ctx),
    );
    const turns = createAgentTurnStore(database);
    const failPending = async (store: typeof turns, turnId: string, reason: string) => {
      const owner = await store.claimPending(turnId);
      if (!owner?.ownerToken) throw new Error("Owned turn was not claimed");
      await store.failPending(owner.id, owner.ownerToken, reason);
    };
    const commandId = uid();
    const first = await admission.admit(owned.changeID, owned.userID, {
      kind: "change-start",
      commandId,
    });
    expect(first.turn.authority).toMatchObject({ modelId: build, codingReasoning: "medium" });
    const firstIntent = await admission.intent(first.turn.id);
    expect(firstIntent.text).toContain("Kabiro Build goal v1:");
    expect(firstIntent.text).not.toContain("kabiro-build-result");
    await failPending(turns, first.turn.id, "Owned admission only");

    await settings.set(
      {
        version: 0,
        planningModelId: alternative,
        buildModelId: alternative,
        rules: {
          planning: { models, allowOverride: true },
          build: { models, allowOverride: true, reasoningEffort: "high" },
        },
      },
      administrator,
    );
    const another = await fixture(undefined, undefined, process.connect());
    try {
      const start = await createChangeAdmission(another.database, (sql, ctx) =>
        settings.resolve("build", sql, ctx),
      ).admit(another.changeID, another.userID, {
        kind: "change-start",
        commandId: uid(),
        codingReasoning: "max",
      });
      expect(start.turn.authority).toMatchObject({ modelId: alternative, codingReasoning: "max" });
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
      await failPending(
        createAgentTurnStore(another.database),
        start.turn.id,
        "Owned model admission",
      );
      const updatedReasoning = await createChangeAdmission(another.database, alternative).admit(
        another.changeID,
        another.userID,
        {
          kind: "change-start",
          commandId: uid(),
          codingReasoning: "medium",
        },
      );
      expect(updatedReasoning.turn.authority).toMatchObject({ codingReasoning: "medium" });
    } finally {
      await another.dispose();
    }

    const withdrawn = createModelSettingsController(database, {
      ...environment,
      models: [planning, build],
    });
    await expect(
      database.client.begin((sql) =>
        withdrawn.resolve("build", sql, {
          projectID: owned?.projectID ?? "",
          userID: owned?.userID ?? "",
        }),
      ),
    ).rejects.toThrow("no longer approved");
    const replay = await admission.admit(owned.changeID, owned.userID, {
      kind: "change-start",
      commandId,
    });
    expect(replay.turn.id).toBe(first.turn.id);
    expect(replay.turn.authority).toMatchObject({ modelId: build, codingReasoning: "medium" });
    const next = await admission.admit(owned.changeID, owned.userID, {
      kind: "change-prompt",
      commandId: uid(),
      text: "Continue",
    });
    expect(next.turn.authority).toMatchObject({ modelId: alternative, codingReasoning: "high" });
    await failPending(turns, next.turn.id, "Owned admission only");

    const restore = withTempEnv({
      KABIRO_PROJECT_AGENT_MODEL: planning,
      KABIRO_MODEL_IDS: models.join(","),
      KABIRO_MODEL_BASE_URL: "http://127.0.0.1:9/v1",
    });
    try {
      const id = uid();
      await createProjectAgentController(database)
        .message(owned.projectID, undefined, "Investigate only", owned.userID, id)
        .catch(() => {});
      expect((await turns.getByCommand(id))?.authority.modelId).toBe(alternative);
      await settings.set(
        { version: 1, planningModelId: planning, buildModelId: build },
        administrator,
      );
      expect((await turns.getByCommand(id))?.authority.modelId).toBe(alternative);
    } finally {
      restore();
    }
  } finally {
    try {
      if (owned) {
        await database.client`DELETE FROM kabiro.ticket_conversation WHERE project_id = ${owned.projectID} AND created_by = ${owned.userID}`;
        await owned.dispose();
      } else await database.client.end();
    } finally {
      await process.dispose();
    }
  }
}, 60_000);

test("relay streams the active exact model and rejects revoked/runtime/token authority", async () => {
  const process = await kabiroProcess();
  const database = process.connect();
  let owned: Awaited<ReturnType<typeof fixture>> | undefined;
  let calls = 0;
  const inFlight = Promise.withResolvers<void>(),
    finishInFlight = Promise.withResolvers<void>();
  const provider = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      calls += 1;
      expect(request.headers.get("authorization")).toBe("Bearer owned-provider-key");
      expect(((await request.json()) as { model: string }).model).toBe(build);
      if (calls === 2) {
        inFlight.resolve();
        await finishInFlight.promise;
      }
      return new Response("data: owned-stream\n\n", {
        headers: { "content-type": "text/event-stream", "x-secret-header": "never-forward" },
      });
    },
  });
  try {
    await process.start();
    owned = await fixture(undefined, undefined, database);
    const admitted = await createChangeAdmission(database, build).admit(
      owned.changeID,
      owned.userID,
      {
        kind: "change-start",
        commandId: uid(),
      },
    );
    const turns = createAgentTurnStore(database);
    const owner = await turns.claimPending(admitted.turn.id, 60_000);
    if (!owner?.ownerToken) throw new Error("Owned turn was not claimed");
    await turns.beginDispatch(owner.id, owner.ownerToken);
    await database.client`UPDATE kabiro.agent_turn SET coding_runtime_attempt_id = ${owned.attemptID} WHERE id = ${owner.id}`;
    await database.client`UPDATE kabiro.change SET session_active_turn_id = ${owner.id}, session_state = 'working',
      opencode_session_id = (SELECT coding_session_id FROM kabiro.agent_turn WHERE id = ${owner.id}) WHERE id = ${owned.changeID}`;
    const secret = "owned-relay-secret";
    const attemptID = owned.attemptID;
    const relay = createModelRelay(database, secret, {
      baseURL: `http://127.0.0.1:${provider.port}/v1`,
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
    let remaining = maximumHTTPRequestBytes,
      cancelled = false;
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
  } finally {
    finishInFlight.resolve();
    await provider.stop(true);
    try {
      if (owned) await owned.dispose();
      else await database.client.end();
    } finally {
      await process.dispose();
    }
  }
}, 60_000);

describe("managed model connection bootstrap", () => {
  test("bootstrap recognizes a managed Coding connection without deployment credentials or another probe", async () => {
    const host = await kabiroProcess(undefined, {
      KABIRO_MODEL_BASE_URL: "",
      KABIRO_MODEL_API_KEY: "",
      KABIRO_PLANNING_MODEL_BASE_URL: "",
      KABIRO_PLANNING_MODEL_API_KEY: "",
    });
    const database = host.connect();
    const stored = new Map<string, StoredModelConnection>();
    let probes = 0,
      reads = 0;
    const connections = createModelConnections(
      database,
      {
        configured: true,
        read: async (key) => {
          reads++;
          return stored.get(key);
        },
        create: async (key, value) => {
          stored.set(key, value);
        },
      },
      "owned-bootstrap-connection-key",
      [],
      async ({ modelId }) => {
        probes++;
        return {
          status: "ready",
          modelId,
          toolCall: true,
          structuredOutput: true,
          limits: { requests: null, tokens: null, remainingRequests: null, remainingTokens: null },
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
      const connectionID = uid();
      await connections.save(userID, {
        commandID: uid(),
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
            commandID: uid(),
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
      await host.dispose();
    }
  }, 60_000);
});
