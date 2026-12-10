import { afterEach, expect, test } from "bun:test";
import { Agent } from "@mastra/core/agent";
import ts from "typescript";
import { modelProvider } from "#domain/models";
import { modelProviderOptions, nativeModel } from "./native";
import { installationPlanningConnection } from "./resolver";

const keys = [
  "KABIRO_PLANNING_MODEL_BASE_URL",
  "KABIRO_PLANNING_MODEL_API_KEY",
  "KABIRO_PLANNING_MODEL_PROVIDER",
  "KABIRO_MODEL_BASE_URL",
  "KABIRO_MODEL_API_KEY",
  "KABIRO_MODEL_PROVIDER",
] as const;

const servers: ReturnType<typeof Bun.serve>[] = [];
afterEach(async () => {
  while (servers.length) await servers.pop()?.stop(true);
});

const mkEnv = (...vals: (string | undefined)[]) =>
  Object.fromEntries(keys.map((k, i) => [k, vals[i]]).filter(([, v]) => v !== undefined));

async function withEnv<T>(env: Record<string, string | undefined>, op: () => T | Promise<T>) {
  const prev = keys.map((k) => process.env[k]);
  try {
    for (const k of keys)
      if (env[k] === undefined) delete process.env[k];
      else process.env[k] = env[k];
    return await op();
  } finally {
    keys.forEach((k, i) => {
      if (prev[i] === undefined) delete process.env[k];
      else process.env[k] = prev[i];
    });
  }
}

test.each([
  ["../learning/worker.ts", 2],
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
        ((ts.isIdentifier(n.expression.expression) && n.expression.expression.text === "models") ||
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
      if (!ctx || !ts.isObjectLiteralExpression(ctx)) throw new Error("Explicit context required");
      const personal = ctx.properties.find(
        (p) => ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === "personal",
      );
      if (!personal || !ts.isPropertyAssignment(personal)) throw new Error("Must exclude personal");
      expect(personal.initializer.kind).toBe(ts.SyntaxKind.FalseKeyword);
    }
  },
);

test.each([
  [
    mkEnv(" https://p.test/v1/ ", " p-key ", " anthropic ", "https://s.test/v1", "s-key", "openai"),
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
        expect(typeof model === "object" && model !== null && Reflect.get(model, "provider")).toBe(
          "openai.responses",
        );
        expect(modelProviderOptions(conn, mid)).toEqual({
          openai: { reasoningEffort: "low", store: false },
        });
      } else {
        expect(model).toEqual({ id: `${provider}/${mid}` as const, apiKey: "owned-native-key" });
        expect(modelProviderOptions(conn, mid)).toBeUndefined();
      }
    });

    let reqs = 0;
    const isAnth = provider === "anthropic";
    const isGoogle = provider === "google";
    const srv = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        reqs++;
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
        return Response.json(
          isAnth
            ? {
                id: "m1",
                type: "message",
                role: "assistant",
                model: b.model,
                content: [{ type: "text", text: "ok" }],
                stop_reason: "end_turn",
                stop_sequence: null,
                usage: { input_tokens: 3, output_tokens: 1 },
              }
            : isGoogle
              ? {
                  candidates: [
                    {
                      content: { role: "model", parts: [{ text: "ok" }] },
                      finishReason: "STOP",
                    },
                  ],
                  usageMetadata: {
                    promptTokenCount: 3,
                    candidatesTokenCount: 1,
                    totalTokenCount: 4,
                  },
                }
              : {
                  id: "c1",
                  object: "chat.completion",
                  created: 1,
                  model: b.model,
                  choices: [
                    {
                      index: 0,
                      message: { role: "assistant", content: "ok" },
                      finish_reason: "stop",
                    },
                  ],
                  usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
                },
        );
      },
    });
    servers.push(srv);
    await withEnv(
      mkEnv(`http://127.0.0.1:${srv.port}/v1`, "owned-native-key", provider),
      async () => {
        const model = await nativeModel(installationPlanningConnection(), "owned-model");
        const res = await new Agent({
          id: "t",
          name: "t",
          instructions: "Brief",
          model,
          maxRetries: 0,
        }).generate("hi", {
          abortSignal: AbortSignal.timeout(2000),
        });
        expect([res.text, reqs]).toEqual(["ok", 1]);
      },
    );
  },
);
