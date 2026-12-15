import { afterEach, describe, expect, test } from "bun:test";
import { Agent } from "@mastra/core/agent";
import { ModelRouterLanguageModel } from "@mastra/core/llm";
import { createTool } from "@mastra/core/tools";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import ts from "typescript";
import { z } from "zod";
import { type ModelConnectionView, modelProvider } from "#domain/models";
import { runtimeModelToken } from "#domain/runtime";
import { fakeResponsesOutput } from "../../../../../test/support/fake-openai-responses";
import { t } from "../../app/i18n/client";
import { maximumHTTPRequestBytes } from "../../platform/server/http";
import {
  type Catalogue,
  connectionLabel,
  describeRoleAccessStatus,
  formatConnectionSaveError,
  isFreshAuthRequiredError,
  upsertCatalogueConnection,
} from "./connection-state";
import { createModelConnections } from "./connections";
import { modelEnvironment } from "./controller";
import {
  type AiSdkLanguageModel,
  knownModelRejection,
  ModelExecutionBoundError,
  modelExecutionBound,
  nativeAgentPolicy,
  nativeInputSize,
  nativeStepGuard,
  runAiSdkLoop,
} from "./execution-policy";
import {
  modelProviderOptions,
  nativeModel,
  providerCatalogue,
  validateModelEndpoint,
} from "./native";
import { modelProbeFailure, reportedModelLimits } from "./probe-result";
import { createModelRelay } from "./relay";
import { installationPlanningConnection } from "./resolver";
import type { ModelSecrets, StoredModelConnection } from "./secrets";

const servers: ReturnType<typeof Bun.serve>[] = [];
afterEach(async () => {
  while (servers.length) await servers.pop()?.stop(true);
});

const sig = () => AbortSignal.timeout(2000);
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
    object: "chat.completion",
    created: 1,
    model,
    choices: [{ index: 0, message, finish_reason: finish }],
    usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
  });
const runAgent = (
  model: ConstructorParameters<typeof Agent>[0]["model"],
  opts: Record<string, unknown> = {},
  tools?: ConstructorParameters<typeof Agent>[0]["tools"],
  extra: Partial<ConstructorParameters<typeof Agent>[0]> = {},
) =>
  new Agent({
    id: "t",
    name: "t",
    instructions: "Brief.",
    model,
    maxRetries: 0,
    ...(tools ? { tools } : {}),
    ...extra,
  }).generate("hi", { abortSignal: sig(), ...opts });

async function withEnv<T>(values: Record<string, string | undefined>, op: () => T | Promise<T>) {
  const keys = Object.keys(values);
  const prev = keys.map((k) => process.env[k]);
  try {
    for (const k of keys)
      if (values[k] === undefined) delete process.env[k];
      else process.env[k] = values[k];
    return await op();
  } finally {
    keys.forEach((k, i) => {
      if (prev[i] === undefined) delete process.env[k];
      else process.env[k] = prev[i];
    });
  }
}

