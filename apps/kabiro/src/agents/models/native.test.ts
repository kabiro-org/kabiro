import { afterEach, expect, test } from "bun:test";
import { AIError, ai, type LanguageModel } from "@opencode/ai";
import { anthropic } from "@opencode/ai/providers/anthropic";
import { openai } from "@opencode/ai/providers/openai";
import { model as openaiResp } from "@opencode/ai/providers/openai/responses";
import ts from "typescript";
import { z } from "zod";
import { type ModelConnectionView, modelProvider } from "#domain/models";
import { runtimeModelToken } from "#domain/runtime";
import { fakeResponsesOutput } from "../../../../../test/fixtures/fake-openai-responses";
import {
  chatCompletionResponse,
  uid,
  withEnv,
} from "../../../../../test/fixtures/integration-helpers";
import { t } from "../../app/i18n/client";
import { maximumHTTPRequestBytes } from "../../platform/server/http";
import type { UsageEntry } from "../../platform/usage/journal";
import { activeRuns } from "../active-runs";
import * as cs from "./connection-state";
import { installationPlanningConnection } from "./connections";
import { modelEnvironment } from "./controller";
import * as ep from "./execution-policy";
import * as nm from "./native";
import { modelProbeFailure, probeModel, reportedModelLimits } from "./probe";
import { createModelRelay } from "./relay";

const servers: ReturnType<typeof Bun.serve>[] = [];
const activeRunIds: string[] = [];
afterEach(async () => {
  while (activeRunIds.length) {
    const id = activeRunIds.pop();
    if (id) activeRuns.finish(id);
  }
  while (servers.length) await servers.pop()?.stop(true);
});

const sig = () => AbortSignal.timeout(3000);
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
const sse = (lines: string[], h: Record<string, string> = {}) =>
  new Response(lines.join(""), { headers: { "content-type": "text/event-stream", ...h } });
const chatOk = (model: string, msg: { content?: string; tool_calls?: Record<string, unknown>[] }) =>
  chatCompletionResponse(
    true,
    { id: "c1", model },
    {
      ...(msg.content ? { content: msg.content } : {}),
      ...(msg.tool_calls ? { toolCalls: msg.tool_calls } : {}),
      usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
    },
  );
const anthEvents = (model: string, toolJson?: string) =>
  [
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
          usage: {
            input_tokens: 100,
            output_tokens: 0,
            cache_read_input_tokens: 40,
            cache_creation_input_tokens: 5,
          },
        },
      },
    ],
    [
      "content_block_start",
      {
        type: "content_block_start",
        index: 0,
        content_block: toolJson
          ? { type: "tool_use", id: "t1", name: "kabiro_connection_probe", input: {} }
          : { type: "text", text: "" },
      },
    ],
    [
      "content_block_delta",
      {
        type: "content_block_delta",
        index: 0,
        delta: toolJson
          ? { type: "input_json_delta", partial_json: toolJson }
          : { type: "text_delta", text: "ok" },
      },
    ],
    ["content_block_stop", { type: "content_block_stop", index: 0 }],
    [
      "message_delta",
      {
        type: "message_delta",
        delta: { stop_reason: toolJson ? "tool_use" : "end_turn" },
        usage: { output_tokens: 50 },
      },
    ],
    ["message_stop", { type: "message_stop" }],
  ].map(([ev, d]) => `event: ${ev}\ndata: ${JSON.stringify(d)}\n\n`);

