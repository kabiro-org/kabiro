import { expect, test } from "bun:test";
import type { DatabaseTransaction } from "#db/client";
import type { ModelConnectionReference } from "#domain/conversation/model-connection";
import type { ModelRole } from "#domain/conversation/model-inheritance";
import { CommandError } from "../../shared/command-error";
import { resolveTechnicalDesignModel } from "./turn-admission";
import { resolveEnvTechnicalConnection } from "./turn-execution";
import type { ProjectTurnAdmissionDeps } from "./turn-types";

const scope = { projectID: crypto.randomUUID(), userID: crypto.randomUUID() };
const tx = {} as DatabaseTransaction;
const buildC: ModelConnectionReference = { connectionID: crypto.randomUUID(), version: 2 };
const planC: ModelConnectionReference = { connectionID: crypto.randomUUID(), version: 1 };

async function withEnv<T>(values: Record<string, string | undefined>, run: () => T | Promise<T>) {
  const prev = new Map(Object.keys(values).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(values))
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  try {
    return await run();
  } finally {
    for (const [k, v] of prev)
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
  }
}

test.each([
  [
    { build: buildC, planning: planC },
    false,
    {},
    { modelId: "gpt-6.1-sol", modelConnection: buildC },
    ["build"],
  ],
  [
    { planning: planC },
    false,
    { KABIRO_AGENT_MODEL_ID: "gpt-6.1-sol", KABIRO_MODEL_API_KEY: "k" },
    { modelId: "gpt-6-luna", modelConnection: planC },
    ["planning"],
  ],
  [
    { build: buildC, planning: planC },
    true,
    {},
    { modelId: "gpt-6-luna", modelConnection: planC },
    ["build", "planning"],
  ],
  [
    {},
    false,
    { KABIRO_AGENT_MODEL_ID: "gpt-6.1-sol", KABIRO_MODEL_API_KEY: "k" },
    { modelId: "gpt-6.1-sol" },
    ["build"],
  ],
  [
    {},
    false,
    { KABIRO_AGENT_MODEL_ID: undefined, KABIRO_MODEL_API_KEY: "k" },
    { modelId: "gpt-6-luna" },
    ["planning"],
  ],
] as const)("resolveTechnicalDesignModel case %#", async (refs, buildErr, env, expected, roles) => {
  const resolved: ModelRole[] = [];
  const deps = {
    modelSettings: {
      resolve: async (role: ModelRole) => {
        resolved.push(role);
        if (role === "build" && buildErr) throw new CommandError("unavailable", "Unapproved");
        return role === "build" ? "gpt-6.1-sol" : "gpt-6-luna";
      },
    },
    modelConnections: {
      reference: async (role: "planning" | "build") =>
        (refs as Partial<Record<"planning" | "build", ModelConnectionReference>>)[role],
    },
  } as unknown as Pick<ProjectTurnAdmissionDeps, "modelSettings" | "modelConnections">;
  expect(await withEnv(env, () => resolveTechnicalDesignModel(deps, tx, scope))).toEqual(expected);
  expect(resolved).toEqual([...roles]);
});

test("resolveEnvTechnicalConnection selects Coding vs Planning env connection", async () => {
  await withEnv(
    {
      KABIRO_AGENT_MODEL_ID: "gpt-6.1-sol",
      KABIRO_PROJECT_AGENT_MODEL: "gpt-6-luna",
      KABIRO_MODEL_PROVIDER: "openai",
      KABIRO_MODEL_BASE_URL: "https://coding.kabiro.test/v1/",
      KABIRO_MODEL_API_KEY: "coding-key",
      KABIRO_PLANNING_MODEL_PROVIDER: "anthropic",
      KABIRO_PLANNING_MODEL_BASE_URL: "https://planning.kabiro.test/v1/",
      KABIRO_PLANNING_MODEL_API_KEY: "planning-key",
    },
    () => {
      expect(resolveEnvTechnicalConnection("gpt-6.1-sol")).toEqual({
        provider: "openai",
        baseURL: "https://coding.kabiro.test/v1",
        apiKey: "coding-key",
      });
      expect(resolveEnvTechnicalConnection("gpt-6-luna")).toEqual({
        provider: "anthropic",
        baseURL: "https://planning.kabiro.test/v1",
        apiKey: "planning-key",
      });
    },
  );
});