describe("native model catalogue, routing & transports", () => {
  test("catalogue, Responses/privacy policy, endpoints, limits, probe failures, and env defaults", async () => {
    const [cat, catConcurrent] = await Promise.all([providerCatalogue(), providerCatalogue()]);
    expect(catConcurrent).toBe(cat);
    expect(await providerCatalogue()).toBe(cat);
    expect(cat.map((e) => e.provider)).toEqual(["openai", "anthropic", "deepseek", "google"]);
    expect(cat.every((e) => e.models.length > 0)).toBe(true);
    expect(
      await nativeModel({ provider: "anthropic", apiKey: "test" }, "claude-haiku-4-5"),
    ).toEqual({
      id: "anthropic/claude-haiku-4-5",
      apiKey: "test",
    });
    expect(await nativeModel({ provider: "google", apiKey: "test" }, "gemini-2.5-flash")).toEqual({
      id: "google/gemini-2.5-flash",
      apiKey: "test",
    });

    const modelsOf = (p: string) => cat.find((e) => e.provider === p)?.models;
    const goog = modelsOf("google");
    expect(goog).toContain("gemini-2.5-flash");
    for (const id of ["gemini-embedding-001", "gemini-2.5-flash-preview-tts"])
      expect(goog).not.toContain(id);
    const oai = modelsOf("openai");
    expect(oai).toContain("gpt-4.1");
    for (const id of [
      "gpt-3.5-turbo",
      "gpt-4",
      "gpt-4-turbo",
      "gpt-4o-2024-05-13",
      "chatgpt-image-latest",
      "gpt-image-1",
      "gpt-image-2",
      "gpt-realtime-2.1",
      "text-embedding-3-large",
      "text-embedding-3-small",
      "text-embedding-ada-002",
    ])
      expect(oai).not.toContain(id);
    expect(modelsOf("anthropic")).not.toContain("claude-haiku-4-5-20251001");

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
    for (const id of [
      "gpt-6.1-sol-2026-09-30",
      "gpt-6-luna-2026-09-29",
      "custom-sol-deployment",
      "gpt-6.1-sol-latest",
      "unknown-model",
      "toString",
    ])
      expect(modelProviderOptions({ apiKey: "u" }, id)).toBeUndefined();
    expect(
      modelProviderOptions({ provider: "anthropic", apiKey: "u" }, "gpt-6.1-sol-2026-09-29"),
    ).toBeUndefined();

    expect(validateModelEndpoint({ provider: "anthropic", endpoint: null })).toBe(
      "https://api.anthropic.com/v1",
    );
    for (const endpoint of [
      "http://provider.test/v1",
      "https://key@provider.test/v1",
      "https://provider.test/v1?key=test",
      "https://provider.test/v1#key",
      "https://api.anthropic.com/proxy",
      "https://provider.test/%2e%2e/v1",
    ])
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
    for (const [err, s, exp] of [
      [{ cause: { statusCode: 401, message: "secret" } }, undefined, "invalid-credentials"],
      [{ statusCode: 403 }, undefined, "model-denied"],
      [{ statusCode: 429 }, undefined, "rate-limited"],
      [{ statusCode: 400 }, undefined, "unsupported"],
      [new Error("secret"), undefined, "unavailable"],
      [{}, AbortSignal.abort(), "stopped"],
      [{}, timeoutSig, "timeout"],
    ] as const)
      expect(modelProbeFailure(err, s)).toBe(exp);

    for (const v of ["", "   "])
      await withEnv(
        {
          KABIRO_PROJECT_AGENT_MODEL: v,
          KABIRO_AGENT_MODEL_ID: v,
          KABIRO_MODEL_BASE_URL: v,
          KABIRO_MODEL_API_KEY: v,
        },
        () => {
          const e = modelEnvironment();
          expect([e.planningModelId, e.buildModelId, e.baseURL, e.apiKey]).toEqual([
            "kabiro-planning-model",
            "kabiro-coding-model",
            undefined,
            undefined,
          ]);
        },
      );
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
      for (const bad of ["owned.invalid", "owned-key", "owned-secret"])
        expect(s).not.toContain(bad);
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
      const res = await runAgent(
        router,
        { maxSteps: 1, providerOptions: { openai: { reasoningEffort: "low", store: false } } },
        {
          owned_tool: createTool({
            id: "owned_tool",
            description: "t",
            inputSchema: z.object({}).strict(),
          }),
        },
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
});

describe("resolver & background isolation", () => {
  const envKeys = [
    "KABIRO_PLANNING_MODEL_BASE_URL",
    "KABIRO_PLANNING_MODEL_API_KEY",
    "KABIRO_PLANNING_MODEL_PROVIDER",
    "KABIRO_MODEL_BASE_URL",
    "KABIRO_MODEL_API_KEY",
    "KABIRO_MODEL_PROVIDER",
  ] as const;
  const mkEnv = (...vals: (string | undefined)[]) =>
    Object.fromEntries(envKeys.map((k, i) => [k, vals[i]]));

  test.each([
    ["../learning/worker.ts", 1],
    ["../../integrations/monitoring/worker-diagnose.ts", 1],
  ] as const)(
    "%s background model resolution explicitly excludes personal configuration",
    async (path, resolutions) => {
      const src = ts.createSourceFile(
        path,
        await Bun.file(new URL(path, import.meta.url)).text(),
        ts.ScriptTarget.Latest,
        true,
      );
      const calls: ts.CallExpression[] = [];
      const visit = (n: ts.Node) => {
        if (
          ts.isCallExpression(n) &&
          ts.isPropertyAccessExpression(n.expression) &&
          n.expression.name.text === "resolve" &&
          ((ts.isIdentifier(n.expression.expression) &&
            n.expression.expression.text === "models") ||
            (ts.isPropertyAccessExpression(n.expression.expression) &&
              n.expression.expression.name.text === "models"))
        )
          calls.push(n);
        ts.forEachChild(n, visit);
      };
      visit(src);
      expect(calls).toHaveLength(resolutions);
      for (const call of calls) {
        const ctx = call.arguments[2];
        if (!ctx || !ts.isObjectLiteralExpression(ctx))
          throw new Error("Explicit context required");
        const personal = ctx.properties.find(
          (p) =>
            ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === "personal",
        );
        if (!personal || !ts.isPropertyAssignment(personal))
          throw new Error("Must exclude personal");
        expect(personal.initializer.kind).toBe(ts.SyntaxKind.FalseKeyword);
      }
    },
  );

  test.each([
    [
      mkEnv(
        " https://p.test/v1/ ",
        " p-key ",
        " anthropic ",
        "https://s.test/v1",
        "s-key",
        "openai",
      ),
      { provider: "anthropic", baseURL: "https://p.test/v1", apiKey: "p-key" },
    ],
    [
      mkEnv(" ", "", " ", "https://s.test/v1/", "s-key", "deepseek"),
      { provider: "deepseek", baseURL: "https://s.test/v1", apiKey: "s-key" },
    ],
    [
      mkEnv(undefined, "p-key", undefined, "https://s.test/v1/", "s-key"),
      { provider: "openai", baseURL: "https://s.test/v1", apiKey: "p-key" },
    ],
  ] as const)("installationPlanningConnection env precedence case %#", async (env, exp) => {
    await withEnv(env, () => expect(installationPlanningConnection()).toEqual(exp));
  });

  test.each([
    [
      mkEnv(undefined, "", undefined, "https://private-host.test/v1", ""),
      "The Planning model is not configured",
      true,
      "private-host",
    ],
    [
      mkEnv(undefined, "   ", undefined, "https://private-host.test/v1", "   "),
      "The Planning model is not configured",
      true,
      "private-host",
    ],
    [
      mkEnv(undefined, "owned-private-key", "unsupported", undefined, undefined, "openai"),
      undefined,
      false,
      "owned-private-key",
    ],
  ] as const)(
    "installationPlanningConnection rejects invalid config %# without leaking secrets",
    async (env, msg, is503, secret) => {
      await withEnv(env, () => {
        if (msg) expect(installationPlanningConnection).toThrow(msg);
        else expect(installationPlanningConnection).toThrow();
        let cause: unknown;
        try {
          installationPlanningConnection();
        } catch (c) {
          cause = c;
        }
        if (is503) expect(cause).toMatchObject({ code: "unavailable", status: 503 });
        expect(String(cause)).not.toContain(secret);
      });
    },
  );

  test.each(modelProvider.options)(
    "%s installation Planning permits native endpoint and retains native protocol/auth",
    async (provider) => {
      await withEnv(mkEnv(undefined, "owned-native-key", provider), async () => {
        const conn = installationPlanningConnection();
        expect(conn).toEqual({ provider, apiKey: "owned-native-key" });
        const mid = provider === "openai" ? "gpt-6-luna" : "owned-model";
        const model = await nativeModel(conn, mid);
        if (provider === "openai") {
          expect(
            typeof model === "object" && model !== null && Reflect.get(model, "provider"),
          ).toBe("openai.responses");
          expect(modelProviderOptions(conn, mid)).toEqual({
            openai: { reasoningEffort: "low", store: false },
          });
        } else {
          expect(model).toEqual({ id: `${provider}/${mid}` as const, apiKey: "owned-native-key" });
          expect(modelProviderOptions(conn, mid)).toBeUndefined();
        }
      });

      const isAnth = provider === "anthropic";
      const isGoogle = provider === "google";
      const srv = serve(async (req) => {
        const b = (await req.json()) as { model?: string };
        if (!isGoogle) expect(b.model).toBe("owned-model");
        expect([
          new URL(req.url).pathname,
          req.headers.get(isAnth ? "x-api-key" : isGoogle ? "x-goog-api-key" : "authorization"),
          req.headers.get(isAnth || isGoogle ? "authorization" : "x-api-key"),
        ]).toEqual([
          isAnth
            ? "/v1/messages"
            : isGoogle
              ? "/v1/models/owned-model:generateContent"
              : "/v1/chat/completions",
          isAnth || isGoogle ? "owned-native-key" : "Bearer owned-native-key",
          null,
        ]);
        if (isAnth)
          return Response.json({
            id: "m1",
            type: "message",
            role: "assistant",
            model: b.model,
            content: [{ type: "text", text: "ok" }],
            stop_reason: "end_turn",
            stop_sequence: null,
            usage: { input_tokens: 3, output_tokens: 1 },
          });
        if (isGoogle)
          return Response.json({
            candidates: [
              { content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" },
            ],
            usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1, totalTokenCount: 4 },
          });
        return chatOk(b.model ?? "owned-model", { role: "assistant", content: "ok" });
      });
      await withEnv(mkEnv(srv.url, "owned-native-key", provider), async () => {
        const model = await nativeModel(installationPlanningConnection(), "owned-model");
        expect([(await runAgent(model)).text, srv.hits()]).toEqual(["ok", 1]);
      });
    },
  );
});

describe("execution policy bounds", () => {
  test.each([
    [6000, true],
    [9000, false],
  ] as const)("native step input counts provider prompt once (%i bytes)", async (len, ok) => {
    const srv = serve(() => chatOk("owned-input-bound", { role: "assistant", content: "Known" }));
    const model = await nativeModel({ baseURL: srv.url, apiKey: "k" }, "owned-input-bound");
    const agent = new Agent({
      id: "i",
      name: "i",
      ...nativeAgentPolicy,
      instructions: "Known.",
      model,
    });
    const run = agent.generate("x".repeat(len), {
      maxSteps: 1,
      modelSettings: { maxRetries: 0 },
      prepareStep: nativeStepGuard({ signal: sig(), maxInputBytes: 8192 }),
    });
    if (ok) expect((await run).text).toBe("Known");
    else await expect(run).rejects.toThrow("Model input bound reached");
    expect(srv.hits()).toBe(ok ? 1 : 0);
  });

  test("multimodal bounds, policy tool-loop budget, and rejection classification", async () => {
    const guard = nativeStepGuard({ signal: sig(), maxInputBytes: 1024, maxMediaBytes: 2048 });
    const img = (n: number) => ({
      type: "image-data",
      mediaType: "image/jpeg",
      data: Buffer.alloc(n, 1).toString("base64"),
    });
    const png = (n: number) => [
      {
        role: "user",
        content: [{ type: "file", mediaType: "image/png", data: Buffer.alloc(n, 1) }],
      },
    ];
    const okImg = img(1200);
    await guard({ messages: [{ role: "tool", content: [okImg] }], systemMessages: [] });
    expect(okImg.data.length).toBeGreaterThan(1024);
    const okPng = png(1200);
    const rawBuf = okPng[0]?.content[0]?.data;
    expect(
      nativeInputSize({ messages: okPng, systemMessages: [], maxMediaBytes: 2048 }),
    ).toMatchObject({ mediaBytes: 1200 });
    await guard({ messages: okPng, systemMessages: [] });
    expect(okPng[0]?.content[0]?.data).toBe(rawBuf);
    for (const messages of [
      [{ role: "user", content: "x".repeat(1025) }],
      [{ role: "tool", content: [img(3000)] }],
      png(3000),
    ])
      await expect(guard({ messages, systemMessages: [] })).rejects.toBeInstanceOf(
        ModelExecutionBoundError,
      );

    const tc = { id: "c1", type: "function", function: { name: "read", arguments: "{}" } };
    const srv = serve(() =>
      chatOk("owned-policy", { role: "assistant", tool_calls: [tc] }, "tool_calls"),
    );
    const agent = new Agent({
      id: "p",
      name: "p",
      ...nativeAgentPolicy,
      model: await nativeModel({ baseURL: srv.url, apiKey: "k" }, "owned-policy"),
      instructions: "Read",
      tools: {
        read: createTool({
          id: "r",
          description: "Read",
          inputSchema: z.object({}),
          execute: async () => "Known",
        }),
      },
    });
    expect(await agent.listErrorProcessors()).toEqual([]);
    const requests = { remaining: 1 };
    await expect(
      agent.generate("Read", {
        maxSteps: 4,
        modelSettings: { maxRetries: 0 },
        prepareStep: nativeStepGuard({ signal: sig(), requests, maxInputBytes: 8192 }),
      }),
    ).rejects.toThrow("Model requests bound reached");
    expect([srv.hits(), requests.remaining]).toEqual([1, 0]);

    const reqMsg = "Model requests bound reached. No additional provider request was started.";
    for (const [v, exp] of [
      [new ModelExecutionBoundError("input"), "input"],
      [{ cause: { name: "ModelExecutionBoundError", message: reqMsg } }, "requests"],
      [{ name: "Error", message: "private provider failure" }, undefined],
      [{ name: "ModelExecutionBoundError", message: "Unrecognized detail" }, undefined],
    ] as const)
      expect(modelExecutionBound(v)).toBe(exp);
    for (const [v, exp] of [
      [{ cause: { statusCode: 429 } }, true],
      [{ cause: { statusCode: 401 } }, true],
      [{ statusCode: 503 }, false],
      [new DOMException("Timeout", "TimeoutError"), false],
    ] as const)
      expect(knownModelRejection(v)).toBe(exp);
    await expect(
      nativeStepGuard({ signal: sig(), maxInputBytes: 10 })({
        messages: ["large input"],
        systemMessages: [],
      }),
    ).rejects.toBeInstanceOf(ModelExecutionBoundError);
  });

  test("runAiSdkLoop cancels leaked streams on error and feeds malformed tool JSON back to model", async () => {
    let streamCancelled = false;
    const errorStreamModel = {
      doStream: async () => ({
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "error", error: new Error("upstream stream broke") });
          },
          cancel() {
            streamCancelled = true;
          },
        }),
      }),
    } as unknown as AiSdkLanguageModel;

    await expect(
      runAiSdkLoop({
        model: errorStreamModel,
        system: "sys",
        prompt: "hi",
        maxSteps: 1,
        stream: true,
        abortSignal: sig(),
      }),
    ).rejects.toThrow("upstream stream broke");
    expect(streamCancelled).toBe(true);

    let step = 0;
    let executed = 0;
    const seenPrompts: unknown[] = [];
    const malformedToolModel = {
      doGenerate: async (opts: { prompt: unknown }) => {
        seenPrompts.push(opts.prompt);
        step++;
        if (step === 1) {
          return {
            content: [{ type: "tool-call", toolCallId: "tc-1", toolName: "echo", input: "{bad" }],
            finishReason: "tool-calls",
            usage: {},
          };
        }
        return {
          content: [{ type: "text", text: "recovered" }],
          finishReason: "stop",
          usage: {},
        };
      },
    } as unknown as AiSdkLanguageModel;

    const out = await runAiSdkLoop({
      model: malformedToolModel,
      system: "sys",
      prompt: "hi",
      maxSteps: 3,
      abortSignal: sig(),
      tools: {
        echo: {
          description: "echo",
          inputSchema: z.object({ text: z.string() }),
          execute: async () => {
            executed++;
            return "ok";
          },
        },
      },
    });
    expect(out.text).toBe("recovered");
    expect(executed).toBe(0);
    expect(out.steps[0]?.toolResults[0]).toMatchObject({
      toolCallId: "tc-1",
      toolName: "echo",
      isError: true,
    });
    expect(String(out.steps[0]?.toolResults[0]?.result)).toContain("Invalid JSON");
  });
});

