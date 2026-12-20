import { afterEach, expect, test } from "bun:test";
import type { LanguageModel } from "@opencode/ai";
import { anthropic } from "@opencode/ai/providers/anthropic";
import { openai } from "@opencode/ai/providers/openai";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import ts from "typescript";
import { z } from "zod";
import { type ModelConnectionView, modelProvider } from "#domain/models";
import { runtimeModelToken } from "#domain/runtime";
import {
  chatCompletionResponse,
  createMemorySecrets,
  uid,
  withEnv,
} from "../../../../../test/fixtures/integration-helpers";
import { t } from "../../app/i18n/client";
import { maximumHTTPRequestBytes } from "../../platform/server/http";
import * as cs from "./connection-state";
import {
  createModelConnections,
  installationPlanningConnection,
  type StoredModelConnection,
} from "./connections";
import { modelEnvironment } from "./controller";
import * as ep from "./execution-policy";
import * as nm from "./native";
import { modelProbeFailure, reportedModelLimits } from "./probe";
import { createModelRelay } from "./relay";

const servers: ReturnType<typeof Bun.serve>[] = [];
afterEach(async () => {
  while (servers.length) await servers.pop()?.stop(true);
});

const sig = () => AbortSignal.timeout(2000);
const pathOf = (r: Request) => new URL(r.url).pathname;
const apiOf = (m: LanguageModel) => m.api.name;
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
const sseStream = (lines: string[]) =>
  new Response(lines.join(""), { headers: { "content-type": "text/event-stream" } });
const chatOk = (
  model: string,
  message: { content?: string; tool_calls?: Array<Record<string, unknown>> },
) =>
  chatCompletionResponse(
    true,
    { id: "c1", model },
    {
      ...(message.content ? { content: message.content } : {}),
      ...(message.tool_calls ? { toolCalls: message.tool_calls } : {}),
      usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
    },
  );
const providerReply = (provider: string, model?: string) => {
  if (provider === "anthropic") {
    const events: Array<[string, unknown]> = [
      [
        "message_start",
        {
          type: "message_start",
          message: {
            id: "m1",
            type: "message",
            role: "assistant",
            model,
            content: [],
            usage: { input_tokens: 3, output_tokens: 0 },
          },
        },
      ],
      [
        "content_block_start",
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      ],
      [
        "content_block_delta",
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
      ],
      ["content_block_stop", { type: "content_block_stop", index: 0 }],
      [
        "message_delta",
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
      ],
      ["message_stop", { type: "message_stop" }],
    ];
    return sseStream(events.map(([ev, data]) => `event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`));
  }
  if (provider === "google") {
    const chunk = {
      candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }],
      usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1, totalTokenCount: 4 },
    };
    return sseStream([`data: ${JSON.stringify(chunk)}\n\n`]);
  }
  return chatOk(model ?? "owned-model", { content: "ok" });
};
const mkTool = (id: string, execute?: () => Promise<unknown>): ep.ModelToolDef => ({
  description: id,
  inputSchema: z.object({}).strict(),
  execute: execute ?? (async () => ({})),
});
const runAgent = (
  model: LanguageModel,
  opts?: Partial<Parameters<typeof ep.runModelLoop>[0]>,
  tools?: Record<string, ep.ModelToolDef>,
) =>
  ep.runModelLoop({
    model,
    system: "Brief.",
    prompt: "hi",
    maxSteps: 1,
    abortSignal: sig(),
    ...(tools ? { tools } : {}),
    ...opts,
  });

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
  const cat = nm.providerCatalogue();
  expect(cat.map((e) => e.provider)).toEqual(["openai", "anthropic", "deepseek", "google"]);
  const byP = new Map(cat.map((e) => [e.provider, e.models]));
  expect(byP.get("openai")?.length).toBeGreaterThanOrEqual(10);
  expect(byP.get("anthropic")?.length).toBeGreaterThanOrEqual(5);
  expect(byP.get("deepseek")?.length).toBeGreaterThanOrEqual(3);
  expect(byP.get("google")?.length).toBeGreaterThanOrEqual(3);
  // OpenAI and Anthropic lists derive directly from @opencode/ai SDK catalogs
  const openaiSdk = new Set<string>(openai().models);
  const anthropicSdk = new Set<string>(anthropic().models);
  for (const id of byP.get("openai") ?? []) expect(openaiSdk.has(id)).toBe(true);
  for (const id of byP.get("anthropic") ?? []) expect(anthropicSdk.has(id)).toBe(true);
  for (const [provider, id] of [
    ["anthropic", "claude-haiku-4-5"],
    ["google", "gemini-2.5-flash"],
    ["openai", "custom-deployment-id"],
  ] as const) {
    const m = nm.createNativeModel({ provider, apiKey: "test" }, id);
    expect(String(m.id)).toBe(id);
  }

  expect(byP.get("google")).toContain("gemini-2.5-flash");
  expect(byP.get("openai")).toContain("gpt-4.1");
  expect(byP.get("anthropic")).toContain("claude-sonnet-4-6");
  const excluded = [
    ["google", "gemini-embedding-001 gemini-2.5-flash-preview-tts"],
    [
      "openai",
      "gpt-3.5-turbo gpt-4 gpt-4-turbo gpt-4o-2024-05-13 gpt-4o-2024-08-06 gpt-audio gpt-audio-1.5 gpt-audio-mini gpt-5-search-api chatgpt-image-latest gpt-image-1 gpt-image-2 gpt-realtime-2.1 text-embedding-3-large text-embedding-3-small text-embedding-ada-002",
    ],
    ["anthropic", "claude-haiku-4-5-20251001 claude-opus-4-5-20251101"],
  ] as const;
  for (const [p, bad] of excluded)
    for (const id of bad.split(" ")) expect(byP.get(p)).not.toContain(id);

  const val = nm.validateModelEndpoint;
  for (const id of ["gpt-6-luna", "gpt-6.1-sol", "gpt-6.1-sol-2026-09-29"])
    expect(apiOf(nm.createNativeModel({ provider: "openai", apiKey: "u" }, id))).toBe("responses");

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

