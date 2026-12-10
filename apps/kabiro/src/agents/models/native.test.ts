import { afterEach, expect, test } from "bun:test";
import { Agent } from "@mastra/core/agent";
import { ModelRouterLanguageModel } from "@mastra/core/llm";
import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import { fakeResponsesOutput } from "../../../../../test/support/fake-openai-responses";
import { modelEnvironment } from "./controller";
import {
  modelProviderOptions,
  nativeEndpoints,
  nativeModel,
  providerCatalogue,
  validateModelEndpoint,
} from "./native";
import { modelProbeFailure, reportedModelLimits } from "./probe-result";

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
const respOk = (model: string, item: unknown) =>
  Response.json({
    id: "r1",
    created_at: 1,
    status: "completed",
    model,
    output: [item],
    error: null,
    incomplete_details: null,
    usage: { input_tokens: 3, output_tokens: 2 },
  });
const chatOk = (model: string, message: Record<string, unknown>, finish = "stop") =>
  Response.json({
    id: "c1",
    created: 1,
    model,
    choices: [{ index: 0, message, finish_reason: finish }],
    usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
  });
const runAgent = (
  model: ConstructorParameters<typeof Agent>[0]["model"],
  opts: Record<string, unknown> = {},
  tools?: ConstructorParameters<typeof Agent>[0]["tools"],
) =>
  new Agent({
    id: "t",
    name: "t",
    instructions: "Brief.",
    model,
    maxRetries: 0,
    ...(tools ? { tools } : {}),
  }).generate("hi", { abortSignal: AbortSignal.timeout(2000), ...opts });