describe("model request relay validation", () => {
  const post = (body: BodyInit, options?: { signal?: AbortSignal; headers?: HeadersInit }) =>
    new Request("http://owned.invalid", { method: "POST", body, ...options });

  function makeRelay() {
    const secret = "s".repeat(40);
    const attemptID = crypto.randomUUID();
    const token = runtimeModelToken(secret, attemptID, 1);
    const relay = createModelRelay(
      {
        db: {
          select: () => ({
            from: () => ({
              where: async () => [{ generation: 1, changeId: "chg-1", workspaceId: null }],
              innerJoin: () => ({
                where: async () => [
                  {
                    id: "turn-1",
                    modelId: "owned",
                    modelConnection: null,
                    codingReasoning: "medium",
                    sessionID: "sess-1",
                  },
                ],
              }),
            }),
          }),
        },
      } as never,
      secret,
      { baseURL: undefined, apiKey: undefined },
    );
    return { attemptID, token, relay };
  }

  test.each([
    ['{"model":"owned","reasoning":{"effort":"medium"}}', true],
    ['{"model":"owned","reasoning":{"effort":"low"}}', false],
    ['{"model":"owned","reasoning":{"effort":null}}', false],
    ['{"model":"owned","reasoning":"medium"}', false],
  ] as const)(
    "streamed model controls retain native semantics: %#",
    async (body, reasoningValid) => {
      const { attemptID, token, relay } = makeRelay();
      const bytes = new TextEncoder().encode(body);
      let i = 0;
      const req = post(
        new ReadableStream({
          pull(c) {
            if (i === bytes.byteLength) c.close();
            else c.enqueue(bytes.subarray(i, ++i));
          },
        }),
        { headers: { authorization: `Bearer ${token}` } },
      );
      const res = await relay(req, attemptID, "responses");
      expect(res.status).toBe(reasoningValid ? 503 : 403);
    },
  );

  test.each([
    '{"model":"owned"} {}',
    '{"model":"owned"',
    "\uFEFF{}",
    "[",
    new Uint8Array([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d]),
  ])("invalid native JSON or UTF-8 is rejected with 400: %#", async (body) => {
    const { attemptID, token, relay } = makeRelay();
    const res = await relay(
      post(body, { headers: { authorization: `Bearer ${token}` } }),
      attemptID,
      "responses",
    );
    expect(res.status).toBe(400);
  });

  test("HTTP byte overflow, content-length guard, missing body, and cancellation", async () => {
    const { attemptID, token, relay } = makeRelay();
    const auth = { authorization: `Bearer ${token}` };
    expect(
      (
        await relay(
          new Request("http://owned.invalid", { method: "POST", headers: auth }),
          attemptID,
          "responses",
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await relay(
          post('{"model":"owned"}', {
            headers: { ...auth, "content-length": String(maximumHTTPRequestBytes + 1) },
          }),
          attemptID,
          "responses",
        )
      ).status,
    ).toBe(413);
    const chunk = new Uint8Array(1024 * 1024);
    let sent = 0;
    const oversizedStream = new ReadableStream<Uint8Array>({
      pull(c) {
        if (sent > maximumHTTPRequestBytes) return c.close();
        sent += chunk.byteLength;
        c.enqueue(chunk);
      },
    });
    expect(
      (await relay(post(oversizedStream, { headers: auth }), attemptID, "responses")).status,
    ).toBe(413);

    const abort = new AbortController();
    const started = Promise.withResolvers<void>();
    let cancelled = false;
    const reading = relay(
      post(
        new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode('{"model":"owned"'));
            started.resolve();
          },
          cancel() {
            cancelled = true;
          },
        }),
        { headers: auth, signal: abort.signal },
      ),
      attemptID,
      "responses",
    );
    await started.promise;
    abort.abort();
    expect((await reading).status).toBe(400);
    expect(cancelled).toBe(true);
  });

  test("build-turn relay returns 502 when model connection resolution fails", async () => {
    const secret = "s".repeat(40);
    const attemptID = crypto.randomUUID();
    const token = runtimeModelToken(secret, attemptID, 1);
    const relay = createModelRelay(
      {
        db: {
          select: () => ({
            from: () => ({
              where: async () => [{ generation: 1, changeId: "chg-1", workspaceId: null }],
              innerJoin: () => ({
                where: async () => [
                  {
                    id: "turn-1",
                    modelId: "owned",
                    modelConnection: { connectionID: crypto.randomUUID(), version: 1 },
                    codingReasoning: null,
                    sessionID: "sess-1",
                  },
                ],
              }),
            }),
          }),
        },
      } as never,
      secret,
      { baseURL: undefined, apiKey: undefined },
      undefined,
      {
        resolve: async () => {
          throw new Error("vault unavailable");
        },
      } as never,
    );
    const res = await relay(
      post('{"model":"owned"}', { headers: { authorization: `Bearer ${token}` } }),
      attemptID,
      "chat/completions",
    );
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "Model provider is unavailable" });
  });
});

