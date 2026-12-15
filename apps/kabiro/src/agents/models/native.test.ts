import { afterEach, expect, test } from "bun:test";
import { Agent } from "@mastra/core/agent";
import { ModelRouterLanguageModel } from "@mastra/core/llm";
import { createTool } from "@mastra/core/tools";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import ts from "typescript";
import { z } from "zod";
import { type ModelConnectionView, modelProvider } from "#domain/models";
import { runtimeModelToken } from "#domain/runtime";
import {
  createMemorySecrets,
  uid,
  withEnv,
} from "../../../../../test/fixtures/integration-helpers";
import { fakeResponsesOutput } from "../../../../../test/support/fake-openai-responses";
import { t } from "../../app/i18n/client";
import { maximumHTTPRequestBytes } from "../../platform/server/http";
import * as cs from "./connection-state";
import { createModelConnections } from "./connections";
import { modelEnvironment } from "./controller";
import * as ep from "./execution-policy";
import * as nm from "./native";
import { modelProbeFailure, reportedModelLimits } from "./probe-result";
import { createModelRelay } from "./relay";
import { installationPlanningConnection } from "./resolver";
import type { StoredModelConnection } from "./secrets";

const servers: ReturnType<typeof Bun.serve>[] = [];
afterEach(async () => {
  while (servers.length) await servers.pop()?.stop(true);
});

type AgentCfg = ConstructorParameters<typeof Agent>[0];
const sig = () => AbortSignal.timeout(2000);
const pathOf = (r: Request) => new URL(r.url).pathname;
const provOf = (m: unknown) => typeof m === "object" && m !== null && Reflect.get(m, "provider");
const oaiLow = { openai: { reasoningEffort: "low", store: false } } as const;
const envKeys =
  "PLANNING_MODEL_BASE_URL PLANNING_MODEL_API_KEY PLANNING_MODEL_PROVIDER MODEL_BASE_URL MODEL_API_KEY MODEL_PROVIDER"
    .split(" ")
    .map((k) => `KABIRO_${k}`);
const mkEnv = (...vals: (string | undefined)[]) =>
  Object.fromEntries(envKeys.map((k, i) => [k, vals[i]]));

const serve = (fn: (req: Request, step: number) => Response | Promise<Response>) => {
  let hits = 0;
  const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (r) => fn(r, ++hits) });
  servers.push(s);
  return { url: `http://127.0.0.1:${s.port}/v1`, hits: () => hits };
};
const chatOk = (model: string, message: Record<string, unknown>, finish = "stop") => {
  const usage = { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 };
  const choices = [{ index: 0, message, finish_reason: finish }];
  return Response.json({ id: "c1", object: "chat.completion", created: 1, model, choices, usage });
};
const providerReply = (provider: string, model?: string) => {
  if (provider === "anthropic") {
    const content = [{ type: "text", text: "ok" }];
    const usage = { input_tokens: 3, output_tokens: 1 };
    const rest = { stop_reason: "end_turn", stop_sequence: null, usage };
    return Response.json({ id: "m1", type: "message", role: "assistant", model, content, ...rest });
  }
  if (provider === "google") {
    const candidates = [
      { content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" },
    ];
    const usageMetadata = { promptTokenCount: 3, candidatesTokenCount: 1, totalTokenCount: 4 };
    return Response.json({ candidates, usageMetadata });
  }
  return chatOk(model ?? "owned-model", { role: "assistant", content: "ok" });
};
const mkTool = (id: string, execute?: () => Promise<unknown>) =>
  createTool({
    id,
    description: id,
    inputSchema: z.object({}).strict(),
    ...(execute && { execute }),
  });
const mkAgent = (
  model: AgentCfg["model"],
  tools?: AgentCfg["tools"],
  extra?: Partial<AgentCfg>,
) => {
  const base = { id: "t", name: "t", instructions: "Brief.", model, maxRetries: 0 };
  return new Agent({ ...base, ...(tools && { tools }), ...extra });
};
const runAgent = (
  m: AgentCfg["model"],
  opts?: Record<string, unknown>,
  tools?: AgentCfg["tools"],
) => mkAgent(m, tools).generate("hi", { abortSignal: sig(), ...opts });

function makeRelay(failVault = false) {
  const [secret, attemptID] = ["s".repeat(40), uid()];
  const token = runtimeModelToken(secret, attemptID, 1);
  const modelConnection = failVault ? { connectionID: uid(), version: 1 } : null;
  const turn = {
    id: "turn-1",
    modelId: "owned",
    modelConnection,
    codingReasoning: failVault ? null : "medium",
    sessionID: "sess-1",
  };
  const from = () => ({
    where: async () => [{ generation: 1, changeId: "chg-1", workspaceId: null }],
    innerJoin: () => ({ where: async () => [turn] }),
  });
  const conns = failVault
    ? { resolve: async () => Promise.reject(new Error("vault unavailable")) }
    : undefined;
  const env = { baseURL: undefined, apiKey: undefined };
  const relay = createModelRelay(
    { db: { select: () => ({ from }) } } as never,
    secret,
    env,
    undefined,
    conns as never,
  );
  return (
    body?: BodyInit,
    init?: { signal?: AbortSignal; headers?: Record<string, string> },
    route: "responses" | "chat/completions" = "responses",
  ) => {
    const reqInit: RequestInit = {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, ...init?.headers },
      ...(body !== undefined && { body }),
      ...(init?.signal && { signal: init.signal }),
    };
    return relay(new Request("http://owned.invalid", reqInit), attemptID, route);
  };
}