test("native OpenAI limits and DeepSeek tool loop via @opencode/ai", async () => {
  const chatBodies: Record<string, unknown>[] = [];
  const chat = serve(async (req) => {
    const b = await req.json();
    chatBodies.push(b);
    const got = [pathOf(req), req.headers.get("authorization"), b.reasoning_effort];
    expect(got).toEqual(["/v1/chat/completions", "Bearer k", "low"]);
    return chatOk(b.model, { content: "ok" });
  });
  const m = nm.createNativeModel(
    { provider: "openai", baseURL: chat.url, apiKey: "k" },
    "gpt-5.6-terra",
    { reasoningEffort: "low" },
  );
  await runAgent(m, { maxOutputTokens: 64 });
  expect(chatBodies.map((b) => [b["max_tokens"], b["max_completion_tokens"]])).toEqual([
    [undefined, 64],
  ]);

  const dsBodies: { messages: { role: string }[] }[] = [];
  const ds = serve(async (req) => {
    const b = await req.json();
    dsBodies.push(b);
    const got = [pathOf(req), req.headers.get("authorization")];
    expect(got).toEqual(["/v1/chat/completions", "Bearer k"]);
    const tc = dsBodies.length % 2 === 1;
    const tool_calls = [
      { id: "t1", type: "function", function: { name: "owned_tool", arguments: "{}" } },
    ];
    const msg = { content: tc ? "" : "ok", ...(tc && { tool_calls }) };
    return chatOk("deepseek-v4-pro", msg);
  });
  const dsTool = { owned_tool: mkTool("owned_tool", async () => ({ value: "v" })) };
  const dsModel = nm.createNativeModel(
    { provider: "deepseek", baseURL: ds.url, apiKey: "k" },
    "deepseek-v4-pro",
  );
  expect((await runAgent(dsModel, { maxSteps: 2 }, dsTool)).text).toBe("ok");
  expect(dsBodies).toHaveLength(2);
});

test.each(["../../integrations/monitoring/worker.ts"])(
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
      const model = nm.createNativeModel(conn, mid);
      if (provider === "openai") {
        expect(apiOf(model)).toBe("responses");
      } else {
        expect(String(model.id)).toBe(mid);
      }
    });

    const [isAnth, isGoogle] = [provider === "anthropic", provider === "google"];
    const meta = isAnth
      ? ["/v1/messages", "x-api-key", "authorization", "owned-native-key"]
      : isGoogle
        ? [
            "/v1/models/owned-model:streamGenerateContent",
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
      const model = nm.createNativeModel(installationPlanningConnection(), "owned-model");
      expect([(await runAgent(model)).text, srv.hits()]).toEqual(["ok", 1]);
    });
  },
);

