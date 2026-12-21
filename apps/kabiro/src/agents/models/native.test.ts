import { afterEach, expect, test } from "bun:test";
import { AIError, ai, type LanguageModel, Message, ToolCallPart } from "@opencode/ai";
import { anthropic } from "@opencode/ai/providers/anthropic";
import { openai } from "@opencode/ai/providers/openai";
import { model as openaiResp } from "@opencode/ai/providers/openai/responses";
import { z } from "zod";
import { type ModelConnectionView, modelProvider } from "#domain/models";
import { runtimeModelToken } from "#domain/runtime";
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
import { modelProbeFailure, probeModel } from "./probe";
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
const fakeResponsesOutput = (args = okArgs) => {
  const item = {
    id: "i1",
    call_id: "c1",
    type: "function_call" as const,
    name: "kabiro_connection_probe",
    arguments: args,
  };
  const events = [
    { type: "response.created", response: { id: "resp_kabiro_controlled" } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
    { type: "response.function_call_arguments.delta", item_id: item.id, delta: item.arguments },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id: "resp_kabiro_controlled", output: [item] } },
  ];
  return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  });
};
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

  let multiHits = 0;
  const multi = serve(async (req, step) => {
    const body = (await req.json()) as {
      messages: Array<{ role: string; content: unknown }>;
    };
    multiHits = step;
    if (step === 1)
      return chatOk("m", {
        tool_calls: [{ id: "img1", type: "function", function: { name: "snap", arguments: "{}" } }],
      });
    expect(JSON.stringify(body.messages)).toContain("data:image/png;base64,AAAA");
    return chatOk("m", {
      tool_calls: [
        {
          id: "obj1",
          type: "function",
          function: { name: "generate_object", arguments: JSON.stringify({ ok: true }) },
        },
      ],
    });
  });
  const structured = await runAgent(
    nm.createNativeModel({ baseURL: multi.url, apiKey: "k" }, "m"),
    {
      maxSteps: 4,
      outputSchema: z.object({ ok: z.boolean() }),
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
  expect([structured.object, multiHits, structured.steps.length]).toEqual([{ ok: true }, 2, 2]);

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
    const res = fakeResponsesOutput();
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
  expect([r1.status, r1.toolCall, r1.structuredOutput, lc]).toEqual([
    "ready",
    true,
    true,
    ["begin", "record", "completed"],
  ]);

  const anth = serve(() => sse(anthEvents("claude-haiku-4-5", okArgs)));
  const r2 = await probeModel({
    connection: { provider: "anthropic", apiKey: "k", baseURL: anth.url },
    modelId: "claude-haiku-4-5",
    role: "build",
    signal: sig(),
  });
  expect([r2.status, r2.toolCall, r2.structuredOutput]).toEqual(["ready", true, true]);

  const badArg = serve(() =>
    fakeResponsesOutput(JSON.stringify({ verified: false, value: "kabiro-connection-ok" })),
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

const mkTurn = (id: string, path: string, body: string) => [
  Message.assistant([ToolCallPart.make({ id, name: "readSource", input: { paths: [path] } })]),
  Message.tool({
    id,
    name: "readSource",
    result: { type: "json", value: [{ path, content: body }] },
  }),
];

test.each([
  {
    name: "compacts older bulky tool results with path hints and keeps recent turns intact",
    history: [
      Message.user("Orient and document."),
      ...mkTurn("c1", "src/a.ts", "x".repeat(1200)),
      ...mkTurn("c2", "src/b.ts", "y".repeat(1200)),
      ...mkTurn("c3", "src/c.ts", "z".repeat(400)),
    ],
    opts: { targetBytes: 4000, keepRecentMessages: 2 },
    assert: (out: Message[]) => {
      expect(out.length).toBe(7);
      expect(JSON.stringify(out[2])).toContain("compacted readSource output");
      expect(JSON.stringify(out[2])).toContain("paths: src/a.ts");
      expect(JSON.stringify(out[6])).toContain("z".repeat(400));
    },
  },
  {
    name: "drops oldest complete turns when Stage 1 alone exceeds targetBytes",
    history: [
      Message.user("Orient."),
      ...mkTurn("c1", "src/a.ts", "a".repeat(2000)),
      ...mkTurn("c2", "src/b.ts", "b".repeat(2000)),
      ...mkTurn("c3", "src/c.ts", "c".repeat(600)),
    ],
    opts: { targetBytes: 1200, keepRecentMessages: 2 },
    assert: (out: Message[]) => {
      expect(out[0]?.role).toBe("user");
      expect(out.length).toBe(3);
      expect(out.map((m) => m.role)).toEqual(["user", "assistant", "tool"]);
      expect(JSON.stringify(out[2])).toContain("src/c.ts");
    },
  },
  {
    name: "compacts latest turn tool payload when single remaining turn still exceeds targetBytes",
    history: [Message.user("Orient."), ...mkTurn("c1", "src/giant.ts", "g".repeat(4000))],
    opts: { targetBytes: 900, keepRecentMessages: 2 },
    assert: (out: Message[]) => {
      expect(out.length).toBe(3);
      expect(JSON.stringify(out[2])).toContain("compacted readSource output");
      expect(JSON.stringify(out[2])).toContain("src/giant.ts");
    },
  },
  {
    name: "compacts older turn payload before dropping full turns on a 2-turn conversation",
    history: [
      Message.user("Orient."),
      ...mkTurn("c1", "src/a.ts", "a".repeat(2000)),
      ...mkTurn("c2", "src/b.ts", "b".repeat(400)),
    ],
    opts: { targetBytes: 1500, keepRecentMessages: 4 },
    assert: (out: Message[]) => {
      expect(out.length).toBe(5);
      expect(JSON.stringify(out[2])).toContain("compacted readSource output");
      expect(JSON.stringify(out[2])).toContain("paths: src/a.ts");
      expect(JSON.stringify(out[4])).toContain("b".repeat(400));
    },
  },
  {
    name: "preserves error result type when compacting bulky tool errors",
    history: [
      Message.user("Orient."),
      Message.assistant([ToolCallPart.make({ id: "e1", name: "readSource", input: {} })]),
      Message.tool({
        id: "e1",
        name: "readSource",
        result: { type: "error", value: `Source unavailable: ${"x".repeat(600)}` },
      }),
      ...mkTurn("c2", "src/b.ts", "ok"),
    ],
    opts: { targetBytes: 1200, keepRecentMessages: 2 },
    assert: (out: Message[]) => {
      const toolMsg = out[2];
      expect(toolMsg?.role).toBe("tool");
      if (toolMsg?.role === "tool") {
        expect(toolMsg.content[0]?.result.type).toBe("error");
      }
    },
  },
])("compactToolHistory: $name", ({ history, opts, assert }) => {
  assert(ep.compactToolHistory(history, opts));
});

const fakeResponsesToolCall = (callId: string, name: string, args: string) => {
  const item = {
    id: `fc_${callId}`,
    call_id: callId,
    type: "function_call" as const,
    name,
    arguments: args,
  };
  const events = [
    { type: "response.created", response: { id: `resp_${callId}` } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
    { type: "response.function_call_arguments.delta", item_id: item.id, delta: item.arguments },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id: `resp_${callId}`, output: [item] } },
  ];
  return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  });
};