describe("connection state & save error formatting", () => {
  const sample: ModelConnectionView = {
    connectionID: "abcdef123456",
    version: 3,
    provider: "openai",
    endpoint: "https://my-resource.openai.azure.com/openai/v1",
    configured: true,
  };

  test("connectionLabel, catalogue upsert, and role access status", () => {
    expect(connectionLabel(sample)).toBe("Azure · my-resource · abcdef");
    expect(
      connectionLabel({ connectionID: "1234567890", provider: "anthropic", endpoint: null }),
    ).toBe("anthropic · 123456");

    for (const [checking, deploymentConfigured, exp] of [
      [true, false, "Checking access…"],
      [false, false, "Not configured"],
      [false, true, "Access not checked"],
    ] as const)
      expect(
        describeRoleAccessStatus({
          checking,
          active: undefined,
          deploymentConfigured,
          endpoint: null,
        }),
      ).toBe(exp);

    const catalogue: Catalogue = {
      providers: [],
      connections: [sample],
      roles: [],
      deployment: [],
    };
    expect(
      upsertCatalogueConnection(catalogue, { ...sample, version: 4 })?.connections.map(
        (c) => c.version,
      ),
    ).toEqual([4]);

    const readyRole: Catalogue["roles"][number] = {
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
          limits: { requests: null, tokens: null, remainingRequests: null, remainingTokens: null },
        },
      },
    };
    expect(
      describeRoleAccessStatus({
        checking: false,
        active: readyRole,
        deploymentConfigured: false,
        endpoint: null,
      }),
    ).toBe(t("settingsCore.modelsStatusChecked"));
  });

  test.each([
    [
      "maps backend fresh-auth error",
      new Error("Sign in again before changing protected settings"),
      true,
      t("settingsCore.reauthDescription"),
    ],
    [
      "preserves ordinary Error messages",
      new Error("Model endpoint must use HTTPS"),
      false,
      "Model endpoint must use HTTPS",
    ],
    [
      "falls back for non-Error causes",
      "unexpected",
      false,
      t("settingsCore.modelsSaveConnectionFailed"),
    ],
  ] as const)("connection save error formatting: %s", (_name, cause, freshRequired, expected) => {
    expect([isFreshAuthRequiredError(cause), formatConnectionSaveError(cause)]).toEqual([
      freshRequired,
      expected,
    ]);
  });

  test("model connection resolve() isolates cache by version, rejects version mismatch, and invalidates all versions on save()", async () => {
    type ConnectionRow = {
      connectionId: string;
      version: number;
      provider: "openai" | "anthropic";
      endpoint: string;
      secretKey: string;
    };
    const dialect = new PgDialect();
    const connA = crypto.randomUUID();
    const connB = crypto.randomUUID();
    const managerID = crypto.randomUUID();
    const rows: ConnectionRow[] = [
      {
        connectionId: connA,
        version: 1,
        provider: "openai",
        endpoint: "https://api.openai.com/v1",
        secretKey: `models/${connA}/v1`,
      },
      {
        connectionId: connA,
        version: 2,
        provider: "openai",
        endpoint: "https://api.openai.com/v1",
        secretKey: `models/${connA}/v2`,
      },
      {
        connectionId: connB,
        version: 1,
        provider: "anthropic",
        endpoint: "https://api.anthropic.com/v1",
        secretKey: `models/${connB}/v1`,
      },
    ];
    const stored = new Map<string, StoredModelConnection>([
      [
        `models/${connA}/v1`,
        {
          commandID: crypto.randomUUID(),
          connectionID: connA,
          provider: "openai",
          endpoint: "https://api.openai.com/v1",
          apiKey: "secret-a-v1",
        },
      ],
      [
        `models/${connA}/v2`,
        {
          commandID: crypto.randomUUID(),
          connectionID: connA,
          provider: "openai",
          endpoint: "https://api.openai.com/v1",
          apiKey: "secret-a-v2",
        },
      ],
      [
        `models/${connB}/v1`,
        {
          commandID: crypto.randomUUID(),
          connectionID: connB,
          provider: "anthropic",
          endpoint: "https://api.anthropic.com/v1",
          apiKey: "secret-b-v1",
        },
      ],
    ]);

    let dbReads = 0;
    let secretReads = 0;
    let forceMismatchedRow = false;

    const fakeDb = {
      select: () => ({
        from: () => ({
          innerJoin: () => ({
            where: () => {
              const accountRows = [
                {
                  id: managerID,
                  disabledAt: null,
                  directoryDisabledAt: null,
                  administratorSince: new Date(),
                },
              ];
              return Object.assign(Promise.resolve(accountRows), {
                for: () => Promise.resolve(accountRows),
              });
            },
          }),
          where: (condition: SQL) => ({
            orderBy: () => ({
              limit: async () => {
                dbReads += 1;
                const { params } = dialect.sqlToQuery(condition);
                const id = String(params[1] ?? "");
                const requestedVersion = typeof params[2] === "number" ? params[2] : undefined;
                if (forceMismatchedRow) {
                  const anyRow = rows.find((r) => r.connectionId === id);
                  return anyRow ? [{ ...anyRow, version: anyRow.version + 100 }] : [];
                }
                const matching = rows
                  .filter(
                    (r) =>
                      r.connectionId === id &&
                      (requestedVersion === undefined || r.version === requestedVersion),
                  )
                  .sort((a, b) => b.version - a.version);
                return matching.slice(0, 1);
              },
            }),
          }),
        }),
      }),
      insert: () => ({
        values: async (val: {
          connectionId: string;
          connectionVersion: number;
          settings: { provider: "openai" | "anthropic"; endpoint: string; secretKey: string };
        }) => {
          rows.push({
            connectionId: val.connectionId,
            version: val.connectionVersion,
            provider: val.settings.provider,
            endpoint: val.settings.endpoint,
            secretKey: val.settings.secretKey,
          });
        },
      }),
    };

    const fakeClient = Object.assign(fakeDb, {
      begin: async <T>(fn: (tx: unknown) => Promise<T>) => fn(fakeDb),
    });

    const secrets: ModelSecrets = {
      configured: true,
      read: async (key) => {
        secretReads += 1;
        return stored.get(key);
      },
      create: async (key, value) => {
        stored.set(key, value);
      },
    };

    const connections = createModelConnections(
      { db: fakeDb, client: fakeClient } as never,
      secrets,
      "test-signing-key",
    );

    // Version-isolated cache reads
    expect((await connections.resolve(connA, 1)).apiKey).toBe("secret-a-v1");
    expect((await connections.resolve(connA, 1)).apiKey).toBe("secret-a-v1");
    expect([dbReads, secretReads]).toEqual([1, 1]);

    expect((await connections.resolve(connA, 2)).apiKey).toBe("secret-a-v2");
    expect((await connections.resolve(connA)).apiKey).toBe("secret-a-v2");
    expect((await connections.resolve(connB, 1)).apiKey).toBe("secret-b-v1");
    expect([dbReads, secretReads]).toEqual([4, 4]);

    // Unknown version rejects instead of falling back to cached version
    await expect(connections.resolve(connA, 99)).rejects.toThrow(
      "The admitted model connection is unavailable",
    );

    // Defensive version mismatch guard rejects rows whose version does not match requested version
    forceMismatchedRow = true;
    await expect(connections.resolve(connA, 3)).rejects.toThrow(
      "The admitted model connection is unavailable",
    );
    forceMismatchedRow = false;

    // save() clears all cached versions for connA while leaving connB cached
    const saved = await connections.save(managerID, {
      commandID: crypto.randomUUID(),
      connectionID: connA,
      version: 2,
      provider: "openai",
      endpoint: null,
      apiKey: "secret-a-v3",
    });
    expect(saved.version).toBe(3);

    const dbReadsBeforePostSave = dbReads;
    const secretReadsBeforePostSave = secretReads;
    expect((await connections.resolve(connB, 1)).apiKey).toBe("secret-b-v1");
    expect([dbReads, secretReads]).toEqual([dbReadsBeforePostSave, secretReadsBeforePostSave]);

    expect((await connections.resolve(connA)).apiKey).toBe("secret-a-v3");
    expect((await connections.resolve(connA, 1)).apiKey).toBe("secret-a-v1");
    expect([dbReads, secretReads]).toEqual([
      dbReadsBeforePostSave + 2,
      secretReadsBeforePostSave + 2,
    ]);
  });
});