test("catalogue, Responses/privacy policy, endpoints, limits, probe failures, and env defaults", async () => {
  const [cat, cat2] = await Promise.all([nm.providerCatalogue(), nm.providerCatalogue()]);
  expect([cat2 === cat, (await nm.providerCatalogue()) === cat]).toEqual([true, true]);
  expect(cat.map((e) => e.provider)).toEqual(["openai", "anthropic", "deepseek", "google"]);
  expect(cat.every((e) => e.models.length > 0)).toBe(true);
  for (const [provider, id] of [
    ["anthropic", "claude-haiku-4-5"],
    ["google", "gemini-2.5-flash"],
  ] as const) {
    const m = await nm.nativeModel({ provider, apiKey: "test" }, id);
    expect(m).toEqual({ id: `${provider}/${id}` as const, apiKey: "test" });
  }

  const byP = new Map(cat.map((e) => [e.provider, e.models]));
  expect(byP.get("google")).toContain("gemini-2.5-flash");
  expect(byP.get("openai")).toContain("gpt-4.1");
  const excluded = [
    ["google", "gemini-embedding-001 gemini-2.5-flash-preview-tts"],
    [
      "openai",
      "gpt-3.5-turbo gpt-4 gpt-4-turbo gpt-4o-2024-05-13 chatgpt-image-latest gpt-image-1 gpt-image-2 gpt-realtime-2.1 text-embedding-3-large text-embedding-3-small text-embedding-ada-002",
    ],
    ["anthropic", "claude-haiku-4-5-20251001"],
  ] as const;
  for (const [p, bad] of excluded)
    for (const id of bad.split(" ")) expect(byP.get(p)).not.toContain(id);

  const [opt, val, u] = [nm.modelProviderOptions, nm.validateModelEndpoint, { apiKey: "u" }];
  for (const id of ["gpt-6-luna", "gpt-6.1-sol", "gpt-6.1-sol-2026-09-29"])
    expect(provOf(await nm.nativeModel({ provider: "openai", apiKey: "u" }, id))).toBe(
      "openai.responses",
    );
  expect(opt(u, "gpt-6.1-sol-2026-09-29")).toEqual({ openai: { store: false } });
  expect(opt(u, "gpt-6-luna")).toEqual(oaiLow);
  const noOpt =
    "gpt-6.1-sol-2026-09-30 gpt-6-luna-2026-09-29 custom-sol-deployment gpt-6.1-sol-latest unknown-model toString";
  for (const id of noOpt.split(" ")) expect(opt(u, id)).toBeUndefined();
  expect(opt({ provider: "anthropic", apiKey: "u" }, "gpt-6.1-sol-2026-09-29")).toBeUndefined();

  expect(val({ provider: "anthropic", endpoint: null })).toBe("https://api.anthropic.com/v1");
  const badEps =
    "http://provider.test/v1 https://key@provider.test/v1 https://provider.test/v1?key=test https://provider.test/v1#key https://api.anthropic.com/proxy https://provider.test/%2e%2e/v1";
  for (const endpoint of badEps.split(" "))
    expect(() => val({ provider: "anthropic", endpoint })).toThrow();
  const priv = { provider: "openai" as const, endpoint: "https://private.test/v1" };
  expect(() => val(priv)).toThrow("modelAllowedOrigins");
  expect(val({ ...priv, endpoint: `${priv.endpoint}/` }, ["https://private.test"])).toBe(
    priv.endpoint,
  );

  const nulls = { requests: null, tokens: null, remainingRequests: null, remainingTokens: null };
  expect(reportedModelLimits(undefined)).toEqual(nulls);
  const limHdrs = {
    "X-RateLimit-Limit-Tokens": "2000",
    "x-ratelimit-remaining-tokens": "0",
    "x-ratelimit-limit-requests": "-1",
    "x-ratelimit-remaining-requests": "9007199254740992",
  };
  expect(reportedModelLimits(limHdrs)).toEqual({ ...nulls, tokens: 2000, remainingTokens: 0 });
  expect(reportedModelLimits({ "anthropic-ratelimit-requests-limit": "50" }).requests).toBe(50);

  const tSig = AbortSignal.abort(new DOMException("expired", "TimeoutError"));
  for (const [err, s, exp] of [
    [{ cause: { statusCode: 401, message: "secret" } }, undefined, "invalid-credentials"],
    [{ statusCode: 403 }, undefined, "model-denied"],
    [{ statusCode: 429 }, undefined, "rate-limited"],
    [{ statusCode: 400 }, undefined, "unsupported"],
    [new Error("secret"), undefined, "unavailable"],
    [{}, AbortSignal.abort(), "stopped"],
    [{}, tSig, "timeout"],
  ] as const)
    expect(modelProbeFailure(err, s)).toBe(exp);

  const keys = "PROJECT_AGENT_MODEL AGENT_MODEL_ID MODEL_BASE_URL MODEL_API_KEY".split(" ");
  for (const v of ["", "   "])
    await withEnv(Object.fromEntries(keys.map((k) => [`KABIRO_${k}`, v])), () => {
      const e = modelEnvironment();
      const got = [e.planningModelId, e.buildModelId, e.baseURL, e.apiKey];
      expect(got).toEqual(["kabiro-planning-model", "kabiro-coding-model", undefined, undefined]);
    });
});

