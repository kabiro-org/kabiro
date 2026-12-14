import { describe, expect, test } from "bun:test";
import type { createDatabase } from "#db/client";
import { parseSubstrateProjectTemplate } from "#runtime-kubernetes/substrate-project-template";
import {
  configurationPath,
  requiredConfiguration,
  SetupConfigurationError,
  scanRepositoryAdoption,
  validateAdoptionFiles,
  validateConfiguration,
  validateRepositoryActorTemplate,
} from "./configuration";
import { createSetupReadiness } from "./readiness";
import { nativeStarterImages, starterFiles } from "./starter";

const templatePath = ".kabiro/actor-template.json";
const workflowPath = ".forgejo/workflows/kabiro-verification.yml";
const digestA = "a".repeat(64);
const digestB = "b".repeat(64);

function nativeTemplate(workEnvValue?: string) {
  return {
    containers: [
      {
        name: "work",
        image: `registry.example.test/work@sha256:${digestA}`,
        ...(workEnvValue !== undefined
          ? { env: [{ name: "APP_VALUE", value: workEnvValue }] }
          : { env: [{ name: "DATABASE_URL", value: "postgres://postgres/project" }] }),
        volumeMounts: [{ name: "source", mountPath: "/workspaces/project" }],
      },
      {
        name: "postgres",
        image: `registry.example.test/postgres@sha256:${digestB}`,
        command: ["/usr/local/bin/docker-entrypoint.sh", "postgres"],
        env: [{ name: "PGDATA", value: "/data/pgdata" }],
        volumeMounts: [{ name: "database", mountPath: "/data" }],
      },
    ],
    volumes: [
      { name: "source", durableDir: {} },
      { name: "database", durableDir: {} },
    ],
  };
}

function validFiles() {
  return [
    { path: templatePath, content: JSON.stringify(nativeTemplate()) },
    {
      path: ".kabiro/system.json",
      content: JSON.stringify({
        version: 1,
        primaryApp: "web",
        apps: [
          {
            id: "web",
            label: "Web",
            command: ["bun", "run", "dev"],
            port: 3000,
            healthPath: "/health",
          },
        ],
      }),
    },
    {
      path: workflowPath,
      content:
        "on: pull_request\njobs:\n  verify:\n    runs-on: kabiro-verification\n    steps:\n      - run: bun test\n",
    },
  ];
}

describe("deterministic setup configuration validation", () => {
  test.each([
    [".kabiro/actor-template.json", true],
    [".kabiro/system.json", true],
    [".forgejo/workflows/kabiro-verification.yml", true],
    ["src/index.ts", false],
    ["../escape.json", false],
  ])("configurationPath(%s) === %s", (path, expected) => {
    expect(configurationPath(path)).toBe(expected);
  });

  test("validates valid factory files and rejects malformed templates, contracts, and workflows", () => {
    expect(() => validateConfiguration(validFiles())).not.toThrow();

    expect(() =>
      validateConfiguration([
        { path: templatePath, content: JSON.stringify(nativeTemplate("${SECRET}")) },
      ]),
    ).toThrow("interpolation is not supported");

    expect(() => validateConfiguration([{ path: ".kabiro/system.json", content: "{}" }])).toThrow();

    expect(() =>
      validateConfiguration([
        {
          path: workflowPath,
          content:
            "on: push\njobs:\n  verify:\n    runs-on: kabiro-verification\n    steps:\n      - run: bun test\n",
        },
      ]),
    ).toThrow(SetupConfigurationError);

    expect(() =>
      validateConfiguration([
        {
          path: workflowPath,
          content:
            "on: pull_request\njobs:\n  a:\n    runs-on: kabiro-verification\n    steps:\n      - run: echo a\n  b:\n    runs-on: kabiro-verification\n    steps:\n      - run: echo b\n",
        },
      ]),
    ).toThrow("one assigned runner job");
  });

  test.each([
    ["", "fixed repository-relative"],
    ["../outside.json", "fixed repository-relative"],
    ["path/with$var.json", "fixed repository-relative"],
  ])("validateRepositoryActorTemplate rejects unsafe path %s", async (unsafePath, msg) => {
    await expect(
      validateRepositoryActorTemplate(unsafePath, async () => JSON.stringify(nativeTemplate())),
    ).rejects.toThrow(msg);
  });

  test("validateRepositoryActorTemplate enforces 64KB bound and valid template JSON", async () => {
    await expect(
      validateRepositoryActorTemplate(templatePath, async () => "x".repeat(64_001)),
    ).rejects.toThrow("size bound");
    await expect(
      validateRepositoryActorTemplate(templatePath, async () => JSON.stringify(nativeTemplate())),
    ).resolves.toBeUndefined();
  });

  test("validateAdoptionFiles reports duplicate and invalid files deterministically", () => {
    const files = validFiles();
    expect(validateAdoptionFiles(files)).toEqual({ valid: true, errors: [] });

    const firstFile = files[0];
    if (!firstFile) throw new Error("Expected first fixture file");
    const invalid = validateAdoptionFiles([
      firstFile,
      firstFile,
      { path: ".kabiro/system.json", content: "not-json" },
    ]);
    expect(invalid.valid).toBe(false);
    expect(invalid.errors.map((e) => e.path)).toEqual([templatePath, ".kabiro/system.json"]);
  });

  test("scanRepositoryAdoption detects runtimes, CI, IaC, agents, and Orchestrator handover", () => {
    const report = scanRepositoryAdoption([
      "./package.json",
      "bun.lock",
      ".github/workflows/ci.yml",
      "infra/main.tf",
      "mastra/agent.ts",
      ".env.example",
    ]);
    expect(report.ready).toBe(false);
    expect(report.factoryFiles.missing).toEqual(requiredConfiguration);
    expect(report.runtimes).toEqual(["bun", "node"]);
    expect(report.ciFiles).toEqual([".github/workflows/ci.yml"]);
    expect(report.iac.terraform).toEqual(["infra/main.tf"]);
    expect(report.agents.frameworks).toEqual(["mastra"]);
    expect(report.envTemplates).toEqual([".env.example"]);
    expect(report.recommendations.some((r) => r.includes("Orchestrator"))).toBe(true);

    const ready = scanRepositoryAdoption(requiredConfiguration);
    expect(ready.ready).toBe(true);
    expect(ready.factoryFiles.missing).toEqual([]);
  });
});

