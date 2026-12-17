import { describe, expect, test } from "bun:test";
import { proposeRepositorySetup } from "./bootstrap-proposal";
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
        { path: templatePath, content: JSON.stringify(nativeTemplate(`$\u007BSECRET}`)) },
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

  test.each([
    [
      "node-pnpm monorepo with compose postgres+valkey",
      [
        "package.json",
        "pnpm-lock.yaml",
        "docker-compose.yml",
        ".env.example",
        ".kabiro/system.json",
      ],
      {
        "docker-compose.yml":
          "services:\n  forms-postgres:\n    image: postgres:17-alpine\n  valkey:\n    image: valkey/valkey:8-alpine\n",
        ".env.example": "DATABASE_URL=postgres://...\nOPENAI_API_KEY=\n",
        ".kabiro/system.json": JSON.stringify({
          version: 1,
          primaryApp: "web",
          apps: [
            {
              id: "web",
              label: "Web",
              command: ["pnpm", "dev"],
              port: 4321,
              healthPath: "/health",
            },
          ],
        }),
      },
      "node-pnpm",
      ["postgres", "valkey"],
      ["DATABASE_URL", "OPENAI_API_KEY"],
      "keep",
    ],
    [
      "dotnet project with custom Dockerfile",
      ["App.csproj", ".kabiro/images/work/Dockerfile"],
      {},
      "dotnet",
      [],
      [],
      "create",
    ],
    ["python project", ["pyproject.toml"], {}, "python", [], [], "create"],
    ["go project", ["go.mod"], {}, "go", [], [], "create"],
    ["unknown/readme-only repo", ["README.md"], {}, "node-npm", [], [], "create"],
  ] as const)(
    "proposeRepositorySetup generates validated config for %s",
    (_label, filePaths, existingFiles, expectedStack, expectedServices, expectedEnv, systemAction) => {
      const proposal = proposeRepositorySetup({ filePaths, existingFiles });
      expect(proposal.stack).toBe(expectedStack);
      expect(proposal.services.map((s) => s.name)).toEqual([...expectedServices]);
      expect(proposal.envHints).toEqual([...expectedEnv]);
      expect(proposal.files.find((f) => f.path === ".kabiro/system.json")?.action).toBe(
        systemAction,
      );
      expect(
        validateAdoptionFiles(
          [...proposal.files, ...(proposal.optionalWorkImageFiles ?? [])].map(
            ({ path, content }) => ({ path, content }),
          ),
        ).valid,
      ).toBe(true);
    },
  );

  test("proposeRepositorySetup honors repo Node/pnpm versions, Compose Postgres credentials, and zero-config monorepo apps", () => {
    const proposal = proposeRepositorySetup({
      filePaths: [
        "package.json",
        "pnpm-lock.yaml",
        "pnpm-workspace.yaml",
        "mise.toml",
        "docker-compose.yml",
        "apps/forms-api/package.json",
        "apps/assistant-api/package.json",
        "apps/forms-admin/package.json",
      ],
      existingFiles: {
        "package.json": JSON.stringify({
          name: "adac-astro",
          packageManager: "pnpm@11.8.0",
          engines: { node: ">=24.0.0" },
          dependencies: { astro: "^7.0.6" },
        }),
        "mise.toml": '[tools]\nnode = "24.17.0"\npnpm = "11.8.0"\n',
        "docker-compose.yml": [
          "services:",
          "  forms-postgres:",
          "    image: postgres:17-alpine",
          "    environment:",
          "      POSTGRES_USER: forms",
          "      POSTGRES_PASSWORD: forms-dev",
          "      POSTGRES_DB: forms",
          "  valkey:",
          "    image: valkey/valkey:8-alpine",
        ].join("\n"),
        "apps/forms-api/package.json": JSON.stringify({
          name: "@adac-de/forms-api",
          scripts: { dev: "node src/index.ts" },
        }),
        "apps/assistant-api/package.json": JSON.stringify({
          name: "@adac-de/assistant-api",
          scripts: { dev: "PORT=7071 node src/index.ts" },
        }),
        "apps/forms-admin/package.json": JSON.stringify({
          name: "@adac-de/forms-admin",
          scripts: { dev: "vite dev --port 3002" },
        }),
      },
    });
    expect(proposal.stackLabel).toBe("Node 24 (pnpm@11.8.0)");
    expect(proposal.workImage).toContain("node:24-trixie-slim@sha256:");
    expect(proposal.apps.map((a) => `${a.id}:${a.port}`)).toEqual([
      "web:4321",
      "forms-api:3001",
      "assistant-api:7071",
      "forms-admin:3002",
    ]);
    const tpl = proposal.files.find((f) => f.path === ".kabiro/actor-template.json")?.content ?? "";
    expect(tpl).toContain("[ -d node_modules ] ||");
    expect(tpl).toContain("--store-dir /tmp/pnpm-store");
    expect(tpl).toContain('"POSTGRES_USER"');
    expect(tpl).toContain('"forms"');
    expect(tpl).toContain('"forms-dev"');
    const prebaked = proposeRepositorySetup({
      filePaths: ["package.json", "pnpm-lock.yaml"],
      existingFiles: {
        "package.json": JSON.stringify({ name: "app", packageManager: "pnpm@11.8.0" }),
      },
      imageOverrides: { work: `registry.example.test/work@sha256:${"a".repeat(64)}` },
    });
    expect(
      prebaked.files.find((f) => f.path === ".kabiro/actor-template.json")?.content,
    ).not.toContain("pnpm install");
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

  test.each([
    {
      name: "v-prefixed Node 22 .nvmrc selects node22Work and pnpm verification uses checkout root",
      filePaths: ["package.json", "pnpm-lock.yaml", ".nvmrc"],
      existingFiles: {
        "package.json": JSON.stringify({ name: "app", packageManager: "pnpm@11.8.0" }),
        ".nvmrc": "v22.14.0\n",
      },
      imageOverrides: undefined,
      expectLabel: "Node 22 (pnpm@11.8.0)",
      expectSubCommand: null,
      expectServiceImage: null,
    },
    {
      name: "v-prefixed Node 24 .node-version selects node24Work",
      filePaths: ["package.json", "pnpm-lock.yaml", ".node-version"],
      existingFiles: {
        "package.json": JSON.stringify({ name: "app" }),
        ".node-version": "v24.17.0\n",
      },
      imageOverrides: undefined,
      expectLabel: "Node 24 (pnpm@10)",
      expectSubCommand: null,
      expectServiceImage: null,
    },
    {
      name: "Bun monorepo uses --cwd for lazy secondary sub-apps and preserves service imageOverrides",
      filePaths: ["package.json", "bun.lock", "apps/api/package.json", "docker-compose.yml"],
      existingFiles: {
        "package.json": JSON.stringify({ name: "mono", scripts: { dev: "bun run index.ts" } }),
        "apps/api/package.json": JSON.stringify({
          name: "@mono/api",
          scripts: { dev: "bun run server.ts" },
        }),
        "docker-compose.yml": "services:\n  db:\n    image: postgres:17\n",
      },
      imageOverrides: { postgres: `registry.example.test/pg@sha256:${digestB}` },
      expectLabel: "Bun",
      expectSubCommand: ["bun", "run", "--cwd", "apps/api", "dev"],
      expectServiceImage: `registry.example.test/pg@sha256:${digestB}`,
    },
  ])(
    "proposeRepositorySetup handles $name",
    ({
      filePaths,
      existingFiles,
      imageOverrides,
      expectLabel,
      expectSubCommand,
      expectServiceImage,
    }) => {
      const proposal = proposeRepositorySetup({ filePaths, existingFiles, imageOverrides });
      expect(proposal.stackLabel).toBe(expectLabel);
      const workflow = proposal.files.find((f) => f.path === workflowPath)?.content ?? "";
      expect(workflow).toContain("working-directory: $" + "{{ env.KABIRO_CHECKOUT_ROOT }}");
      if (expectSubCommand) {
        const sys = JSON.parse(
          proposal.files.find((f) => f.path === ".kabiro/system.json")?.content ?? "{}",
        ) as { apps: Array<{ id: string; command: string[]; autoStart?: boolean }> };
        const api = sys.apps.find((a) => a.id === "api");
        expect(api?.command).toEqual([...expectSubCommand]);
        expect(api?.autoStart).toBe(false);
      }
      if (expectServiceImage) {
        expect(proposal.services.find((s) => s.name === "postgres")?.image).toBe(
          expectServiceImage,
        );
      }
    },
  );

  test("proposeRepositorySetup parses .env.example defaults, derives local DB URLs, and flags secret-like keys", () => {
    const proposal = proposeRepositorySetup({
      filePaths: ["package.json", "docker-compose.yml", ".env.example"],
      existingFiles: {
        "package.json": JSON.stringify({ name: "app", scripts: { dev: "node index.js" } }),
        "docker-compose.yml":
          "services:\n  db:\n    image: postgres:17\n    environment:\n      POSTGRES_DB: forms\n      POSTGRES_USER: dev\n      POSTGRES_PASSWORD: pw\n  cache:\n    image: valkey:8\n",
        ".env.example":
          'DATABASE_URL=\nREDIS_URL=\nPUBLIC_SITE="https://example.test"\nOPENAI_API_KEY=\nPATH=/bad\n',
      },
    });
    expect(proposal.envVars).toEqual([
      {
        name: "DATABASE_URL",
        defaultValue: "postgres://dev:pw@127.0.0.1:5432/forms",
        secretLike: false,
      },
      { name: "REDIS_URL", defaultValue: "redis://127.0.0.1:6379", secretLike: false },
      { name: "PUBLIC_SITE", defaultValue: "https://example.test", secretLike: false },
      { name: "OPENAI_API_KEY", defaultValue: "", secretLike: true },
    ]);
  });
});