test("catalogue, Responses/privacy policy, endpoints, limits, probe failures, and env defaults", async () => {
  const [cat, catConcurrent] = await Promise.all([providerCatalogue(), providerCatalogue()]);
  expect(catConcurrent).toBe(cat);
  expect(await providerCatalogue()).toBe(cat);
  expect(cat.map((e) => e.provider)).toEqual(["openai", "anthropic", "deepseek", "google"]);
  expect(cat.every((e) => e.models.length > 0)).toBe(true);
  expect(await nativeModel({ provider: "anthropic", apiKey: "test" }, "claude-haiku-4-5")).toEqual({
    id: "anthropic/claude-haiku-4-5",
    apiKey: "test",
  });
  expect(await nativeModel({ provider: "google", apiKey: "test" }, "gemini-2.5-flash")).toEqual({
    id: "google/gemini-2.5-flash",
    apiKey: "test",
  });
  const goog = cat.find((e) => e.provider === "google")?.models;
  expect(goog).toContain("gemini-2.5-flash");
  expect(goog).not.toContain("gemini-embedding-001");
  expect(goog).not.toContain("gemini-2.5-flash-preview-tts");
  const oai = cat.find((e) => e.provider === "openai")?.models;
  expect(oai).toContain("gpt-4.1");
  expect(oai).not.toContain("gpt-3.5-turbo");
  expect(oai).not.toContain("gpt-4");
  expect(oai).not.toContain("gpt-4-turbo");
  expect(oai).not.toContain("gpt-4o-2024-05-13");
  const anth = cat.find((e) => e.provider === "anthropic")?.models;
  expect(anth).not.toContain("claude-haiku-4-5-20251001");
  const excluded = [
    "chatgpt-image-latest",
    "gpt-image-1",
    "gpt-image-2",
    "gpt-realtime-2.1",
    "text-embedding-3-large",
    "text-embedding-3-small",
    "text-embedding-ada-002",
  ];
  for (const id of excluded) expect(oai).not.toContain(id);

  for (const id of ["gpt-6-luna", "gpt-6.1-sol", "gpt-6.1-sol-2026-09-29"]) {
    const m = await nativeModel({ provider: "openai", apiKey: "u" }, id);
    expect(typeof m === "object" && m !== null && Reflect.get(m, "provider")).toBe(
      "openai.responses",
    );
  }
  expect(modelProviderOptions({ apiKey: "u" }, "gpt-6.1-sol-2026-09-29")).toEqual({
    openai: { store: false },
  });
  expect(modelProviderOptions({ apiKey: "u" }, "gpt-6-luna")).toEqual({
    openai: { reasoningEffort: "low", store: false },
  });
  const unmapped = [
    "gpt-6.1-sol-2026-09-30",
    "gpt-6-luna-2026-09-29",
    "custom-sol-deployment",
    "gpt-6.1-sol-latest",
    "unknown-model",
    "toString",
  ];
  for (const id of unmapped) expect(modelProviderOptions({ apiKey: "u" }, id)).toBeUndefined();
  expect(
    modelProviderOptions({ provider: "anthropic", apiKey: "u" }, "gpt-6.1-sol-2026-09-29"),
  ).toBeUndefined();

  expect(validateModelEndpoint({ provider: "anthropic", endpoint: null })).toBe(
    nativeEndpoints.anthropic,
  );
  const badEps = [
    "http://provider.test/v1",
    "https://key@provider.test/v1",
    "https://provider.test/v1?key=test",
    "https://provider.test/v1#key",
    "https://api.anthropic.com/proxy",
    "https://provider.test/%2e%2e/v1",
  ];
  for (const endpoint of badEps)
    expect(() => validateModelEndpoint({ provider: "anthropic", endpoint })).toThrow();
  expect(() =>
    validateModelEndpoint({ provider: "openai", endpoint: "https://private.test/v1" }),
  ).toThrow("modelAllowedOrigins");
  expect(
    validateModelEndpoint({ provider: "openai", endpoint: "https://private.test/v1/" }, [
      "https://private.test",
    ]),
  ).toBe("https://private.test/v1");

  const lim = (h?: Record<string, string>) => {
    const l = reportedModelLimits(h);
    return [l.requests, l.tokens, l.remainingRequests, l.remainingTokens];
  };
  expect(lim(undefined)).toEqual([null, null, null, null]);
  expect(
    lim({
      "X-RateLimit-Limit-Tokens": "2000",
      "x-ratelimit-remaining-tokens": "0",
      "x-ratelimit-limit-requests": "-1",
      "x-ratelimit-remaining-requests": "9007199254740992",
    }),
  ).toEqual([null, 2000, null, 0]);
  expect(reportedModelLimits({ "anthropic-ratelimit-requests-limit": "50" }).requests).toBe(50);

  const timeoutSig = AbortSignal.abort(new DOMException("expired", "TimeoutError"));
  const failures = [
    [{ cause: { statusCode: 401, message: "secret" } }, undefined, "invalid-credentials"],
    [{ statusCode: 403 }, undefined, "model-denied"],
    [{ statusCode: 429 }, undefined, "rate-limited"],
    [{ statusCode: 400 }, undefined, "unsupported"],
    [new Error("secret"), undefined, "unavailable"],
    [{}, AbortSignal.abort(), "stopped"],
    [{}, timeoutSig, "timeout"],
  ] as const;
  for (const [err, sig, exp] of failures) expect(modelProbeFailure(err, sig)).toBe(exp);

  const envKeys = [
    "KABIRO_PROJECT_AGENT_MODEL",
    "KABIRO_AGENT_MODEL_ID",
    "KABIRO_MODEL_BASE_URL",
    "KABIRO_MODEL_API_KEY",
  ] as const;
  const prev = envKeys.map((k) => process.env[k]);
  try {
    for (const v of ["", "   "]) {
      for (const k of envKeys) process.env[k] = v;
      const e = modelEnvironment();
      expect([e.planningModelId, e.buildModelId, e.baseURL, e.apiKey]).toEqual([
        "kabiro-planning-model",
        "kabiro-coding-model",
        undefined,
        undefined,
      ]);
    }
  } finally {
    envKeys.forEach((k, i) => {
      if (prev[i] === undefined) delete process.env[k];
      else process.env[k] = prev[i];
    });
  }
});

test("Mastra URL overrides select compatible Chat and keep credentials out of spans", async () => {
  for (const p of ["anthropic", "deepseek", "google", "openai"] as const) {
    const r = new ModelRouterLanguageModel({
      id: `${p}/m`,
      url: "https://owned.invalid/v1",
      apiKey: "owned-key",
      headers: { "x-h": "owned-secret" },
    });
    expect(await r.resolveApiProviderId()).toBe(`${p}.chat`);
    expect(r.serializeForSpan()).not.toHaveProperty("config");
    const s = JSON.stringify(r.serializeForSpan());
    for (const bad of ["owned.invalid", "owned-key", "owned-secret"]) expect(s).not.toContain(bad);
  }
});

