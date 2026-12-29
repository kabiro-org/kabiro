import { expect, test } from "bun:test";
import { anthropic } from "@opencode/ai/providers/anthropic";
import { openai } from "@opencode/ai/providers/openai";
import { createRoot, createSignal, flush } from "solid-js";
import { withEnv } from "../../../../../test/fixtures/integration-helpers";
import { knownModelRejection } from "../orchestrator/turn-publication";
import { modelEnvironment } from "./controller";
import * as nm from "./native";

test.each(["system", "project", "personal"] as const)(
  "Models scope follows router search and history: %s",
  async (initial) => {
    const source = await Bun.file(`${import.meta.dir}/settings.tsx`).text();
    const start = source.indexOf("export function ModelSettings(");
    const prefix = source.slice(start, source.indexOf("  return (", start));
    const setup = `${prefix}return selectedScope;\n}`;
    const code = new Bun.Transpiler({ loader: "ts" }).transformSync(
      setup.replace("export function", "function"),
    );
    const mount = new Function("createMemo", "t", `${code}\nreturn ModelSettings;`)(
      (compute: () => unknown) => compute,
      (key: string) => key,
    );
    createRoot((dispose) => {
      try {
        const [routeScope, navigate] = createSignal<string>(initial);
        const props = {
          systemManager: true,
          projectManager: true,
          developer: true,
          project: { id: "p", name: "Project" },
          get scope() {
            return routeScope();
          },
          onScopeChange: navigate,
        };
        const selected = mount(props) as () => string;
        expect(selected()).toBe(initial);
        for (const next of ["personal", "system", "project", initial]) {
          navigate(next);
          flush();
          expect(selected()).toBe(next);
        }
        props.onScopeChange("personal");
        flush();
        expect(selected()).toBe("personal");
        expect(source).not.toContain("rawScope");
        expect(source).toContain("onChange={props.onScopeChange}");
      } finally {
        dispose();
      }
    });
    const workspace = await Bun.file(
      `${import.meta.dir}/../../app/desktop/settings-workspace.tsx`,
    ).text();
    expect(workspace).toContain("scope={selection().scope}");
    expect(workspace).toContain('onScopeChange={(scope) => selectCategory(scope, "models")}');
  },
);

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
    knownModelRejection({ cause: { statusCode: 429 } }),
    knownModelRejection({ statusCode: 503 }),
  ]).toEqual([true, false]);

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