test("Mastra URL overrides select compatible Chat and keep credentials out of spans", async () => {
  for (const p of modelProvider.options) {
    const r = new ModelRouterLanguageModel({
      id: `${p}/m`,
      url: "https://owned.invalid/v1",
      apiKey: "owned-key",
      headers: { "x-h": "owned-secret" },
    });
    expect([await r.resolveApiProviderId(), "config" in r.serializeForSpan()]).toEqual([
      `${p}.chat`,
      false,
    ]);
    const s = JSON.stringify(r.serializeForSpan());
    for (const bad of ["owned.invalid", "owned-key", "owned-secret"]) expect(s).not.toContain(bad);
  }
});

test.each(["gpt-6-luna", "gpt-6.1-sol", "gpt-6.1-sol-2026-09-29"])(
  "Mastra explicit Responses sends %s tools, options and headers privately",
  async (modelID) => {
    const s = serve(async (req) => {
      const b = await req.json();
      const gotH = [pathOf(req), req.headers.get("authorization"), req.headers.get("x-h")];
      expect(gotH).toEqual(["/v1/responses", "Bearer owned-router-key", "owned-header"]);
      const gotB = [b.model, b.store, b.reasoning.effort, b.tools[0].name];
      expect(gotB).toEqual([modelID, false, "low", "owned_tool"]);
      const item = {
        id: "i1",
        call_id: "c1",
        type: "function_call" as const,
        name: "owned_tool",
        arguments: "{}",
      };
      if (b.stream) return fakeResponsesOutput(item);
      const usage = { input_tokens: 3, output_tokens: 2 };
      const body = {
        id: "r1",
        created_at: 1,
        status: "completed",
        model: modelID,
        output: [item],
        error: null,
        incomplete_details: null,
        usage,
      };
      return Response.json(body);
    });
    const router = new ModelRouterLanguageModel({
      id: `openai/${modelID}`,
      url: s.url,
      api: "responses",
      apiKey: "owned-router-key",
      headers: { "x-h": "owned-header" },
    });
    expect(await router.resolveApiProviderId()).toBe("openai.responses");
    const opts = { maxSteps: 1, providerOptions: oaiLow };
    const res = await runAgent(router, opts, { owned_tool: mkTool("owned_tool") });
    expect([res.toolCalls.length, s.hits()]).toEqual([1, 1]);
  },
);

