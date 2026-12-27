import { expect, test } from "bun:test";
import { anthropic } from "@opencode/ai/providers/anthropic";
import { openai } from "@opencode/ai/providers/openai";
import type { ModelConnectionView } from "#domain/models";
import { withEnv } from "../../../../../test/fixtures/integration-helpers";
import * as cs from "./connection-state";
import { modelEnvironment } from "./controller";
import * as ep from "./execution-policy";
import * as nm from "./native";

test("catalogue, endpoint validation, execution bounds, and env defaults", async () => {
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

  expect([
    ep.modelExecutionBound(new ep.ModelExecutionBoundError("input")),
    ep.knownModelRejection({ cause: { statusCode: 429 } }),
    ep.knownModelRejection({ statusCode: 503 }),
  ]).toEqual(["input", true, false]);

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

test("connection-state labels, role access status, and available models", () => {
  const sample: ModelConnectionView = {
    connectionID: "abcdef123456",
    version: 3,
    provider: "openai",
    endpoint: "https://my-resource.openai.azure.com/openai/v1",
    configured: true,
    discoveredModels: ["proxy-alpha", "gpt-5.4"],
  };
  const role = {
    role: "planning" as const,
    active: { connectionID: sample.connectionID, modelId: "custom" },
  };
  expect([
    cs.connectionLabel(sample),
    cs.describeRoleAccessStatus(undefined),
    cs.describeRoleAccessStatus(role),
  ]).toEqual(["Azure · my-resource · abcdef", "Not configured", "Active"]);
  const data: cs.Catalogue = {
    providers: [{ provider: "openai", label: "OpenAI", models: ["gpt-5.4", "gpt-4.1"] }],
    connections: [sample],
    roles: [role],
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
});