test.each(["gpt-6-luna", "gpt-6.1-sol", "gpt-6.1-sol-2026-09-29"])(
  "Mastra explicit Responses sends %s tools, options and headers privately",
  async (modelID) => {
    const s = serve(async (req) => {
      const b = await req.json();
      expect([
        new URL(req.url).pathname,
        req.headers.get("authorization"),
        req.headers.get("x-h"),
        b.model,
        b.store,
        b.reasoning.effort,
        b.tools[0].name,
      ]).toEqual([
        "/v1/responses",
        "Bearer owned-router-key",
        "owned-header",
        modelID,
        false,
        "low",
        "owned_tool",
      ]);
      const item = {
        id: "i1",
        call_id: "c1",
        type: "function_call" as const,
        name: "owned_tool",
        arguments: "{}",
      };
      return b.stream ? fakeResponsesOutput(item) : respOk(modelID, item);
    });
    const router = new ModelRouterLanguageModel({
      id: `openai/${modelID}`,
      url: s.url,
      api: "responses",
      apiKey: "owned-router-key",
      headers: { "x-h": "owned-header" },
    });
    expect(await router.resolveApiProviderId()).toBe("openai.responses");
    const tools = {
      owned_tool: createTool({
        id: "owned_tool",
        description: "t",
        inputSchema: z.object({}).strict(),
      }),
    };
    const res = await runAgent(
      router,
      { maxSteps: 1, providerOptions: { openai: { reasoningEffort: "low", store: false } } },
      tools,
    );
    expect([res.toolCalls.length, s.hits()]).toEqual([1, 1]);
  },
);

test("Mastra compatible Chat vs native OpenAI limits and DeepSeek V4 reasoning history", async () => {
  const chatBodies: Record<string, unknown>[] = [];
  const chat = serve(async (req) => {
    const b = await req.json();
    chatBodies.push(b);
    expect([
      new URL(req.url).pathname,
      req.headers.get("authorization"),
      b.store,
      b.reasoning_effort,
    ]).toEqual(["/v1/chat/completions", "Bearer k", false, "low"]);
    return chatOk(b.model, { role: "assistant", content: "ok" });
  });
  for (const m of [
    { id: "openai/gpt-5.6-terra" as const, url: chat.url, apiKey: "k" },
    await nativeModel({ provider: "openai", baseURL: chat.url, apiKey: "k" }, "gpt-5.6-terra"),
  ])
    await runAgent(m, {
      modelSettings: { maxOutputTokens: 64 },
      providerOptions: { openai: { store: false, reasoningEffort: "low" } },
    });
  expect([
    chatBodies.length,
    chatBodies[0]?.["max_tokens"],
    chatBodies[0]?.["max_completion_tokens"],
    chatBodies[1]?.["max_completion_tokens"],
    chatBodies[1]?.["max_tokens"],
  ]).toEqual([2, 64, undefined, 64, undefined]);

  const dsBodies: { messages: { role: string; reasoning_content?: string }[] }[] = [];
  const ds = serve(async (req) => {
    const b = await req.json();
    dsBodies.push(b);
    expect([new URL(req.url).pathname, req.headers.get("authorization")]).toEqual([
      "/v1/chat/completions",
      "Bearer k",
    ]);
    const tc = dsBodies.length % 2 === 1;
    const tool_calls = [
      { id: "t1", type: "function", function: { name: "owned_tool", arguments: "{}" } },
    ];
    return chatOk(
      "deepseek-v4-pro",
      { role: "assistant", content: tc ? "" : "ok", ...(tc ? { tool_calls } : {}) },
      tc ? "tool_calls" : "stop",
    );
  });
  const dsTool = {
    owned_tool: createTool({
      id: "owned_tool",
      description: "t",
      inputSchema: z.object({}).strict(),
      execute: async () => ({ value: "v" }),
    }),
  };
  for (const m of [
    { id: "deepseek/deepseek-v4-pro" as const, url: ds.url, apiKey: "k" },
    await nativeModel({ provider: "deepseek", baseURL: ds.url, apiKey: "k" }, "deepseek-v4-pro"),
  ])
    expect((await runAgent(m, { maxSteps: 2 }, dsTool)).text).toBe("ok");
  expect(dsBodies).toHaveLength(4);
  expect(dsBodies[1]?.messages.find((m) => m.role === "assistant")).not.toHaveProperty(
    "reasoning_content",
  );
  expect(dsBodies[3]?.messages.find((m) => m.role === "assistant")).toMatchObject({
    reasoning_content: "",
  });
});