test("Mastra compatible Chat vs native OpenAI limits and DeepSeek V4 reasoning history", async () => {
  const pair = async (provider: "openai" | "deepseek", id: string, url: string) => [
    { id: `${provider}/${id}` as const, url, apiKey: "k" },
    await nm.nativeModel({ provider, baseURL: url, apiKey: "k" }, id),
  ];
  const chatBodies: Record<string, unknown>[] = [];
  const chat = serve(async (req) => {
    const b = await req.json();
    chatBodies.push(b);
    const got = [pathOf(req), req.headers.get("authorization"), b.store, b.reasoning_effort];
    expect(got).toEqual(["/v1/chat/completions", "Bearer k", false, "low"]);
    return chatOk(b.model, { role: "assistant", content: "ok" });
  });
  for (const m of await pair("openai", "gpt-5.6-terra", chat.url))
    await runAgent(m, { modelSettings: { maxOutputTokens: 64 }, providerOptions: oaiLow });
  expect(chatBodies.map((b) => [b["max_tokens"], b["max_completion_tokens"]])).toEqual([
    [64, undefined],
    [undefined, 64],
  ]);

  const dsBodies: { messages: { role: string; reasoning_content?: string }[] }[] = [];
  const ds = serve(async (req) => {
    const b = await req.json();
    dsBodies.push(b);
    const got = [pathOf(req), req.headers.get("authorization")];
    expect(got).toEqual(["/v1/chat/completions", "Bearer k"]);
    const tc = dsBodies.length % 2 === 1;
    const tool_calls = [
      { id: "t1", type: "function", function: { name: "owned_tool", arguments: "{}" } },
    ];
    const msg = { role: "assistant", content: tc ? "" : "ok", ...(tc && { tool_calls }) };
    return chatOk("deepseek-v4-pro", msg, tc ? "tool_calls" : "stop");
  });
  const dsTool = { owned_tool: mkTool("owned_tool", async () => ({ value: "v" })) };
  for (const m of await pair("deepseek", "deepseek-v4-pro", ds.url))
    expect((await runAgent(m, { maxSteps: 2 }, dsTool)).text).toBe("ok");
  expect(dsBodies).toHaveLength(4);
  const asst = (i: number) => dsBodies[i]?.messages.find((m) => m.role === "assistant");
  expect(asst(1)).not.toHaveProperty("reasoning_content");
  expect(asst(3)).toMatchObject({ reasoning_content: "" });
});

test.each(["../learning/worker.ts", "../../integrations/monitoring/worker-diagnose.ts"])(
  "%s background model resolution explicitly excludes personal configuration",
  async (path) => {
    const code = await Bun.file(new URL(path, import.meta.url)).text();
    const src = ts.createSourceFile(path, code, ts.ScriptTarget.Latest, true);
    const calls: ts.CallExpression[] = [];
    const visit = (n: ts.Node) => {
      if (
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        n.expression.name.text === "resolve"
      ) {
        const r = n.expression.expression;
        const recv = ts.isIdentifier(r)
          ? r.text
          : ts.isPropertyAccessExpression(r)
            ? r.name.text
            : "";
        if (recv === "models") calls.push(n);
      }
      ts.forEachChild(n, visit);
    };
    visit(src);
    expect(calls).toHaveLength(1);
    const ctx = calls[0]?.arguments[2];
    if (!ctx || !ts.isObjectLiteralExpression(ctx)) throw new Error("Explicit context required");
    const isPersonal = (x: ts.ObjectLiteralElementLike) =>
      ts.isPropertyAssignment(x) && ts.isIdentifier(x.name) && x.name.text === "personal";
    const p = ctx.properties.find(isPersonal);
    if (!p || !ts.isPropertyAssignment(p)) throw new Error("Must exclude personal");
    expect(p.initializer.kind).toBe(ts.SyntaxKind.FalseKeyword);
  },
);

test.each([
  [
    [" https://p.test/v1/ ", " p-key ", " anthropic ", "https://s.test/v1", "s-key", "openai"],
    { ok: { provider: "anthropic", baseURL: "https://p.test/v1", apiKey: "p-key" } },
  ],
  [
    [" ", "", " ", "https://s.test/v1/", "s-key", "deepseek"],
    { ok: { provider: "deepseek", baseURL: "https://s.test/v1", apiKey: "s-key" } },
  ],
  [
    [undefined, "p-key", undefined, "https://s.test/v1/", "s-key"],
    { ok: { provider: "openai", baseURL: "https://s.test/v1", apiKey: "p-key" } },
  ],
  [
    [undefined, "", undefined, "https://private-host.test/v1", ""],
    { msg: "The Planning model is not configured", is503: true, secret: "private-host" },
  ],
  [
    [undefined, "   ", undefined, "https://private-host.test/v1", "   "],
    { msg: "The Planning model is not configured", is503: true, secret: "private-host" },
  ],
  [
    [undefined, "owned-private-key", "unsupported", undefined, undefined, "openai"],
    { secret: "owned-private-key" },
  ],
] as const)("installationPlanningConnection env case %#", async (vals, spec) => {
  await withEnv(mkEnv(...vals), () => {
    if ("ok" in spec) return void expect(installationPlanningConnection()).toEqual(spec.ok);
    let cause: unknown;
    try {
      installationPlanningConnection();
    } catch (c) {
      cause = c;
    }
    expect(cause).toBeDefined();
    if ("msg" in spec) expect(String(cause)).toContain(spec.msg);
    if ("is503" in spec) expect(cause).toMatchObject({ code: "unavailable", status: 503 });
    expect(String(cause)).not.toContain(spec.secret);
  });
});