test.each([
  [6000, true],
  [9000, false],
] as const)("native step input counts provider prompt once (%i bytes)", async (len, ok) => {
  const srv = serve(() => chatOk("owned-input-bound", { content: "Known" }));
  const model = nm.createNativeModel({ baseURL: srv.url, apiKey: "k" }, "owned-input-bound");
  const run = runAgent(model, {
    system: "Known.",
    prompt: "x".repeat(len),
    maxSteps: 1,
    prepareStep: async (step) => {
      const size = ep.nativeInputSize({
        messages: step.messages,
        systemMessages: step.systemMessages,
      });
      if (size.textBytes > 8192) throw new ep.ModelExecutionBoundError("input");
    },
  });
  if (ok) expect((await run).text).toBe("Known");
  else await expect(run).rejects.toThrow("Model input bound reached");
  expect(srv.hits()).toBe(ok ? 1 : 0);
});

test("multimodal bounds, policy tool-loop budget, and rejection classification", async () => {
  const checkBounds = (messages: unknown[], maxInputBytes = 1024, maxMediaBytes = 2048) => {
    const size = ep.nativeInputSize({ messages, systemMessages: [], maxMediaBytes });
    if (size.textBytes > maxInputBytes || size.mediaBytes > maxMediaBytes)
      throw new ep.ModelExecutionBoundError("input");
  };
  const img = (n: number) => ({
    type: "image-data",
    mediaType: "image/jpeg",
    data: Buffer.alloc(n, 1).toString("base64"),
  });
  const png = (n: number) => [
    { role: "user", content: [{ type: "file", mediaType: "image/png", data: Buffer.alloc(n, 1) }] },
  ];
  const [okImg, okPng] = [img(1200), png(1200)];
  checkBounds([{ role: "tool", content: [okImg] }]);
  expect(okImg.data.length).toBeGreaterThan(1024);
  const rawBuf = okPng[0]?.content[0]?.data;
  expect(
    ep.nativeInputSize({ messages: okPng, systemMessages: [], maxMediaBytes: 2048 }),
  ).toMatchObject({ mediaBytes: 1200 });
  checkBounds(okPng);
  expect(okPng[0]?.content[0]?.data).toBe(rawBuf);
  const over = [
    [{ role: "user", content: "x".repeat(1025) }],
    [{ role: "tool", content: [img(3000)] }],
    png(3000),
  ];
  for (const m of over) expect(() => checkBounds(m)).toThrow(ep.ModelExecutionBoundError);

  const tc = { id: "c1", type: "function", function: { name: "read", arguments: "{}" } };
  const srv = serve(() => chatOk("owned-policy", { tool_calls: [tc] }));
  const model = nm.createNativeModel({ baseURL: srv.url, apiKey: "k" }, "owned-policy");
  const requests = { remaining: 1 };
  const gen = runAgent(
    model,
    {
      system: "Read",
      prompt: "Read",
      maxSteps: 4,
      prepareStep: async () => {
        if (requests.remaining <= 0) throw new ep.ModelExecutionBoundError("requests");
        requests.remaining--;
      },
    },
    { read: mkTool("r", async () => "Known") },
  );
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
  expect(() => checkBounds(["large input"], 10, 0)).toThrow(ep.ModelExecutionBoundError);
});

test("runModelLoop feeds malformed tool JSON back to the model and recovers", async () => {
  let executed = 0;
  const srv = serve((_req, step) =>
    step === 1
      ? chatOk("owned-recover", {
          tool_calls: [
            { id: "tc-1", type: "function", function: { name: "echo", arguments: "{bad" } },
          ],
        })
      : chatOk("owned-recover", { content: "recovered" }),
  );
  const model = nm.createNativeModel({ baseURL: srv.url, apiKey: "k" }, "owned-recover");
  const tools = {
    echo: {
      description: "echo",
      inputSchema: z.object({ text: z.string() }),
      execute: async () => {
        executed += 1;
        return "ok";
      },
    },
  };
  const out = await runAgent(model, { maxSteps: 3 }, tools);
  const tr = out.steps[0]?.toolResults[0];
  expect([out.text, executed]).toEqual(["recovered", 0]);
  expect(tr).toMatchObject({ toolCallId: "tc-1", toolName: "echo", isError: true });
  expect(String(tr?.result)).toContain("Invalid JSON");
});

