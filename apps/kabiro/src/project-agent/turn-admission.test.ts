import { describe, expect, test } from "bun:test";
import type { ModelConnectionReference } from "#domain/conversation/model-connection";
import type { ModelRole } from "#domain/conversation/model-inheritance";
import type { DatabaseTransaction } from "#db/client";
import { CommandError } from "../command-error";
import { resolveTechnicalDesignModel } from "./turn-admission";
import { resolveEnvTechnicalConnection } from "./turn-execution";
import type { ProjectTurnAdmissionDeps } from "./turn-types";

const scope = { projectID: crypto.randomUUID(), userID: crypto.randomUUID() };
const tx = {} as DatabaseTransaction;

async function withEnv<T>(
  values: Record<string, string | undefined>,
  run: () => T | Promise<T>,
): Promise<T> {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(values)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await run();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function makeDeps(options: {
  resolve: (role: ModelRole) => Promise<string>;
  reference: (role: "planning" | "build") => Promise<ModelConnectionReference | undefined>;
}): Pick<ProjectTurnAdmissionDeps, "modelSettings" | "modelConnections"> {
  return {
    modelSettings: {
      resolve: (role: ModelRole) => options.resolve(role),
    } as unknown as ProjectTurnAdmissionDeps["modelSettings"],
    modelConnections: {
      reference: (role: "planning" | "build") => options.reference(role),
    } as unknown as ProjectTurnAdmissionDeps["modelConnections"],
  };
}

describe("resolveTechnicalDesignModel", () => {
  test("prefers the Coding (build) model and connection when a build role connection is configured", async () => {
    const buildConnection = { connectionID: crypto.randomUUID(), version: 2 };
    const planningConnection = { connectionID: crypto.randomUUID(), version: 1 };
    const resolvedRoles: ModelRole[] = [];
    const deps = makeDeps({
      resolve: async (role) => {
        resolvedRoles.push(role);
        return role === "build" ? "gpt-6.1-sol" : "gpt-6-luna";
      },
      reference: async (role) => (role === "build" ? buildConnection : planningConnection),
    });

    const result = await resolveTechnicalDesignModel(deps, tx, scope);
    expect(result).toEqual({ modelId: "gpt-6.1-sol", modelConnection: buildConnection });
    expect(resolvedRoles).toEqual(["build"]);
  });

  test("falls back gracefully to the Planning model when only a planning role connection is configured", async () => {
    const planningConnection = { connectionID: crypto.randomUUID(), version: 1 };
    const resolvedRoles: ModelRole[] = [];
    const deps = makeDeps({
      resolve: async (role) => {
        resolvedRoles.push(role);
        return role === "build" ? "gpt-6.1-sol" : "gpt-6-luna";
      },
      reference: async (role) => (role === "planning" ? planningConnection : undefined),
    });

    const result = await withEnv(
      { KABIRO_AGENT_MODEL_ID: "gpt-6.1-sol", KABIRO_MODEL_API_KEY: "env-key" },
      () => resolveTechnicalDesignModel(deps, tx, scope),
    );
    expect(result).toEqual({ modelId: "gpt-6-luna", modelConnection: planningConnection });
    expect(resolvedRoles).toEqual(["planning"]);
  });

  test("falls back gracefully to the Planning model when the Coding model is unavailable", async () => {
    const buildConnection = { connectionID: crypto.randomUUID(), version: 2 };
    const planningConnection = { connectionID: crypto.randomUUID(), version: 1 };
    const deps = makeDeps({
      resolve: async (role) => {
        if (role === "build") throw new CommandError("unavailable", "Coding model unapproved");
        return "gpt-6-luna";
      },
      reference: async (role) => (role === "build" ? buildConnection : planningConnection),
    });

    const result = await resolveTechnicalDesignModel(deps, tx, scope);
    expect(result).toEqual({ modelId: "gpt-6-luna", modelConnection: planningConnection });
  });

  test("uses the Coding model in env-only deployments when KABIRO_AGENT_MODEL_ID and KABIRO_MODEL_API_KEY are set", async () => {
    const deps = makeDeps({
      resolve: async (role) => (role === "build" ? "gpt-6.1-sol" : "gpt-6-luna"),
      reference: async () => undefined,
    });

    const withCoding = await withEnv(
      { KABIRO_AGENT_MODEL_ID: "gpt-6.1-sol", KABIRO_MODEL_API_KEY: "owned-coding-key" },
      () => resolveTechnicalDesignModel(deps, tx, scope),
    );
    expect(withCoding).toEqual({ modelId: "gpt-6.1-sol" });

    const withoutCodingModel = await withEnv(
      { KABIRO_AGENT_MODEL_ID: undefined, KABIRO_MODEL_API_KEY: "owned-coding-key" },
      () => resolveTechnicalDesignModel(deps, tx, scope),
    );
    expect(withoutCodingModel).toEqual({ modelId: "gpt-6-luna" });
  });
});

describe("resolveEnvTechnicalConnection", () => {
  test("selects the Coding env connection for Coding models and Planning env connection on fallback", async () => {
    await withEnv(
      {
        KABIRO_AGENT_MODEL_ID: "gpt-6.1-sol",
        KABIRO_PROJECT_AGENT_MODEL: "gpt-6-luna",
        KABIRO_MODEL_PROVIDER: "openai",
        KABIRO_MODEL_BASE_URL: "https://coding.kabiro.test/v1/",
        KABIRO_MODEL_API_KEY: "owned-coding-key",
        KABIRO_PLANNING_MODEL_PROVIDER: "anthropic",
        KABIRO_PLANNING_MODEL_BASE_URL: "https://planning.kabiro.test/v1/",
        KABIRO_PLANNING_MODEL_API_KEY: "owned-planning-key",
      },
      () => {
        expect(resolveEnvTechnicalConnection("gpt-6.1-sol")).toEqual({
          provider: "openai",
          baseURL: "https://coding.kabiro.test/v1",
          apiKey: "owned-coding-key",
        });
        expect(resolveEnvTechnicalConnection("gpt-6-luna")).toEqual({
          provider: "anthropic",
          baseURL: "https://planning.kabiro.test/v1",
          apiKey: "owned-planning-key",
        });
      },
    );
  });
});