test.each(modelProvider.options)(
  "%s installation Planning permits native endpoint and retains native protocol/auth",
  async (provider) => {
    await withEnv(mkEnv(undefined, "owned-native-key", provider), async () => {
      const conn = installationPlanningConnection();
      expect(conn).toEqual({ provider, apiKey: "owned-native-key" });
      const mid = provider === "openai" ? "gpt-6-luna" : "owned-model";
      const model = await nm.nativeModel(conn, mid);
      if (provider === "openai") {
        expect(provOf(model)).toBe("openai.responses");
        expect(nm.modelProviderOptions(conn, mid)).toEqual(oaiLow);
      } else {
        expect(model).toEqual({ id: `${provider}/${mid}` as const, apiKey: "owned-native-key" });
        expect(nm.modelProviderOptions(conn, mid)).toBeUndefined();
      }
    });

    const [isAnth, isGoogle] = [provider === "anthropic", provider === "google"];
    const meta = isAnth
      ? ["/v1/messages", "x-api-key", "authorization", "owned-native-key"]
      : isGoogle
        ? [
            "/v1/models/owned-model:generateContent",
            "x-goog-api-key",
            "authorization",
            "owned-native-key",
          ]
        : ["/v1/chat/completions", "authorization", "x-api-key", "Bearer owned-native-key"];
    const [expPath, hdr, abs, expAuth] = meta as [string, string, string, string];
    const srv = serve(async (req) => {
      const b = (await req.json()) as { model?: string };
      if (!isGoogle) expect(b.model).toBe("owned-model");
      const got = [pathOf(req), req.headers.get(hdr), req.headers.get(abs)];
      expect(got).toEqual([expPath, expAuth, null]);
      return providerReply(provider, b.model);
    });
    await withEnv(mkEnv(srv.url, "owned-native-key", provider), async () => {
      const model = await nm.nativeModel(installationPlanningConnection(), "owned-model");
      expect([(await runAgent(model)).text, srv.hits()]).toEqual(["ok", 1]);
    });
  },
);

test.each([
  [6000, true],
  [9000, false],
] as const)("native step input counts provider prompt once (%i bytes)", async (len, ok) => {
  const srv = serve(() => chatOk("owned-input-bound", { role: "assistant", content: "Known" }));
  const model = await nm.nativeModel({ baseURL: srv.url, apiKey: "k" }, "owned-input-bound");
  const guard = ep.nativeStepGuard({ signal: sig(), maxInputBytes: 8192 });
  const opts = { maxSteps: 1, modelSettings: { maxRetries: 0 }, prepareStep: guard };
  const agent = mkAgent(model, undefined, { ...ep.nativeAgentPolicy, instructions: "Known." });
  const run = agent.generate("x".repeat(len), opts);
  if (ok) expect((await run).text).toBe("Known");
  else await expect(run).rejects.toThrow("Model input bound reached");
  expect(srv.hits()).toBe(ok ? 1 : 0);
});