describe("starter template catalog", () => {
  test("validates pinned native starter images and builds template files", async () => {
    const images = {
      platform: "linux/arm64" as const,
      development: `registry.example.test/dev@sha256:${digestA}`,
      postgres: `registry.example.test/pg@sha256:${digestB}`,
    };
    expect(nativeStarterImages("linux/arm64", images)).toEqual(images);
    expect(() => nativeStarterImages("linux/amd64", images)).toThrow("do not match");
    expect(() => nativeStarterImages("linux/arm64", undefined)).toThrow("KABIRO_STARTER_IMAGES");

    const files = await starterFiles({ platform: "linux/arm64", images });
    const tpl = files.find((f) => f.path === templatePath);
    if (!tpl) throw new Error("Expected starter actor template");
    expect(() => parseSubstrateProjectTemplate(tpl.content)).not.toThrow();
    expect(files.some((f) => f.path === ".kabiro/system.json")).toBe(true);
    expect(files.some((f) => f.path === workflowPath)).toBe(true);
  });

  test.each([
    {
      name: "single-object generation succeeded",
      knowledgeState: { generation: { id: "gen-1", state: "succeeded" } },
      expectedState: "ready",
    },
    {
      name: "single-object generation failed",
      knowledgeState: { generation: { id: "gen-1", state: "failed" } },
      expectedState: "failed",
    },
    {
      name: "legacy generations array fallback",
      knowledgeState: { generations: [{ id: "gen-1", state: "succeeded" }] },
      expectedState: "ready",
    },
  ])(
    "setup readiness status observes wiki completion from $name",
    async ({ knowledgeState, expectedState }) => {
      const database = {
        client: {},
        db: {
          select() {
            return {
              from() {
                return {
                  where: async () => [
                    {
                      setupReadiness: {
                        wiki: {
                          id: "entry-1",
                          state: "running",
                          payload: { task: "wiki", commandId: "cmd-1" },
                          result: { operationId: "gen-1" },
                          error: null,
                          createdBy: "user-1",
                          createdAt: "2026-12-14T00:00:00.000Z",
                          updatedAt: "2026-12-14T00:00:00.000Z",
                          completedAt: null,
                        },
                      },
                      knowledgeState,
                    },
                  ],
                };
              },
            };
          },
        },
      } as unknown as ReturnType<typeof createDatabase>;

      const readiness = createSetupReadiness({
        database,
        environments: {} as never,
        signingKey: "k".repeat(32),
        protection: async () => {},
        hook: async () => {},
        wiki: async () => "gen-1",
        preview: async () => "attempt-1",
        access: { requireProject: async () => ({}) as never },
      });

      const observed = await readiness.status("proj-1", "user-1");
      expect(observed).toEqual([
        expect.objectContaining({
          task: "wiki",
          state: expectedState,
          operationID: "gen-1",
        }),
      ]);
    },
  );
});
