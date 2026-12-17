import { afterEach, expect, test } from "bun:test";
import { AIError, ai } from "@opencode/ai";
import { model as openaiModel } from "@opencode/ai/providers/openai/responses";
import { fakeResponsesOutput } from "../../../../../test/fixtures/fake-openai-responses";
import type { UsageEntry } from "../../platform/usage/journal";
import { modelProbeExplanation } from "./connection-state";
import { probeModel } from "./probe";

const servers: ReturnType<typeof Bun.serve>[] = [];
afterEach(async () => {
  while (servers.length) await servers.pop()?.stop(true);
});

const serve = (fn: (req: Request, step: number) => Response | Promise<Response>) => {
  let hits = 0;
  const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (r) => fn(r, ++hits) });
  servers.push(s);
  return { url: `http://127.0.0.1:${s.port}/v1`, hits: () => hits };
};
const key = "owned-native-key";
const okVal = "kabiro-connection-ok";
const okArgs = JSON.stringify({ verified: true, value: okVal });
const nullC = { input: null, output: null, cacheRead: null, cacheWrite: null, reasoning: null };
const sig = () => AbortSignal.timeout(3000);
const within = <T>(p: Promise<T>, ms = 2000) =>
  Promise.race([
    p,
    Bun.sleep(ms).then(() => {
      throw new Error("Timed out");
    }),
  ]);
const sse = (evts: unknown[], h: Record<string, string> = {}) =>
  new Response(evts.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream", ...h },
  });
const callItem = (args = okArgs, name = "kabiro_connection_probe") => ({
  id: "i1",
  call_id: "c1",
  type: "function_call" as const,
  name,
  arguments: args,
});
const msgItem = (text: string) => ({
  type: "message" as const,
  id: "m1",
  role: "assistant" as const,
  content: [{ type: "output_text" as const, annotations: [] as never[], text }],
});
const mkSink = (onBegin?: () => void | Promise<void>) => {
  const lc: string[] = [];
  const entries: UsageEntry[] = [];
  const usageSink = {
    begin: async () => {
      lc.push("begin");
      await onBegin?.();
    },
    record: async (e: UsageEntry) => {
      lc.push("record");
      entries.push(e);
    },
    settle: async (o: string) => {
      lc.push(o);
    },
  };
  return { lc, entries, usageSink };
};
const runBuild = (
  baseURL: string,
  extra: Partial<Parameters<typeof probeModel>[0]> = {},
  provider?: "openai" | "anthropic" | "deepseek" | "google",
) =>
  probeModel({
    connection: { ...(provider ? { provider } : {}), apiKey: key, baseURL },
    modelId: "owned-build-model",
    role: "build",
    signal: sig(),
    ...extra,
  });
const runPlan = (
  baseURL: string,
  provider: "openai" | "anthropic" | "deepseek" | "google",
  modelId: string,
  signal: AbortSignal = sig(),
) => probeModel({ connection: { provider, apiKey: key, baseURL }, modelId, signal });

const anthSSE = (model: string) => [
  {
    type: "message_start",
    message: {
      id: "m1",
      type: "message",
      role: "assistant",
      model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: {
        input_tokens: 100,
        output_tokens: 0,
        cache_read_input_tokens: 40,
        cache_creation_input_tokens: 5,
      },
    },
  },
  {
    type: "content_block_start",
    index: 0,
    content_block: { type: "tool_use", id: "t1", name: "kabiro_connection_probe", input: {} },
  },
  {
    type: "content_block_delta",
    index: 0,
    delta: { type: "input_json_delta", partial_json: okArgs },
  },
  { type: "content_block_stop", index: 0 },
  {
    type: "message_delta",
    delta: { stop_reason: "tool_use", stop_sequence: null },
    usage: { output_tokens: 50 },
  },
  { type: "message_stop" },
];
const dsSSE = (model: string) => [
  {
    id: "c1",
    model,
    choices: [
      {
        index: 0,
        delta: {
          tool_calls: [
            {
              index: 0,
              id: "t1",
              type: "function",
              function: { name: "kabiro_connection_probe", arguments: okArgs },
            },
          ],
        },
        finish_reason: null,
      },
    ],
  },
  {
    id: "c1",
    model,
    choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
    usage: {
      prompt_tokens: 100,
      completion_tokens: 50,
      prompt_cache_hit_tokens: 40,
      prompt_cache_miss_tokens: 60,
      completion_tokens_details: { reasoning_tokens: 30 },
    },
  },
];

