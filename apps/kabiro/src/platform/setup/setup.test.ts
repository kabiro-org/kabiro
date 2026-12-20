import { describe, expect, test } from "bun:test";
import type { createDatabase } from "#db/client";
import { parseSubstrateProjectTemplate } from "#runtime-kubernetes/substrate-project-template";
import { proposeRepositorySetup } from "./bootstrap-proposal";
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

const nativeTemplate = (workEnvValue?: string) => ({
  containers: [
    {
      name: "work",
      image: `registry.example.test/work@sha256:${digestA}`,
      env: [
        workEnvValue !== undefined
          ? { name: "APP_VALUE", value: workEnvValue }
          : { name: "DATABASE_URL", value: "postgres://postgres/project" },
      ],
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
});

const validFiles = () => [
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

  test("scanRepositoryAdoption detects runtimes, delivery artifacts, and Orchestrator handover", () => {
    const report = scanRepositoryAdoption([
      "./package.json",
      "bun.lock",
      ".github/workflows/ci.yml",
      "infra/main.tf",
      ".env.example",
    ]);
    expect(report.ready).toBe(false);
    expect(report.factoryFiles.missing).toEqual(requiredConfiguration);
    expect(report.runtimes).toEqual(["bun", "node"]);
    expect(report.deliveryArtifacts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "ci", tool: "GitHub Actions" }),
        expect.objectContaining({ kind: "iac", tool: "Terraform / OpenTofu" }),
      ]),
    );
    expect(report.envTemplates).toEqual([".env.example"]);
    expect(report.recommendations.some((r) => r.includes("Orchestrator"))).toBe(true);
    const ready = scanRepositoryAdoption(requiredConfiguration);
    expect(ready.ready).toBe(true);
    expect(ready.factoryFiles.missing).toEqual([]);
  });

  test.each([
    [
      "node-pnpm project keeping existing system.json",
      ["package.json", "pnpm-lock.yaml", ".env.example", ".kabiro/system.json"],
      {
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
      ["DATABASE_URL", "OPENAI_API_KEY"],
      "keep",
    ],
    ["bun project", ["package.json", "bun.lock"], {}, "node-bun", [], "create"],
    ["dotnet project", ["App.csproj"], {}, "dotnet", [], "create"],
    ["python project", ["pyproject.toml"], {}, "python", [], "create"],
    ["go project", ["go.mod"], {}, "go", [], "create"],
    ["unknown/readme-only repo", ["README.md"], {}, "node-npm", [], "create"],
  ] as const)(
    "proposeRepositorySetup generates validated config with zero cold-boot installs for %s",
    (_label, filePaths, existingFiles, expectedStack, expectedEnv, systemAction) => {
      const proposal = proposeRepositorySetup({ filePaths, existingFiles });
      expect(proposal.stack).toBe(expectedStack);
      expect(proposal.envHints).toEqual([...expectedEnv]);
      expect(proposal.files.find((f) => f.path === ".kabiro/system.json")?.action).toBe(
        systemAction,
      );
      expect(
        validateAdoptionFiles(proposal.files.map(({ path, content }) => ({ path, content }))).valid,
      ).toBe(true);
      const template = proposal.files.find((f) => f.path === templatePath)?.content ?? "";
      expect(template).not.toMatch(
        /npm ci|npm install|pnpm install|bun install|pip install|go mod download|dotnet restore/,
      );
      expect(JSON.parse(template)).toMatchObject({
        containers: [
          {
            name: "work",
            image: proposal.workImage,
            volumeMounts: [{ name: "source", mountPath: "/workspace" }],
          },
        ],
        volumes: [{ name: "source", durableDir: {} }],
      });
    },
  );

  test.each([
    [
      "v-prefixed Node 22 .nvmrc",
      ["package.json", "pnpm-lock.yaml", ".nvmrc"],
      { "package.json": '{"name":"app"}', ".nvmrc": "v22.14.0\n" },
      "Node 22 (pnpm)",
      "node:22-trixie-slim@sha256:",
    ],
    [
      "v-prefixed Node 24 .node-version",
      ["package.json", "pnpm-lock.yaml", ".node-version"],
      { "package.json": '{"name":"app"}', ".node-version": "v24.17.0\n" },
      "Node 24 (pnpm)",
      "node:24-trixie-slim@sha256:",
    ],
    [
      "Node 24 via mise.toml",
      ["package.json", "mise.toml"],
      { "package.json": '{"name":"app"}', "mise.toml": '[tools]\nnode = "24.17.0"\n' },
      "Node 24 (npm)",
      "node:24-trixie-slim@sha256:",
    ],
  ] as const)(
    "proposeRepositorySetup selects pinned work image for %s",
    (_name, filePaths, existingFiles, expectLabel, expectImagePart) => {
      const proposal = proposeRepositorySetup({ filePaths, existingFiles });
      expect(proposal.stackLabel).toBe(expectLabel);
      expect(proposal.workImage).toContain(expectImagePart);
      expect(proposal.files.find((f) => f.path === workflowPath)?.content ?? "").toContain(
        `working-directory: \${{ env.KABIRO_CHECKOUT_ROOT }}`,
      );
    },
  );

  test("proposeRepositorySetup parses .env.example defaults, strips quotes, skips reserved names, and flags secret-like keys", () => {
    const proposal = proposeRepositorySetup({
      filePaths: ["package.json", ".env.example"],
      existingFiles: {
        "package.json": JSON.stringify({ name: "app", scripts: { start: "node index.js" } }),
        ".env.example":
          'DATABASE_URL=\nPUBLIC_SITE="https://example.test"\nOPENAI_API_KEY=\nPATH=/bad\n',
      },
    });
    expect(proposal.envVars).toEqual([
      { name: "DATABASE_URL", defaultValue: "", secretLike: false },
      { name: "PUBLIC_SITE", defaultValue: "https://example.test", secretLike: false },
      { name: "OPENAI_API_KEY", defaultValue: "", secretLike: true },
    ]);
    const sys = JSON.parse(
      proposal.files.find((f) => f.path === ".kabiro/system.json")?.content ?? "{}",
    ) as { apps: Array<{ command: string[] }> };
    expect(sys.apps[0]?.command).toEqual(["npm", "run", "start"]);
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
    ["succeeded", "ready"],
    ["failed", "failed"],
  ] as const)(
    "setup readiness status observes wiki completion from generation %s",
    async (genState, expectedState) => {
      const database = {
        client: {},
        db: {
          select: () => ({
            from: () => ({
              where: async () => [
                {
                  setupReadiness: { wiki: { state: "running", operationId: "gen-1" } },
                  knowledgeState: { generation: { id: "gen-1", state: genState } },
                },
              ],
            }),
          }),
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
        requireProject: async () => {},
      });
      expect(await readiness.status("proj-1", "user-1")).toEqual([
        expect.objectContaining({ task: "wiki", state: expectedState, operationID: "gen-1" }),
      ]);
    },
  );
});