const okArgs = JSON.stringify({ verified: true, value: "kabiro-connection-ok" });
const callItem = (args = okArgs) => ({
  id: "i1",
  call_id: "c1",
  type: "function_call" as const,
  name: "kabiro_connection_probe",
  arguments: args,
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
  const [secret, attemptID, ticketId, runId] = ["s".repeat(40), uid(), uid(), uid()];
  const token = runtimeModelToken(secret, attemptID, 1);
  activeRuns.start({
    id: runId,
    commandId: uid(),
    kind: "build",
    projectId: uid(),
    ticketId,
    conversationId: null,
    changeId: ticketId,
    userId: uid(),
    modelId: "owned",
    ...(failVault ? { modelConnection: { connectionID: uid(), version: 1 } } : {}),
    codingReasoning: "medium",
    skillRevisionIds: [],
    attemptId: attemptID,
    sessionId: "sess-1",
    admittedMcp: {},
    abort: new AbortController(),
    startedAt: Date.now(),
  });
  activeRunIds.push(runId);
  const from = () => ({
    where: async () => [{ id: attemptID, kind: "ticket", ticketId }],
  });
  const relay = createModelRelay(
    { db: { select: () => ({ from }) } } as never,
    secret,
    { baseURL: undefined, apiKey: undefined },
    undefined,
    (failVault ? { resolve: async () => Promise.reject(new Error("vault")) } : undefined) as never,
  );
  return (body?: BodyInit, headers?: Record<string, string>, signal?: AbortSignal) =>
    relay(
      new Request("http://owned.invalid", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, ...headers },
        ...(body !== undefined && { body }),
        ...(signal && { signal }),
      }),
      attemptID,
      "responses",
    );
}

test("catalogue, endpoint validation, limits, probe failures, and env defaults", async () => {
  const byP = new Map(nm.providerCatalogue().map((e) => [e.provider, e.models]));
  expect([...byP.keys()]).toEqual(["openai", "anthropic", "deepseek", "google"]);
  const [oaiSdk, anthSdk] = [new Set<string>(openai().models), new Set<string>(anthropic().models)];
  for (const id of byP.get("openai") ?? []) expect(oaiSdk.has(id)).toBe(true);
  for (const id of byP.get("anthropic") ?? []) expect(anthSdk.has(id)).toBe(true);
  expect([
    byP.get("google")?.includes("gemini-2.5-flash"),
    byP.get("openai")?.includes("gpt-4.1"),
    byP.get("anthropic")?.includes("claude-sonnet-4-6"),
  ]).toEqual([true, true, true]);
  expect(byP.get("openai")).not.toContain("text-embedding-3-large");
  expect(nm.createNativeModel({ provider: "openai", apiKey: "u" }, "gpt-6.1-sol").api.name).toBe(
    "responses",
  );

  expect(nm.validateModelEndpoint({ provider: "anthropic", endpoint: null })).toBe(
    "https://api.anthropic.com/v1",
  );
  for (const bad of "http://p.test/v1 https://k@p.test/v1 https://p.test/v1?k=1 https://api.anthropic.com/proxy https://p.test/%2e%2e/v1".split(
    " ",
  ))
    expect(() => nm.validateModelEndpoint({ provider: "anthropic", endpoint: bad })).toThrow();
  const priv = { provider: "openai" as const, endpoint: "https://private.test/v1" };
  expect(() => nm.validateModelEndpoint(priv)).toThrow("modelAllowedOrigins");
  expect(
    nm.validateModelEndpoint({ ...priv, endpoint: `${priv.endpoint}/` }, ["https://private.test"]),
  ).toBe(priv.endpoint);

  expect(
    reportedModelLimits({
      "X-RateLimit-Limit-Tokens": "2000",
      "x-ratelimit-remaining-tokens": "0",
      "anthropic-ratelimit-requests-limit": "50",
    }),
  ).toEqual({ requests: 50, tokens: 2000, remainingRequests: null, remainingTokens: 0 });
  const tSig = AbortSignal.abort(new DOMException("expired", "TimeoutError"));
  for (const [err, s, exp] of [
    [{ cause: { statusCode: 401 } }, undefined, "invalid-credentials"],
    [{ statusCode: 403 }, undefined, "model-denied"],
    [{ statusCode: 429 }, undefined, "rate-limited"],
    [{ statusCode: 400 }, undefined, "unsupported"],
    [{}, AbortSignal.abort(), "stopped"],
    [{}, tSig, "timeout"],
  ] as const)
    expect(modelProbeFailure(err, s)).toBe(exp);

  const envRecord = Object.fromEntries(
    "PROJECT_AGENT_MODEL AGENT_MODEL_ID MODEL_BASE_URL MODEL_API_KEY"
      .split(" ")
      .map((k) => [`KABIRO_${k}`, "  "]),
  );
  await withEnv(envRecord, () => {
    const e = modelEnvironment();
    expect([e.planningModelId, e.buildModelId, e.baseURL, e.apiKey]).toEqual([
      "kabiro-planning-model",
      "kabiro-coding-model",
      undefined,
      undefined,
    ]);
  });
});