test("OpenCode Promise cancellation aborts fetch and HTTP errors retain diagnostics", async () => {
  const started = Promise.withResolvers<AbortSignal>();
  const aborted = Promise.withResolvers<void>();
  const ctrl = new AbortController();
  const reason = new DOMException("owned-stop", "AbortError");
  const model = openaiModel("m", { apiKey: "k", baseURL: "https://owned.invalid/v1" });
  const pending = ai
    .generate(
      { model, prompt: "Check." },
      {
        signal: ctrl.signal,
        middleware: async (request) => {
          const s = request.signal;
          started.resolve(s);
          return new Promise<Response>((_res, rej) => {
            s.addEventListener(
              "abort",
              () => {
                aborted.resolve();
                rej(s.reason);
              },
              { once: true },
            );
          });
        },
      },
    )
    .catch((c: unknown) => c);
  try {
    const tSig = await within(started.promise);
    ctrl.abort(reason);
    expect(await within(pending)).toBe(reason);
    await within(aborted.promise);
    expect(tSig.aborted).toBe(true);
  } finally {
    ctrl.abort(reason);
    await pending;
  }
  let reqs = 0;
  const cause = await ai
    .generate(
      { model, prompt: "Check." },
      {
        middleware: async () => {
          reqs++;
          return Response.json(
            { error: { message: "owned-sensitive" } },
            { status: 429, headers: { "x-ratelimit-remaining-tokens": "0" } },
          );
        },
      },
    )
    .catch((c: unknown) => c);
  expect(cause).toBeInstanceOf(AIError);
  if (cause instanceof AIError)
    expect([
      cause.status,
      cause.reason.http?.headers["x-ratelimit-remaining-tokens"],
      reqs,
    ]).toEqual([429, "0", 1]);
});

test.each(["medium", "high", "xhigh", "max"] as const)(
  "OpenCode Build probe uses Responses with %s reasoning and structured tool call",
  async (reasoningEffort) => {
    const sink = mkSink();
    const s = serve(async (req) => {
      expect(sink.lc).toEqual(["begin"]);
      expect([new URL(req.url).pathname, req.headers.get("authorization")]).toEqual([
        "/v1/responses",
        `Bearer ${key}`,
      ]);
      const b = await req.json();
      expect([
        b.model,
        b.reasoning.effort,
        b.store,
        b.max_output_tokens,
        b.tools.length,
        b.tool_choice.name,
      ]).toEqual(["gpt-6.1-sol", reasoningEffort, false, 4096, 1, "kabiro_connection_probe"]);
      expect(b.include).toContain("reasoning.encrypted_content");
      const res = fakeResponsesOutput(callItem());
      res.headers.set("x-ratelimit-limit-tokens", "30000");
      const usage = {
        input_tokens: 100,
        output_tokens: 50,
        input_tokens_details: { cached_tokens: 40, cache_write_tokens: 5 },
        output_tokens_details: { reasoning_tokens: 30 },
      };
      const frames = (await res.text())
        .trim()
        .split("\n\n")
        .map((f) => {
          const ev = JSON.parse(f.slice(6));
          if (ev.type === "response.completed") ev.response.usage = usage;
          return `data: ${JSON.stringify(ev)}\n\n`;
        });
      return new Response(frames.join(""), { headers: res.headers });
    });
    const r = await runBuild(
      s.url,
      { modelId: "gpt-6.1-sol", reasoningEffort, usageSink: sink.usageSink },
      "openai",
    );
    expect([r.status, r.toolCall, r.structuredOutput, r.limits.tokens, s.hits()]).toEqual([
      "ready",
      true,
      true,
      30000,
      1,
    ]);
    expect(sink.lc).toEqual(["begin", "record", "completed"]);
    const e = sink.entries[0];
    expect([e?.eventID, e?.source, e?.outcome]).toEqual(["step:1", "step", "completed"]);
    const c = e?.counters;
    expect([c?.input, c?.output, c?.cacheRead, c?.cacheWrite, c?.reasoning]).toEqual([
      55, 50, 40, 5, 30,
    ]);
  },
);