test("multimodal bounds, policy tool-loop budget, and rejection classification", async () => {
  const guard = ep.nativeStepGuard({ signal: sig(), maxInputBytes: 1024, maxMediaBytes: 2048 });
  const chk = (messages: unknown[]) => guard({ messages, systemMessages: [] });
  const img = (n: number) => ({
    type: "image-data",
    mediaType: "image/jpeg",
    data: Buffer.alloc(n, 1).toString("base64"),
  });
  const png = (n: number) => [
    { role: "user", content: [{ type: "file", mediaType: "image/png", data: Buffer.alloc(n, 1) }] },
  ];
  const [okImg, okPng] = [img(1200), png(1200)];
  await chk([{ role: "tool", content: [okImg] }]);
  expect(okImg.data.length).toBeGreaterThan(1024);
  const rawBuf = okPng[0]?.content[0]?.data;
  expect(
    ep.nativeInputSize({ messages: okPng, systemMessages: [], maxMediaBytes: 2048 }),
  ).toMatchObject({ mediaBytes: 1200 });
  await chk(okPng);
  expect(okPng[0]?.content[0]?.data).toBe(rawBuf);
  const over = [
    [{ role: "user", content: "x".repeat(1025) }],
    [{ role: "tool", content: [img(3000)] }],
    png(3000),
  ];
  for (const m of over) await expect(chk(m)).rejects.toBeInstanceOf(ep.ModelExecutionBoundError);

  const tc = { id: "c1", type: "function", function: { name: "read", arguments: "{}" } };
  const srv = serve(() =>
    chatOk("owned-policy", { role: "assistant", tool_calls: [tc] }, "tool_calls"),
  );
  const model = await nm.nativeModel({ baseURL: srv.url, apiKey: "k" }, "owned-policy");
  const agent = mkAgent(
    model,
    { read: mkTool("r", async () => "Known") },
    { ...ep.nativeAgentPolicy, instructions: "Read" },
  );
  expect(await agent.listErrorProcessors()).toEqual([]);
  const requests = { remaining: 1 };
  const prepareStep = ep.nativeStepGuard({ signal: sig(), requests, maxInputBytes: 8192 });
  const gen = agent.generate("Read", {
    maxSteps: 4,
    modelSettings: { maxRetries: 0 },
    prepareStep,
  });
  await expect(gen).rejects.toThrow("Model requests bound reached");
  expect([srv.hits(), requests.remaining]).toEqual([1, 0]);

  const reqMsg = "Model requests bound reached. No additional provider request was started.";
  for (const [v, exp] of [
    [new ep.ModelExecutionBoundError("input"), "input"],
    [{ cause: { name: "ModelExecutionBoundError", message: reqMsg } }, "requests"],
    [{ name: "Error", message: "private provider failure" }, undefined],
    [{ name: "ModelExecutionBoundError", message: "Unrecognized detail" }, undefined],
  ] as const)
    expect(ep.modelExecutionBound(v)).toBe(exp);
  for (const [v, exp] of [
    [{ cause: { statusCode: 429 } }, true],
    [{ cause: { statusCode: 401 } }, true],
    [{ statusCode: 503 }, false],
    [new DOMException("Timeout", "TimeoutError"), false],
  ] as const)
    expect(ep.knownModelRejection(v)).toBe(exp);
  const tiny = ep.nativeStepGuard({ signal: sig(), maxInputBytes: 10 });
  await expect(tiny({ messages: ["large input"], systemMessages: [] })).rejects.toBeInstanceOf(
    ep.ModelExecutionBoundError,
  );
});

test("runAiSdkLoop cancels leaked streams on error and feeds malformed tool JSON back to model", async () => {
  let cancelled = false;
  type LoopIn = Parameters<typeof ep.runAiSdkLoop>[0];
  const runLoop = (model: unknown, extra: Partial<LoopIn>) => {
    const base = {
      model: model as ep.AiSdkLanguageModel,
      system: "sys",
      prompt: "hi",
      abortSignal: sig(),
      maxSteps: 1,
    };
    return ep.runAiSdkLoop({ ...base, ...extra });
  };
  const stream = new ReadableStream({
    start: (c) => c.enqueue({ type: "error", error: new Error("upstream stream broke") }),
    cancel: () => {
      cancelled = true;
    },
  });
  await expect(runLoop({ doStream: async () => ({ stream }) }, { stream: true })).rejects.toThrow(
    "upstream stream broke",
  );
  expect(cancelled).toBe(true);

  let [step, executed] = [0, 0];
  const s1 = {
    content: [{ type: "tool-call", toolCallId: "tc-1", toolName: "echo", input: "{bad" }],
    finishReason: "tool-calls",
    usage: {},
  };
  const s2 = { content: [{ type: "text", text: "recovered" }], finishReason: "stop", usage: {} };
  const execute = async () => {
    executed += 1;
    return "ok";
  };
  const tools = {
    echo: { description: "echo", inputSchema: z.object({ text: z.string() }), execute },
  };
  const out = await runLoop(
    { doGenerate: async () => (++step === 1 ? s1 : s2) },
    { maxSteps: 3, tools },
  );
  const tr = out.steps[0]?.toolResults[0];
  expect([out.text, executed]).toEqual(["recovered", 0]);
  expect(tr).toMatchObject({ toolCallId: "tc-1", toolName: "echo", isError: true });
  expect(String(tr?.result)).toContain("Invalid JSON");
});