test("native model loop: reasoning, tool execution, malformed tool JSON recovery, and bounds/rejection", async () => {
  const bodies: Record<string, unknown>[] = [];
  const chat = serve(async (req) => {
    const b = await req.json();
    bodies.push(b);
    return chatOk(b.model, { content: "ok" });
  });
  await runAgent(
    nm.createNativeModel({ provider: "openai", baseURL: chat.url, apiKey: "k" }, "gpt-5.6-terra", {
      reasoningEffort: "low",
    }),
    { maxOutputTokens: 64 },
  );
  expect([bodies[0]?.["reasoning_effort"], bodies[0]?.["max_completion_tokens"]]).toEqual([
    "low",
    64,
  ]);

  let executed = 0;
  const rec = serve((_r, step) =>
    chatOk(
      "m",
      step === 1
        ? {
            tool_calls: [
              { id: "tc-1", type: "function", function: { name: "echo", arguments: "{bad" } },
            ],
          }
        : { content: "recovered" },
    ),
  );
  const out = await runAgent(
    nm.createNativeModel({ baseURL: rec.url, apiKey: "k" }, "m"),
    { maxSteps: 3 },
    {
      echo: {
        description: "echo",
        inputSchema: z.object({ text: z.string() }),
        execute: async () => {
          executed++;
          return "ok";
        },
      },
    },
  );
  expect([out.text, executed, out.steps[0]?.toolResults[0]?.isError]).toEqual([
    "recovered",
    0,
    true,
  ]);

  let repairHits = 0;
  const multi = serve(async (req, step) => {
    const body = (await req.json()) as {
      tool_choice?: string;
      messages: Array<{ role: string; content: unknown }>;
    };
    repairHits = step;
    if (step === 1)
      return chatOk("m", {
        tool_calls: [{ id: "img1", type: "function", function: { name: "snap", arguments: "{}" } }],
      });
    if (step === 2) {
      expect(body.tool_choice).toBe("none");
      expect(JSON.stringify(body.messages)).toContain("data:image/png;base64,AAAA");
      return chatOk("m", { content: "not-json" });
    }
    return chatOk("m", { content: JSON.stringify({ ok: true }) });
  });
  const repaired = await runAgent(
    nm.createNativeModel({ baseURL: multi.url, apiKey: "k" }, "m"),
    {
      maxSteps: 4,
      outputSchema: z.object({ ok: z.boolean() }),
      repairStructuredOutput: true,
      prepareStep: async ({ stepNumber }) => (stepNumber >= 1 ? { toolChoice: "none" } : undefined),
    },
    {
      snap: {
        description: "snap",
        inputSchema: z.object({}),
        execute: async () => ({ img: "AAAA" }),
        toModelOutput: (raw) => [
          { type: "text", text: "captured" },
          {
            type: "file",
            uri: `data:image/png;base64,${(raw as { img: string }).img}`,
            mime: "image/png",
          },
        ],
      },
    },
  );
  expect([repaired.object, repairHits, repaired.steps.length]).toEqual([{ ok: true }, 3, 3]);

  const png = [
    {
      role: "user",
      content: [{ type: "file", mediaType: "image/png", data: Buffer.alloc(1200, 1) }],
    },
  ];
  expect(
    ep.nativeInputSize({ messages: png, systemMessages: [], maxMediaBytes: 2048 }).mediaBytes,
  ).toBe(1200);
  expect([
    ep.modelExecutionBound(new ep.ModelExecutionBoundError("input")),
    ep.knownModelRejection({ cause: { statusCode: 429 } }),
    ep.knownModelRejection({ statusCode: 503 }),
  ]).toEqual(["input", true, false]);
});