test.each([
  ["anthropic", "claude-haiku-4-5", "/v1/messages", [100, 50, 40, 5, null]],
  ["deepseek", "deepseek-reasoner", "/v1/chat/completions", [60, 50, 40, null, 30]],
] as const)(
  "Build probe preserves native %s transport, tool schema, usage and limits",
  async (provider, modelId, path, expC) => {
    const sink = mkSink();
    const isAnth = provider === "anthropic";
    const s = serve(async (req) => {
      expect(sink.lc).toEqual(["begin"]);
      expect([
        new URL(req.url).pathname,
        req.headers.get(isAnth ? "x-api-key" : "authorization"),
      ]).toEqual([path, isAnth ? key : `Bearer ${key}`]);
      if (isAnth)
        expect([req.headers.get("authorization"), req.headers.get("anthropic-version")]).toEqual([
          null,
          "2023-06-01",
        ]);
      const b = await req.json();
      expect([b.model, b.stream]).toEqual([modelId, true]);
      const schema = isAnth ? b.tools[0].input_schema : b.tools[0].function.parameters;
      expect(schema).toMatchObject({
        type: "object",
        properties: { verified: { const: true }, value: { const: okVal } },
        required: ["verified", "value"],
        additionalProperties: false,
      });
      return sse(isAnth ? anthSSE(modelId) : dsSSE(modelId), {
        "x-ratelimit-limit-tokens": "20000",
      });
    });
    const r = await runBuild(s.url, { modelId, usageSink: sink.usageSink }, provider);
    expect([r.status, r.toolCall, r.structuredOutput, r.limits.tokens, s.hits()]).toEqual([
      "ready",
      true,
      true,
      20000,
      1,
    ]);
    expect(sink.lc).toEqual(["begin", "record", "completed"]);
    const c = sink.entries[0]?.counters;
    expect([c?.input, c?.output, c?.cacheRead, c?.cacheWrite, c?.reasoning]).toEqual([...expC]);
  },
);

test.each([
  ["admission denied", "unavailable", ["begin"], true],
  ["stop during admission", "stopped", ["begin", "record", "interrupted"], false],
] as const)("Build probe handles %s without transport", async (_n, status, lc, deny) => {
  const ctrl = new AbortController();
  const s = serve(() => new Response(null, { status: 500 }));
  const sink = mkSink(() => {
    if (deny) throw new Error("Denied");
    ctrl.abort();
  });
  const r = await runBuild(s.url, { signal: ctrl.signal, usageSink: sink.usageSink });
  expect([r.status, s.hits(), sink.lc]).toEqual([status, 0, [...lc]]);
});

test.each([false, "true", null])("Build probe rejects invalid verified=%j", async (verified) => {
  const s = serve(() => fakeResponsesOutput(callItem(JSON.stringify({ verified, value: okVal }))));
  const r = await runBuild(s.url);
  expect([r.status, r.toolCall, r.structuredOutput, s.hits()]).toEqual([
    "unsupported",
    true,
    false,
    1,
  ]);
});