test.each([
  {
    mode: "native",
    provider: "responses" as const,
    softLimitBytes: 2_500,
    hardLimitBytes: 64_000,
    compactStatus: 200,
    overflowOnce: false,
    expectedMechanism: "native" as const,
    expectBoundError: false,
  },
  {
    mode: "native-fallback-on-404",
    provider: "responses" as const,
    softLimitBytes: 2_500,
    hardLimitBytes: 64_000,
    compactStatus: 404,
    overflowOnce: false,
    expectedMechanism: "fallback" as const,
    expectBoundError: false,
  },
  {
    mode: "chat-fallback",
    provider: "chat" as const,
    softLimitBytes: 2_500,
    hardLimitBytes: 64_000,
    compactStatus: 404,
    overflowOnce: false,
    expectedMechanism: "fallback" as const,
    expectBoundError: false,
  },
  {
    mode: "overflow-recovery",
    provider: "chat" as const,
    softLimitBytes: 500_000,
    hardLimitBytes: 1_000_000,
    compactStatus: 404,
    overflowOnce: true,
    expectedMechanism: "fallback" as const,
    expectBoundError: false,
  },
  {
    mode: "hard-ceiling-enforced",
    provider: "chat" as const,
    softLimitBytes: 200,
    hardLimitBytes: 400,
    compactStatus: 404,
    overflowOnce: false,
    expectedMechanism: "fallback" as const,
    expectBoundError: true,
  },
])(
  "runModelLoop compaction: $mode",
  async ({
    provider,
    softLimitBytes,
    hardLimitBytes,
    compactStatus,
    overflowOnce,
    expectedMechanism,
    expectBoundError,
  }) => {
    let [stepCalls, compactHits, overflowed] = [0, 0, false];
    const events: Array<{
      mechanism: "native" | "fallback";
      beforeBytes: number;
      afterBytes: number;
    }> = [];
    const srv = serve(async (req) => {
      const path = new URL(req.url).pathname;
      const body = (await req.json()) as Record<string, unknown>;
      if (path.endsWith("/responses/compact")) {
        compactHits++;
        if (compactStatus !== 200)
          return Response.json({ error: { message: "not supported" } }, { status: compactStatus });
        return Response.json({
          object: "response.compaction",
          output: [
            {
              type: "message",
              role: "user",
              content: [{ type: "input_text", text: "Document repo." }],
            },
            { type: "compaction", id: "cmp_1", encrypted_content: "enc_checkpoint_payload" },
          ],
          usage: { input_tokens: 400, output_tokens: 40, total_tokens: 440 },
        });
      }
      stepCalls++;
      if (overflowOnce && stepCalls === 2 && !overflowed) {
        overflowed = true;
        return Response.json(
          { error: { message: "This model's maximum context length is 4096 tokens" } },
          { status: 400 },
        );
      }
      if (provider === "responses") {
        if (stepCalls === 1)
          return fakeResponsesToolCall(
            "call_1",
            "readSource",
            JSON.stringify({ path: "src/a.ts" }),
          );
        if (compactStatus === 200)
          expect(JSON.stringify(body["input"])).toContain("enc_checkpoint_payload");
        return fakeResponsesToolCall("call_2", "generate_object", JSON.stringify({ done: true }));
      }
      if (stepCalls === 1)
        return chatOk("m", {
          tool_calls: [
            {
              id: "tc_1",
              type: "function",
              function: { name: "readSource", arguments: JSON.stringify({ path: "src/a.ts" }) },
            },
          ],
        });
      expect(JSON.stringify(body["messages"])).toContain("compacted readSource output");
      return chatOk("m", {
        tool_calls: [
          {
            id: "tc_2",
            type: "function",
            function: { name: "generate_object", arguments: JSON.stringify({ done: true }) },
          },
        ],
      });
    });

    const model =
      provider === "responses"
        ? openaiResp("gpt-6.1-sol", { apiKey: "k", baseURL: srv.url })
        : nm.createNativeModel({ provider: "openai", apiKey: "k", baseURL: srv.url }, "m");
    const run = ep.runModelLoop({
      model,
      system: "Brief.",
      prompt: "Document repo.",
      outputSchema: z.object({ done: z.boolean() }),
      maxSteps: 5,
      abortSignal: sig(),
      compaction: {
        softLimitBytes,
        hardLimitBytes,
        keepRecentMessages: 1,
        onCompaction: (info) => {
          events.push({
            mechanism: info.mechanism,
            beforeBytes: info.beforeBytes,
            afterBytes: info.afterBytes,
          });
        },
      },
      tools: {
        readSource: {
          description: "read",
          inputSchema: z.object({ path: z.string() }),
          execute: async (raw) => [
            { path: (raw as { path: string }).path, content: "x".repeat(4_000) },
          ],
        },
      },
    });
    if (expectBoundError) {
      const err = await run.catch((e: unknown) => e);
      expect(ep.modelExecutionBound(err)).toBe("input");
      return;
    }
    const res = await run;
    expect(res.object).toEqual({ done: true });
    expect(events.length).toBe(1);
    expect(events[0]?.mechanism).toBe(expectedMechanism);
    expect((events[0]?.afterBytes ?? Number.MAX_SAFE_INTEGER) < (events[0]?.beforeBytes ?? 0)).toBe(
      true,
    );
    if (provider === "responses") expect(compactHits).toBe(1);
  },
);

