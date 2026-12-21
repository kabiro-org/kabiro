import { describe, expect, test } from "bun:test";
import type { createDatabase } from "#db/client";
import { parseSubstrateProjectTemplate } from "../../coding/runtime/substrate-project-template";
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

describe("deterministic setup configuration, starter, and readiness", () => {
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

  test("validates starter images and observes readiness state", async () => {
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
