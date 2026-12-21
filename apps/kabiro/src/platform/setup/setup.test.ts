import { describe, expect, test } from "bun:test";
import type { createDatabase } from "#db/client";
import { parseSubstrateProjectTemplate } from "../../coding/runtime/substrate-project-template";
import {
  configurationPath,
  proposeRepositorySetup,
  requiredConfiguration,
  SetupConfigurationError,
  scanRepositoryAdoption,
  validateAdoptionFiles,
  validateConfiguration,
  validateRepositoryActorTemplate,
} from "./configuration";
import { createSetupReadiness } from "./readiness";
import { nativeStarterImages, starterFiles } from "./starter";

const tplPath = ".kabiro/actor-template.json";
const wfPath = ".forgejo/workflows/kabiro-verification.yml";
const [dA, dB] = ["a".repeat(64), "b".repeat(64)];

const tpl = (envVal?: string) =>
  JSON.stringify({
    containers: [
      {
        name: "work",
        image: `registry.example.test/work@sha256:${dA}`,
        env: [
          envVal !== undefined
            ? { name: "APP_VALUE", value: envVal }
            : { name: "DATABASE_URL", value: "postgres://postgres/project" },
        ],
        volumeMounts: [{ name: "source", mountPath: "/workspaces/project" }],
      },
      {
        name: "postgres",
        image: `registry.example.test/postgres@sha256:${dB}`,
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

const sysJson = JSON.stringify({
  version: 1,
  primaryApp: "web",
  apps: [
    { id: "web", label: "Web", command: ["bun", "run", "dev"], port: 3000, healthPath: "/health" },
  ],
});
const wfYaml =
  "on: pull_request\njobs:\n  verify:\n    runs-on: kabiro-verification\n    steps:\n      - run: bun test\n";
const validFiles = () => [
  { path: tplPath, content: tpl() },
  { path: ".kabiro/system.json", content: sysJson },
  { path: wfPath, content: wfYaml },
];

describe("deterministic setup configuration & proposal", () => {
  test.each([
    [tplPath, true],
    [".kabiro/system.json", true],
    [wfPath, true],
    ["src/index.ts", false],
    ["../escape.json", false],
  ])("configurationPath(%s) === %s", (p, exp) => expect(configurationPath(p)).toBe(exp));

  test("validates factory files, actor template bounds, adoption batch, and repo scan", async () => {
    expect(() => validateConfiguration(validFiles())).not.toThrow();
    expect(() =>
      validateConfiguration([{ path: tplPath, content: tpl(`$\u007BSECRET}`) }]),
    ).toThrow("interpolation is not supported");
    expect(() => validateConfiguration([{ path: ".kabiro/system.json", content: "{}" }])).toThrow();
    expect(() =>
      validateConfiguration([{ path: wfPath, content: wfYaml.replace("pull_request", "push") }]),
    ).toThrow(SetupConfigurationError);
    expect(() =>
      validateConfiguration([
        {
          path: wfPath,
          content: `${wfYaml}  b:\n    runs-on: kabiro-verification\n    steps:\n      - run: echo b\n`,
        },
      ]),
    ).toThrow("one assigned runner job");

    for (const bad of ["", "../outside.json", "path/with$var.json"])
      await expect(validateRepositoryActorTemplate(bad, async () => tpl())).rejects.toThrow(
        "fixed repository-relative",
      );
    await expect(
      validateRepositoryActorTemplate(tplPath, async () => "x".repeat(64_001)),
    ).rejects.toThrow("size bound");
    await expect(
      validateRepositoryActorTemplate(tplPath, async () => tpl()),
    ).resolves.toBeUndefined();

    const files = validFiles();
    expect(validateAdoptionFiles(files)).toEqual({ valid: true, errors: [] });
    const first = files[0];
    if (!first) throw new Error("Expected first fixture file");
    const badBatch = validateAdoptionFiles([
      first,
      first,
      { path: ".kabiro/system.json", content: "bad" },
    ]);
    expect([badBatch.valid, badBatch.errors.map((e) => e.path)]).toEqual([
      false,
      [tplPath, ".kabiro/system.json"],
    ]);

    const scan = scanRepositoryAdoption([
      "./package.json",
      "bun.lock",
      ".github/workflows/ci.yml",
      "infra/main.tf",
      ".env.example",
    ]);
    expect([scan.ready, scan.factoryFiles.missing, scan.runtimes, scan.envTemplates]).toEqual([
      false,
      requiredConfiguration,
      ["bun", "node"],
      [".env.example"],
    ]);
    expect(scan.recommendations.some((r) => r.includes("Orchestrator"))).toBe(true);
    expect(scanRepositoryAdoption(requiredConfiguration).ready).toBe(true);
  });

  test.each([
    [
      "node-pnpm + existing system.json",
      ["package.json", "pnpm-lock.yaml", ".env.example", ".kabiro/system.json"],
      { ".env.example": "DATABASE_URL=x\nOPENAI_API_KEY=\n", ".kabiro/system.json": sysJson },
      "node-pnpm",
      ["DATABASE_URL", "OPENAI_API_KEY"],
      "keep",
      undefined,
    ],
    ["bun", ["package.json", "bun.lock"], {}, "node-bun", [], "create", undefined],
    ["dotnet", ["App.csproj"], {}, "dotnet", [], "create", undefined],
    ["python", ["pyproject.toml"], {}, "python", [], "create", undefined],
    ["go", ["go.mod"], {}, "go", [], "create", undefined],
    [
      "Node 22 .nvmrc",
      ["package.json", "pnpm-lock.yaml", ".nvmrc"],
      { ".nvmrc": "v22.14.0\n" },
      "node-pnpm",
      [],
      "create",
      "node:22-trixie-slim@sha256:",
    ],
    [
      "Node 24 .node-version",
      ["package.json", "pnpm-lock.yaml", ".node-version"],
      { ".node-version": "v24.17.0\n" },
      "node-pnpm",
      [],
      "create",
      "node:24-trixie-slim@sha256:",
    ],
    [
      "Node 24 mise.toml",
      ["package.json", "mise.toml"],
      { "mise.toml": '[tools]\nnode = "24.17.0"\n' },
      "node-npm",
      [],
      "create",
      "node:24-trixie-slim@sha256:",
    ],
  ] as const)(
    "proposeRepositorySetup: %s",
    (_l, filePaths, existingFiles, stack, envHints, sysAct, imgPart) => {
      const p = proposeRepositorySetup({ filePaths, existingFiles });
      expect([
        p.stack,
        p.envHints,
        p.files.find((f) => f.path === ".kabiro/system.json")?.action,
      ]).toEqual([stack, [...envHints], sysAct]);
      expect(
        validateAdoptionFiles(p.files.map(({ path, content }) => ({ path, content }))).valid,
      ).toBe(true);
      const tContent = p.files.find((f) => f.path === tplPath)?.content ?? "";
      expect(tContent).not.toMatch(
        /npm ci|npm install|pnpm install|bun install|pip install|go mod download|dotnet restore/,
      );
      if (imgPart) expect(p.workImage).toContain(imgPart);
    },
  );

  test("proposeRepositorySetup parses .env.example defaults and starter/readiness checks", async () => {
    const p = proposeRepositorySetup({
      filePaths: ["package.json", ".env.example"],
      existingFiles: {
        "package.json": JSON.stringify({ name: "app", scripts: { start: "node index.js" } }),
        ".env.example":
          'DATABASE_URL=\nPUBLIC_SITE="https://example.test"\nOPENAI_API_KEY=\nPATH=/bad\n',
      },
    });
    expect(p.envVars).toEqual([
      { name: "DATABASE_URL", defaultValue: "", secretLike: false },
      { name: "PUBLIC_SITE", defaultValue: "https://example.test", secretLike: false },
      { name: "OPENAI_API_KEY", defaultValue: "", secretLike: true },
    ]);
    expect(
      JSON.parse(p.files.find((f) => f.path === ".kabiro/system.json")?.content ?? "{}").apps[0]
        ?.command,
    ).toEqual(["npm", "run", "start"]);

    const images = {
      platform: "linux/arm64" as const,
      development: `r/dev@sha256:${dA}`,
      postgres: `r/pg@sha256:${dB}`,
    };
    expect(nativeStarterImages("linux/arm64", images)).toEqual(images);
    expect(() => nativeStarterImages("linux/amd64", images)).toThrow("do not match");
    expect(() => nativeStarterImages("linux/arm64", undefined)).toThrow("KABIRO_STARTER_IMAGES");
    const sFiles = await starterFiles({ platform: "linux/arm64", images });
    const tplFile = sFiles.find((f) => f.path === tplPath);
    if (!tplFile) throw new Error("Expected starter actor template");
    expect(() => parseSubstrateProjectTemplate(tplFile.content)).not.toThrow();

    for (const [genState, expected] of [
      ["succeeded", "ready"],
      ["failed", "failed"],
    ] as const) {
      const db = {
        client: {},
        db: {
          select: () => ({
            from: () => ({
              leftJoin: () => ({
                where: async () => [
                  {
                    configurationReady: true,
                    protectionReady: false,
                    devSecretsReady: false,
                    previewSecretsReady: false,
                    wikiHookState: null,
                    wikiGenerationId: "gen-1",
                    wikiGenerationState: genState,
                    stagingWorkspaceId: null,
                    previewState: null,
                  },
                ],
              }),
            }),
          }),
        },
      } as unknown as ReturnType<typeof createDatabase>;
      const r = createSetupReadiness({
        database: db,
        environments: {} as never,
        signingKey: "k".repeat(32),
        protection: async () => {},
        hook: async () => {},
        wiki: async () => "gen-1",
        preview: async () => "a1",
        requireProject: async () => {},
      });
      expect((await r.status("p1", "u1")).find((t) => t.task === "wiki")).toEqual(
        expect.objectContaining({ task: "wiki", state: expected, operationID: "gen-1" }),
      );
    }
  });
});