test.each([
  ['{"model":"owned","reasoning":{"effort":"medium"}}', 503, true],
  ['{"model":"owned","reasoning":{"effort":"low"}}', 403, true],
  ['{"model":"owned","reasoning":{"effort":null}}', 403, true],
  ['{"model":"owned","reasoning":"medium"}', 403, true],
  [undefined, 400, false],
  ['{"model":"owned"} {}', 400, false],
  ['{"model":"owned"', 400, false],
  ["\uFEFF{}", 400, false],
  ["[", 400, false],
  [new Uint8Array([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d]), 400, false],
] as const)(
  "relay validates streamed controls and rejects bad JSON/UTF-8: %#",
  async (body, status, streamed) => {
    let payload: BodyInit | undefined = body;
    if (streamed && typeof body === "string") {
      const bytes = new TextEncoder().encode(body);
      let i = 0;
      const pull = (c: ReadableStreamDefaultController<Uint8Array>) =>
        i === bytes.byteLength ? c.close() : c.enqueue(bytes.subarray(i, ++i));
      payload = new ReadableStream({ pull });
    }
    expect((await makeRelay()(payload)).status).toBe(status);
  },
);

test("relay HTTP byte overflow, content-length guard, cancellation, and 502 on connection failure", async () => {
  const send = makeRelay();
  const chunk = new Uint8Array(1024 * 1024);
  let sent = 0;
  const oversized = new ReadableStream<Uint8Array>({
    pull(c) {
      if (sent > maximumHTTPRequestBytes) return c.close();
      sent += chunk.byteLength;
      c.enqueue(chunk);
    },
  });
  const overLen = { headers: { "content-length": String(maximumHTTPRequestBytes + 1) } };
  const s413 = [(await send('{"model":"owned"}', overLen)).status, (await send(oversized)).status];
  expect(s413).toEqual([413, 413]);

  const [abort, started] = [new AbortController(), Promise.withResolvers<void>()];
  let cancelled = false;
  const stream = new ReadableStream({
    start: (c) => {
      c.enqueue(new TextEncoder().encode('{"model":"owned"'));
      started.resolve();
    },
    cancel: () => {
      cancelled = true;
    },
  });
  const reading = send(stream, { signal: abort.signal });
  await started.promise;
  abort.abort();
  expect([(await reading).status, cancelled]).toEqual([400, true]);

  const res = await makeRelay(true)('{"model":"owned"}', undefined, "chat/completions");
  expect([res.status, await res.json()]).toEqual([502, { error: "Model provider is unavailable" }]);
});

test("connectionLabel, catalogue upsert, role access status, and save error formatting", () => {
  const sample: ModelConnectionView = {
    connectionID: "abcdef123456",
    version: 3,
    provider: "openai",
    endpoint: "https://my-resource.openai.azure.com/openai/v1",
    configured: true,
  };
  const anthView = { connectionID: "1234567890", provider: "anthropic" as const, endpoint: null };
  expect([cs.connectionLabel(sample), cs.connectionLabel(anthView)]).toEqual([
    "Azure · my-resource · abcdef",
    "anthropic · 123456",
  ]);

  const lims = { requests: null, tokens: null, remainingRequests: null, remainingTokens: null };
  const readyRole: cs.Catalogue["roles"][number] = {
    role: "planning",
    active: { connectionID: sample.connectionID, version: 3, modelId: "gpt-6" },
    check: {
      commandID: "00000000-0000-4000-8000-000000000001",
      state: "finished",
      result: {
        status: "ready",
        modelId: "gpt-6",
        toolCall: true,
        structuredOutput: true,
        limits: lims,
      },
    },
  };
  for (const [checking, active, deploymentConfigured, exp] of [
    [true, undefined, false, "Checking access…"],
    [false, undefined, false, "Not configured"],
    [false, undefined, true, "Access not checked"],
    [false, readyRole, false, t("settingsCore.modelsStatusChecked")],
  ] as const) {
    const got = cs.describeRoleAccessStatus({
      checking,
      active,
      deploymentConfigured,
      endpoint: null,
    });
    expect(got).toBe(exp);
  }
  const cat: cs.Catalogue = { providers: [], connections: [sample], roles: [], deployment: [] };
  const up = cs.upsertCatalogueConnection(cat, { ...sample, version: 4 });
  expect(up?.connections.map((c) => c.version)).toEqual([4]);

  const errCases = [
    [
      new Error("Sign in again before changing protected settings"),
      true,
      t("settingsCore.reauthDescription"),
    ],
    [new Error("Model endpoint must use HTTPS"), false, "Model endpoint must use HTTPS"],
    ["unexpected", false, t("settingsCore.modelsSaveConnectionFailed")],
  ] as const;
  for (const [c, fresh, exp] of errCases) {
    const got = [cs.isFreshAuthRequiredError(c), cs.formatConnectionSaveError(c)];
    expect(got).toEqual([fresh, exp]);
  }
});