test.each([
  ['{"model":"owned"}', 503, true],
  [undefined, 400, false],
  ['{"model":"owned"} {}', 400, false],
  ['{"model":"owned"', 400, false],
  ["\uFEFF{}", 400, false],
  ["[", 400, false],
  [new Uint8Array([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d]), 400, false],
] as const)(
  "relay rejects bad JSON/UTF-8 and reports unconfigured relay: %#",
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

test("connectionLabel, role access status, and save error formatting", () => {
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
    active: { connectionID: sample.connectionID, version: 3, modelId: "gpt-5.4" },
    check: {
      commandID: "00000000-0000-4000-8000-000000000001",
      state: "finished",
      result: {
        status: "ready",
        modelId: "gpt-5.4",
        toolCall: true,
        structuredOutput: true,
        limits: lims,
      },
    },
  };
  const uncheckedRole: cs.Catalogue["roles"][number] = {
    role: "planning",
    active: { connectionID: sample.connectionID, version: 3, modelId: "gpt-5.4" },
    check: null,
  };
  for (const [checking, active, exp] of [
    [true, undefined, "Checking access…"],
    [false, undefined, "Not configured"],
    [false, uncheckedRole, "Access not checked"],
    [false, readyRole, t("settingsCore.modelsStatusChecked")],
  ] as const) {
    const got = cs.describeRoleAccessStatus({
      checking,
      active,
      endpoint: null,
    });
    expect(got).toBe(exp);
  }

  const errCases = [
    [new Error("Model endpoint must use HTTPS"), "Model endpoint must use HTTPS"],
    ["unexpected", t("settingsCore.modelsSaveConnectionFailed")],
  ] as const;
  for (const [c, exp] of errCases) {
    expect(cs.formatConnectionSaveError(c)).toBe(exp);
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
  const accs = [{ id: managerID, disabledAt: null, administratorSince: new Date() }];
  const accRes = () => Object.assign(Promise.resolve(accs), { for: () => Promise.resolve(accs) });
  const query = async (condition: SQL) => {
    dbReads += 1;
    const { params } = dialect.sqlToQuery(condition);
    const id = String(params[0] ?? "");
    const ver = typeof params[1] === "number" ? params[1] : undefined;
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
    id: string;
    version: number;
    provider: "openai";
    endpoint: string;
    secretKey: string;
  };
  const fakeDb = {
    select: () => ({
      from: () => ({
        where: (c: SQL) => Object.assign(accRes(), { orderBy: () => ({ limit: () => query(c) }) }),
      }),
    }),
    insert: () => ({
      values: async ({ id, version, provider, endpoint, secretKey }: Ins) =>
        void rows.push({ connectionId: id, version, provider, endpoint, secretKey }),
    }),
    transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(fakeDb),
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
    [],
    undefined,
    async () => ["gpt-5.4", "proxy-model-1"],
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
  const savedV3 = await conns.save(managerID, saveIn);
  expect([savedV3.version, savedV3.discoveredModels]).toEqual([3, ["gpt-5.4", "proxy-model-1"]]);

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

test.each([
  [
    "openai",
    { authorization: "Bearer test-key" },
    {
      data: [
        { id: "gpt-5.4" },
        { id: "custom-proxy/llama-3.3" },
        { id: "gpt-5.4" },
        { id: "text-embedding-3-large" },
        { id: "gpt-audio-1.5" },
        { id: "gpt-image-1" },
        { id: "invalid model id" },
        { id: "https://bad.url" },
      ],
    },
    ["custom-proxy/llama-3.3", "gpt-5.4"],
  ],
  [
    "deepseek",
    { authorization: "Bearer test-key" },
    {
      data: [{ id: "deepseek-reasoner" }, { id: "deepseek-chat" }, { id: "deepseek-embed" }],
    },
    ["deepseek-chat", "deepseek-reasoner"],
  ],
  [
    "anthropic",
    { "x-api-key": "test-key", "anthropic-version": "2023-06-01" },
    {
      data: [{ id: "claude-sonnet-4-6" }, { id: "claude-opus-4-6" }, { id: "claude-sonnet-4-6" }],
    },
    ["claude-opus-4-6", "claude-sonnet-4-6"],
  ],
  [
    "google",
    { "x-goog-api-key": "test-key" },
    {
      models: [
        { name: "models/gemini-2.5-pro", supportedGenerationMethods: ["generateContent"] },
        {
          name: "models/gemini-2.5-flash",
          supportedGenerationMethods: ["generateContent", "countTokens"],
        },
        { name: "models/gemini-embedding-001", supportedGenerationMethods: ["embedContent"] },
        {
          name: "models/gemini-2.5-flash-preview-tts",
          supportedGenerationMethods: ["generateContent"],
        },
        { name: "models/gemini-2.5-pro" },
      ],
    },
    ["gemini-2.5-flash", "gemini-2.5-pro"],
  ],
] as const)(
  "discoverProviderModels parses %s /models with native auth, filtering, sorting, and graceful failure",
  async (provider, expectedHeaders, payload, expected) => {
    const srv = serve((req) => {
      expect([req.method, pathOf(req)]).toEqual(["GET", "/v1/models"]);
      for (const [k, v] of Object.entries(expectedHeaders)) expect(req.headers.get(k)).toBe(v);
      return Response.json(payload);
    });
    const discovered = await nm.discoverProviderModels({
      provider,
      baseURL: srv.url,
      apiKey: "test-key",
    });
    expect(discovered).toEqual([...expected]);

    const errSrv = serve(() => new Response("nope", { status: 401 }));
    expect(
      await nm.discoverProviderModels({ provider, baseURL: errSrv.url, apiKey: "test-key" }),
    ).toEqual([]);
    const badJsonSrv = serve(() => new Response("not-json", { status: 200 }));
    expect(
      await nm.discoverProviderModels({ provider, baseURL: badJsonSrv.url, apiKey: "test-key" }),
    ).toEqual([]);
    expect(
      await nm.discoverProviderModels(
        { provider, baseURL: srv.url, apiKey: "test-key" },
        AbortSignal.abort(),
      ),
    ).toEqual([]);
  },
);

test("availableModelsForRole prioritizes discovered models over SDK fallback, deduped, and retains custom drafts", () => {
  const connWithDiscovered: ModelConnectionView = {
    connectionID: "conn-1",
    version: 1,
    provider: "openai",
    endpoint: "https://proxy.example/v1",
    configured: true,
    discoveredModels: ["proxy-alpha", "gpt-5.4", "proxy-beta"],
  };
  const connWithoutDiscovered: ModelConnectionView = {
    connectionID: "conn-2",
    version: 1,
    provider: "anthropic",
    endpoint: null,
    configured: true,
  };
  const data: cs.Catalogue = {
    providers: [
      { provider: "openai", label: "OpenAI", models: ["gpt-5.4", "gpt-4.1", "o3"] },
      {
        provider: "anthropic",
        label: "Anthropic",
        models: ["claude-sonnet-4-6", "claude-opus-4-6"],
      },
    ],
    connections: [connWithDiscovered, connWithoutDiscovered],
    roles: [
      {
        role: "planning",
        active: { connectionID: "conn-1", version: 1, modelId: "active-custom" },
        check: null,
      },
      { role: "build", active: null, check: null },
    ],
  };

  expect(
    cs.availableModelsForRole({
      data,
      role: "planning",
      model: "",
      provider: "openai",
      connectionID: "conn-1",
    }),
  ).toEqual(["active-custom", "proxy-alpha", "gpt-5.4", "proxy-beta", "gpt-4.1", "o3"]);

  expect(
    cs.availableModelsForRole({
      data,
      role: "build",
      model: "my-custom-deploy",
      provider: "openai",
      connectionID: "conn-1",
    }),
  ).toEqual(["my-custom-deploy", "proxy-alpha", "gpt-5.4", "proxy-beta", "gpt-4.1", "o3"]);

  expect(
    cs.availableModelsForRole({
      data,
      role: "build",
      model: "",
      provider: "anthropic",
      connectionID: "conn-2",
    }),
  ).toEqual(["claude-sonnet-4-6", "claude-opus-4-6"]);
});