test("runModelLoop enforces exact maxSteps, guards overflow retry once per step, budgets native compact, and preserves Anthropic thinking signature across compaction", async () => {
  // 1. Exact maxSteps (6 steps -> exactly 6 provider calls)
  let stepCount = 0;
  const maxSrv = serve(() => {
    stepCount++;
    return chatOk("m", {
      tool_calls: [
        { id: `tc_${stepCount}`, type: "function", function: { name: "ping", arguments: "{}" } },
      ],
    });
  });
  const maxRes = await ep.runModelLoop({
    model: nm.createNativeModel({ provider: "openai", apiKey: "k", baseURL: maxSrv.url }, "m"),
    system: "Brief.",
    prompt: "Loop.",
    maxSteps: 6,
    abortSignal: sig(),
    tools: {
      ping: { description: "ping", inputSchema: z.object({}), execute: async () => "pong" },
    },
  });
  expect([stepCount, maxRes.steps.length]).toEqual([6, 6]);

  // 2. Repeated context-overflow on the same step compacts at most once and keeps stepNumber exact
  const seenStepNums: number[] = [];
  let overflowCompactions = 0;
  let ovCalls = 0;
  const ovSrv = serve(() => {
    ovCalls++;
    if (ovCalls === 1)
      return chatOk("m", {
        tool_calls: [{ id: "ov1", type: "function", function: { name: "big", arguments: "{}" } }],
      });
    return Response.json(
      { error: { message: "This model's maximum context length is 4096 tokens" } },
      { status: 400 },
    );
  });
  const ovErr = await ep
    .runModelLoop({
      model: nm.createNativeModel({ provider: "openai", apiKey: "k", baseURL: ovSrv.url }, "m"),
      system: "Brief.",
      prompt: "Overflow.",
      maxSteps: 5,
      abortSignal: sig(),
      prepareStep: async ({ stepNumber }) => {
        seenStepNums.push(stepNumber);
        return undefined;
      },
      compaction: {
        softLimitBytes: 500_000,
        hardLimitBytes: 1_000_000,
        onCompaction: () => {
          overflowCompactions++;
        },
      },
      tools: {
        big: {
          description: "big",
          inputSchema: z.object({}),
          execute: async () => "x".repeat(4000),
        },
      },
    })
    .catch((e: unknown) => e);
  expect([ovErr instanceof AIError, overflowCompactions, seenStepNums]).toEqual([
    true,
    1,
    [0, 1, 1],
  ]);

  // 3. beforeNativeCompact returning false skips /responses/compact and uses fallback
  let skippedCompactEndpoint = 0;
  let budgetCalls = 0;
  const budgetSrv = serve((req) => {
    if (new URL(req.url).pathname.endsWith("/responses/compact")) {
      skippedCompactEndpoint++;
      return Response.json({ error: { message: "should not be called" } }, { status: 500 });
    }
    budgetCalls++;
    return budgetCalls === 1
      ? fakeResponsesToolCall("b1", "big", "{}")
      : fakeResponsesToolCall("b2", "generate_object", JSON.stringify({ ok: true }));
  });
  const budgetMechanisms: string[] = [];
  const budgetRes = await ep.runModelLoop({
    model: openaiResp("gpt-6.1-sol", { apiKey: "k", baseURL: budgetSrv.url }),
    system: "Brief.",
    prompt: "Budget.",
    outputSchema: z.object({ ok: z.boolean() }),
    maxSteps: 4,
    abortSignal: sig(),
    compaction: {
      softLimitBytes: 2_000,
      hardLimitBytes: 64_000,
      beforeNativeCompact: () => false,
      onCompaction: (info) => void budgetMechanisms.push(info.mechanism),
    },
    tools: {
      big: { description: "big", inputSchema: z.object({}), execute: async () => "y".repeat(4000) },
    },
  });
  expect([budgetRes.object, skippedCompactEndpoint, budgetMechanisms]).toEqual([
    { ok: true },
    0,
    ["fallback"],
  ]);

  // 4. Anthropic thinking signature arrives on reasoning-end (text: undefined) and survives compaction replay
  let anthStep = 0;
  let replayedBody = "";
  const anthThinkingEvents = () =>
    [
      [
        "message_start",
        {
          type: "message_start",
          message: {
            id: "m1",
            type: "message",
            role: "assistant",
            model: "claude-sonnet-4-6",
            content: [],
            usage: { input_tokens: 10, output_tokens: 0 },
          },
        },
      ],
      [
        "content_block_start",
        {
          type: "content_block_start",
          index: 0,
          content_block: { type: "thinking", thinking: "" },
        },
      ],
      [
        "content_block_delta",
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "thinking_delta", thinking: "Inspecting code." },
        },
      ],
      [
        "content_block_delta",
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "signature_delta", signature: "sig_anthropic_preserved_123" },
        },
      ],
      ["content_block_stop", { type: "content_block_stop", index: 0 }],
      [
        "content_block_start",
        {
          type: "content_block_start",
          index: 1,
          content_block: { type: "tool_use", id: "tu_1", name: "big", input: {} },
        },
      ],
      [
        "content_block_delta",
        {
          type: "content_block_delta",
          index: 1,
          delta: { type: "input_json_delta", partial_json: "{}" },
        },
      ],
      ["content_block_stop", { type: "content_block_stop", index: 1 }],
      [
        "message_delta",
        { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 15 } },
      ],
      ["message_stop", { type: "message_stop" }],
    ].map(([ev, d]) => `event: ${ev}\ndata: ${JSON.stringify(d)}\n\n`);
  const anthSrv = serve(async (req) => {
    anthStep++;
    const raw = await req.text();
    if (anthStep === 1) return sse(anthThinkingEvents());
    replayedBody = raw;
    return sse(anthEvents("claude-sonnet-4-6"));
  });
  const anthRes = await ep.runModelLoop({
    model: nm.createNativeModel(
      { provider: "anthropic", apiKey: "k", baseURL: anthSrv.url },
      "claude-sonnet-4-6",
    ),
    system: "Brief.",
    prompt: "Analyze.",
    maxSteps: 4,
    abortSignal: sig(),
    compaction: { softLimitBytes: 2_000, hardLimitBytes: 64_000, keepRecentMessages: 1 },
    tools: {
      big: { description: "big", inputSchema: z.object({}), execute: async () => "z".repeat(4000) },
    },
  });
  expect(anthRes.text).toBe("ok");
  expect(replayedBody).toContain("sig_anthropic_preserved_123");
  expect(replayedBody).toContain("Inspecting code.");
  expect(replayedBody).toContain("compacted big output");
});