test("model connection resolve() isolates cache by version, rejects version mismatch, and invalidates all versions on save()", async () => {
  const [dialect, connA, connB, managerID] = [new PgDialect(), uid(), uid(), uid()];
  const rows: Array<{
    connectionId: string;
    version: number;
    provider: "openai" | "anthropic";
    endpoint: string;
    secretKey: string;
  }> = [];
  const stored = new Map<string, StoredModelConnection>();
  for (const [id, version, provider, apiKey] of [
    [connA, 1, "openai", "secret-a-v1"],
    [connA, 2, "openai", "secret-a-v2"],
    [connB, 1, "anthropic", "secret-b-v1"],
  ] as const) {
    const [endpoint, secretKey] = [`https://api.${provider}.com/v1`, `models/${id}/v${version}`];
    rows.push({ connectionId: id, version, provider, endpoint, secretKey });
    stored.set(secretKey, { commandID: uid(), connectionID: id, provider, endpoint, apiKey });
  }
  let [dbReads, secretReads, mismatch] = [0, 0, false];
  const accs = [
    { id: managerID, disabledAt: null, directoryDisabledAt: null, administratorSince: new Date() },
  ];
  const accRes = () => Object.assign(Promise.resolve(accs), { for: () => Promise.resolve(accs) });
  const query = async (condition: SQL) => {
    dbReads += 1;
    const { params } = dialect.sqlToQuery(condition);
    const id = String(params[1] ?? "");
    const ver = typeof params[2] === "number" ? params[2] : undefined;
    if (mismatch) {
      const hit = rows.find((r) => r.connectionId === id);
      return hit ? [{ ...hit, version: hit.version + 100 }] : [];
    }
    return rows
      .filter((r) => r.connectionId === id && (ver === undefined || r.version === ver))
      .sort((a, b) => b.version - a.version)
      .slice(0, 1);
  };
  type Ins = {
    connectionId: string;
    connectionVersion: number;
    settings: Omit<(typeof rows)[number], "connectionId" | "version">;
  };
  const fakeDb = {
    select: () => ({
      from: () => ({
        innerJoin: () => ({ where: accRes }),
        where: (c: SQL) => ({ orderBy: () => ({ limit: () => query(c) }) }),
      }),
    }),
    insert: () => ({
      values: async ({ connectionId, connectionVersion: version, settings }: Ins) =>
        void rows.push({ connectionId, version, ...settings }),
    }),
  };
  const client = Object.assign(fakeDb, {
    begin: async <T>(fn: (tx: unknown) => Promise<T>) => fn(fakeDb),
  });
  const onRead = () => {
    secretReads += 1;
  };
  const conns = createModelConnections(
    { db: fakeDb, client } as never,
    createMemorySecrets(stored, { onRead }),
    "test-signing-key",
  );
  const keyOf = async (id: string, ver?: number) => (await conns.resolve(id, ver)).apiKey;
  const unavail = "The admitted model connection is unavailable";

  const [a1, a1Hit] = [await keyOf(connA, 1), await keyOf(connA, 1)];
  expect([a1, a1Hit, dbReads, secretReads]).toEqual(["secret-a-v1", "secret-a-v1", 1, 1]);
  const [a2, aLatest, b1] = [await keyOf(connA, 2), await keyOf(connA), await keyOf(connB, 1)];
  expect([a2, aLatest, b1, dbReads, secretReads]).toEqual([
    "secret-a-v2",
    "secret-a-v2",
    "secret-b-v1",
    4,
    4,
  ]);
  await expect(conns.resolve(connA, 99)).rejects.toThrow(unavail);
  mismatch = true;
  await expect(conns.resolve(connA, 3)).rejects.toThrow(unavail);
  mismatch = false;

  const saveIn = {
    commandID: uid(),
    connectionID: connA,
    version: 2,
    provider: "openai" as const,
    endpoint: null,
    apiKey: "secret-a-v3",
  };
  expect((await conns.save(managerID, saveIn)).version).toBe(3);

  const [db0, sec0] = [dbReads, secretReads];
  expect([await keyOf(connB, 1), dbReads, secretReads]).toEqual(["secret-b-v1", db0, sec0]);
  const [a3, a1After] = [await keyOf(connA), await keyOf(connA, 1)];
  expect([a3, a1After, dbReads, secretReads]).toEqual([
    "secret-a-v3",
    "secret-a-v1",
    db0 + 2,
    sec0 + 2,
  ]);
});