test("background worker model resolution explicitly excludes personal configuration", async () => {
  const code = await Bun.file(
    new URL("../../integrations/monitoring/worker.ts", import.meta.url),
  ).text();
  const src = ts.createSourceFile("worker.ts", code, ts.ScriptTarget.Latest, true);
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
  const p =
    ctx && ts.isObjectLiteralExpression(ctx)
      ? ctx.properties.find(
          (x) =>
            ts.isPropertyAssignment(x) && ts.isIdentifier(x.name) && x.name.text === "personal",
        )
      : undefined;
  expect(p && ts.isPropertyAssignment(p) && p.initializer.kind === ts.SyntaxKind.FalseKeyword).toBe(
    true,
  );
});

test.each(modelProvider.options)(
  "%s installation Planning retains native protocol/auth",
  async (provider) => {
    const [expPath, hdr, expAuth] =
      provider === "anthropic"
        ? ["/v1/messages", "x-api-key", "k"]
        : provider === "google"
          ? ["/v1/models/m:streamGenerateContent", "x-goog-api-key", "k"]
          : ["/v1/chat/completions", "authorization", "Bearer k"];
    const srv = serve(async (req) => {
      expect([new URL(req.url).pathname, req.headers.get(hdr)]).toEqual([expPath, expAuth]);
      if (provider === "anthropic") return sse(anthEvents("m"));
      if (provider === "google")
        return sse([
          `data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }] })}\n\n`,
        ]);
      return chatOk("m", { content: "ok" });
    });
    await withEnv(mkEnv(srv.url, "k", provider), async () => {
      expect(
        (await runAgent(nm.createNativeModel(installationPlanningConnection(), "m"))).text,
      ).toBe("ok");
    });
  },
);

test("model relay validation, bounds, cancellation, connection-state helpers, and model discovery", async () => {
  const send = makeRelay();
  for (const [body, status] of [
    ['{"model":"owned"}', 503],
    [undefined, 400],
    ["\uFEFF{}", 400],
    [new Uint8Array([0x7b, 0xff, 0x7d]), 400],
  ] as const)
    expect((await send(body)).status).toBe(status);
  expect(
    (await send('{"model":"owned"}', { "content-length": String(maximumHTTPRequestBytes + 1) }))
      .status,
  ).toBe(413);
  expect((await makeRelay(true)('{"model":"owned"}')).status).toBe(502);

  const sample: ModelConnectionView = {
    connectionID: "abcdef123456",
    version: 3,
    provider: "openai",
    endpoint: "https://my-resource.openai.azure.com/openai/v1",
    configured: true,
    discoveredModels: ["proxy-alpha", "gpt-5.4"],
  };
  expect([
    cs.connectionLabel(sample),
    cs.describeRoleAccessStatus({ checking: true, active: undefined, endpoint: null }),
    cs.formatConnectionSaveError("bad"),
  ]).toEqual([
    "Azure · my-resource · abcdef",
    "Checking access…",
    t("settingsCore.modelsSaveConnectionFailed"),
  ]);
  const data: cs.Catalogue = {
    providers: [{ provider: "openai", label: "OpenAI", models: ["gpt-5.4", "gpt-4.1"] }],
    connections: [sample],
    roles: [
      {
        role: "planning",
        active: { connectionID: sample.connectionID, version: 3, modelId: "custom" },
        check: null,
      },
    ],
  };
  expect(
    cs.availableModelsForRole({
      data,
      role: "planning",
      model: "",
      provider: "openai",
      connectionID: sample.connectionID,
    }),
  ).toEqual(["custom", "proxy-alpha", "gpt-5.4", "gpt-4.1"]);

  const disc = serve(() =>
    Response.json({ data: [{ id: "gpt-5.4" }, { id: "gpt-audio-1.5" }, { id: "custom/llama" }] }),
  );
  expect(
    await nm.discoverProviderModels({ provider: "openai", baseURL: disc.url, apiKey: "k" }),
  ).toEqual(["custom/llama", "gpt-5.4"]);
  expect(
    await nm.discoverProviderModels({
      provider: "openai",
      baseURL: serve(() => new Response("no", { status: 401 })).url,
      apiKey: "k",
    }),
  ).toEqual([]);
});