test("Build probe records unobserved usage on decode failure and in-flight Stop", async () => {
  const s1 = mkSink();
  const h1 = { "content-type": "text/event-stream", "x-ratelimit-limit-tokens": "20000" };
  const u1 = serve(() => new Response("data: not-json\n\n", { headers: h1 }));
  const r1 = await runBuild(u1.url, { usageSink: s1.usageSink });
  expect([r1.status, r1.limits.tokens, u1.hits(), s1.lc]).toEqual([
    "unavailable",
    20000,
    1,
    ["begin", "record", "failed"],
  ]);
  expect(s1.entries).toMatchObject([{ eventID: "unobserved", counters: nullC }]);

  const started = Promise.withResolvers<void>();
  const ctrl = new AbortController();
  const s2 = mkSink();
  const u2 = serve(() => {
    started.resolve();
    return new Response(new ReadableStream(), { headers: { "content-type": "text/event-stream" } });
  });
  const pending = runBuild(u2.url, { signal: ctrl.signal, usageSink: s2.usageSink });
  await within(started.promise, 3000);
  ctrl.abort();
  expect([(await pending).status, u2.hits(), s2.lc]).toEqual([
    "stopped",
    1,
    ["begin", "record", "interrupted"],
  ]);
  expect(s2.entries).toMatchObject([
    { eventID: "unobserved", source: "unobserved", outcome: "interrupted", counters: nullC },
  ]);
});

test.each([
  [400, "unsupported"],
  [401, "invalid-credentials"],
  [403, "model-denied"],
  [404, "model-denied"],
  [422, "unsupported"],
  [429, "rate-limited"],
  [500, "unavailable"],
] as const)("Build probe sanitizes HTTP %i -> %s without retry", async (status, expected) => {
  const headers = { "x-ratelimit-remaining-tokens": "0" };
  const s = serve(() =>
    Response.json({ error: { message: "owned-sensitive" } }, { status, headers }),
  );
  const r = await runBuild(s.url, {
    connection: { provider: "openai", apiKey: "owned-sensitive", baseURL: s.url },
  });
  expect([r.status, r.limits.remainingTokens, s.hits()]).toEqual([expected, 0, 1]);
  expect(JSON.stringify(r)).not.toContain("owned-sensitive");
});

test.each(["gpt-6-luna", "gpt-6.1-sol", "gpt-6.1-sol-2026-09-29"])(
  "Planning probe uses Responses for %s",
  async (modelId) => {
    const paths: string[] = [];
    const s = serve(async (req, step) => {
      const p = new URL(req.url).pathname;
      paths.push(p);
      if (p !== "/v1/responses")
        return Response.json({ error: { message: "Need Responses" } }, { status: 422 });
      const b = await req.json();
      expect([b.model, b.store]).toEqual([modelId, false]);
      if (modelId !== "gpt-6.1-sol-2026-09-29") expect(b.reasoning?.effort).not.toBe("none");
      if (step === 2) expect(JSON.stringify(b.input)).toContain(okVal);
      const item = step === 1 ? callItem("{}", "probe") : msgItem(okArgs);
      if (b.stream) return fakeResponsesOutput(item);
      return Response.json({
        id: "r1",
        created_at: 1,
        status: "completed",
        model: modelId,
        output: [item],
        error: null,
        incomplete_details: null,
        usage: { input_tokens: 3, output_tokens: 2 },
      });
    });
    const r = await runPlan(s.url, "openai", modelId);
    expect([r.status, r.modelId, r.toolCall, r.structuredOutput, s.hits(), paths]).toEqual([
      "ready",
      modelId,
      true,
      true,
      2,
      ["/v1/responses", "/v1/responses"],
    ]);
  },
);

test("Planning probe Anthropic flow, HTTP errors, pre-aborted Stop, and probe explanations", async () => {
  const anthHeaders = {
    "anthropic-ratelimit-tokens-limit": "20000",
    "anthropic-ratelimit-requests-remaining": "9",
  };
  const s = serve(async (req, step) => {
    expect(new URL(req.url).pathname).toBe("/v1/messages");
    const b = (await req.json()) as {
      model: string;
      tools: { name: string }[];
      messages: unknown[];
    };
    expect(b.tools.some((t) => t.name === "probe")).toBe(true);
    if (step === 2) expect(JSON.stringify(b.messages)).toContain(okVal);
    const events: Array<[string, unknown]> = [
      [
        "message_start",
        {
          type: "message_start",
          message: {
            id: `m${step}`,
            type: "message",
            role: "assistant",
            model: b.model,
            content: [],
            usage: { input_tokens: 3, output_tokens: 0 },
          },
        },
      ],
      ...(step === 1
        ? ([
            [
              "content_block_start",
              {
                type: "content_block_start",
                index: 0,
                content_block: { type: "tool_use", id: "t1", name: "probe", input: {} },
              },
            ],
            [
              "content_block_delta",
              {
                type: "content_block_delta",
                index: 0,
                delta: { type: "input_json_delta", partial_json: "{}" },
              },
            ],
          ] as Array<[string, unknown]>)
        : ([
            [
              "content_block_start",
              { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
            ],
            [
              "content_block_delta",
              {
                type: "content_block_delta",
                index: 0,
                delta: { type: "text_delta", text: okArgs },
              },
            ],
          ] as Array<[string, unknown]>)),
      ["content_block_stop", { type: "content_block_stop", index: 0 }],
      [
        "message_delta",
        {
          type: "message_delta",
          delta: { stop_reason: step === 1 ? "tool_use" : "end_turn" },
          usage: { output_tokens: 5 },
        },
      ],
      ["message_stop", { type: "message_stop" }],
    ];
    return new Response(
      events.map(([ev, data]) => `event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`).join(""),
      { headers: { "content-type": "text/event-stream", ...anthHeaders } },
    );
  });
  const r = await runPlan(s.url, "anthropic", "claude-haiku-4-5");
  expect([
    r.status,
    r.toolCall,
    r.structuredOutput,
    r.limits.tokens,
    r.limits.remainingRequests,
    r.limits.requests,
    s.hits(),
  ]).toEqual(["ready", true, true, 20000, 9, null, 2]);
  for (const [status, exp] of [
    [401, "invalid-credentials"],
    [403, "model-denied"],
    [429, "rate-limited"],
  ] as const) {
    const eSrv = serve(() =>
      Response.json(
        { type: "error", error: { type: "authentication_error", message: "owned-sensitive" } },
        { status },
      ),
    );
    const res = await probeModel({
      connection: { provider: "anthropic", baseURL: eSrv.url, apiKey: "owned-sensitive" },
      modelId: "claude-haiku-4-5",
      signal: sig(),
    });
    expect([res.status, eSrv.hits()]).toEqual([exp, 1]);
    expect(JSON.stringify(res)).not.toContain("owned-sensitive");
  }
  const stoppedBuild = await probeModel({
    connection: { apiKey: "u" },
    modelId: "u",
    role: "build",
    signal: AbortSignal.abort(),
  });
  const stoppedPlan = await probeModel({
    connection: { provider: "openai", apiKey: "u" },
    modelId: "gpt-6-luna",
    signal: AbortSignal.abort(),
  });
  expect([stoppedBuild.status, stoppedPlan.status, stoppedPlan.toolCall]).toEqual([
    "stopped",
    "stopped",
    false,
  ]);

  const custom = modelProbeExplanation("unavailable", "https://llm.example.com/v1/openai");
  expect([
    custom.includes("https://llm.example.com"),
    custom.includes("/v1/openai"),
    custom.includes("modelAllowedOrigins"),
  ]).toEqual([true, false, true]);
  const nat = modelProbeExplanation("unavailable", null);
  expect([nat.includes("modelAllowedOrigins"), nat.includes("outbound network")]).toEqual([
    false,
    true,
  ]);
  for (const st of [
    "invalid-credentials",
    "model-denied",
    "rate-limited",
    "unsupported",
    "timeout",
    "stopped",
    "superseded",
  ] as const) {
    const t = modelProbeExplanation(st);
    expect([/[a-z]+-[a-z]+/.test(t), t.endsWith(".")]).toEqual([false, true]);
  }
});