test("model probe: OpenAI/Anthropic/DeepSeek flows, usage accounting, cancellation, and error sanitization", async () => {
  const errRes = await ai
    .generate(
      {
        model: openaiResp("m", { apiKey: "k", baseURL: "https://owned.invalid/v1" }),
        prompt: "Check.",
      },
      {
        middleware: async () =>
          Response.json(
            { error: { message: "s" } },
            { status: 429, headers: { "x-ratelimit-remaining-tokens": "0" } },
          ),
      },
    )
    .catch((c: unknown) => c);
  expect(errRes instanceof AIError && errRes.status === 429).toBe(true);

  const lc: string[] = [];
  const entries: UsageEntry[] = [];
  const usageSink = {
    begin: async () => void lc.push("begin"),
    record: async (e: UsageEntry) => {
      lc.push("record");
      entries.push(e);
    },
    settle: async (o: string) => void lc.push(o),
  };

  const oai = serve(() => {
    const res = fakeResponsesOutput(callItem());
    res.headers.set("x-ratelimit-limit-tokens", "30000");
    return res;
  });
  const r1 = await probeModel({
    connection: { provider: "openai", apiKey: "k", baseURL: oai.url },
    modelId: "gpt-6.1-sol",
    role: "build",
    reasoningEffort: "high",
    signal: sig(),
    usageSink,
  });
  expect([r1.status, r1.toolCall, r1.structuredOutput, r1.limits.tokens, lc]).toEqual([
    "ready",
    true,
    true,
    30000,
    ["begin", "record", "completed"],
  ]);

  const anth = serve(() =>
    sse(anthEvents("claude-haiku-4-5", okArgs), { "x-ratelimit-limit-tokens": "20000" }),
  );
  const r2 = await probeModel({
    connection: { provider: "anthropic", apiKey: "k", baseURL: anth.url },
    modelId: "claude-haiku-4-5",
    role: "build",
    signal: sig(),
  });
  expect([r2.status, r2.toolCall, r2.structuredOutput, r2.limits.tokens]).toEqual([
    "ready",
    true,
    true,
    20000,
  ]);

  const badArg = serve(() =>
    fakeResponsesOutput(
      callItem(JSON.stringify({ verified: false, value: "kabiro-connection-ok" })),
    ),
  );
  expect(
    (
      await probeModel({
        connection: { provider: "openai", apiKey: "k", baseURL: badArg.url },
        modelId: "m",
        role: "build",
        signal: sig(),
      })
    ).status,
  ).toBe("unsupported");

  for (const [status, exp] of [
    [401, "invalid-credentials"],
    [403, "model-denied"],
    [429, "rate-limited"],
    [500, "unavailable"],
  ] as const) {
    const s = serve(() => Response.json({ error: { message: "secret-val" } }, { status }));
    const res = await probeModel({
      connection: { provider: "openai", apiKey: "secret-val", baseURL: s.url },
      modelId: "m",
      role: "build",
      signal: sig(),
    });
    expect([res.status, s.hits(), JSON.stringify(res).includes("secret-val")]).toEqual([
      exp,
      1,
      false,
    ]);
  }
  expect(
    (
      await probeModel({
        connection: { apiKey: "u" },
        modelId: "u",
        role: "build",
        signal: AbortSignal.abort(),
      })
    ).status,
  ).toBe("stopped");
  expect(cs.modelProbeExplanation("unavailable", "https://llm.example.com/v1")).toContain(
    "modelAllowedOrigins",
  );
});
