import { describe, expect, test } from "bun:test";
import { parseSystemContract, SYSTEM_CONTRACT_PATH } from "#domain/system-contract";
import {
  requiredConfiguration,
  SetupConfigurationError,
  scanRepositoryAdoption,
  validateAdoptionFiles,
  validateConfiguration,
} from "./configuration";
import { createProjectSetupController } from "./controller";
import { nativeStarterImages, starterFiles } from "./starter";

const wfPath = ".forgejo/workflows/kabiro-verification.yml";

test.each([
  { repos: [{ alias: "shared-lib", projectSlug: "shared-library" }], valid: true },
  { repos: [{ alias: "lib", projectSlug: "shared", branch: " main " }], valid: true },
  { repos: [{ alias: "../project", projectSlug: "shared" }], valid: false },
  { repos: [{ alias: "Lib", projectSlug: "shared" }], valid: false },
  { repos: [{ alias: "lib", projectSlug: "shared", readOnly: false }], valid: false },
  {
    repos: [
      { alias: "lib", projectSlug: "shared" },
      { alias: "lib", projectSlug: "other" },
    ],
    valid: false,
  },
  {
    repos: [
      { alias: "lib", projectSlug: "shared" },
      { alias: "other", projectSlug: "shared" },
    ],
    valid: false,
  },
  {
    repos: Array.from({ length: 8 }, (_, i) => ({ alias: `lib-${i}`, projectSlug: `shared-${i}` })),
    valid: true,
  },
  {
    repos: Array.from({ length: 9 }, (_, i) => ({ alias: `lib-${i}`, projectSlug: `shared-${i}` })),
    valid: false,
  },
])("companion repository declarations: %j", ({ repos, valid }) => {
  const parse = () => parseSystemContract(JSON.stringify({ version: 1, companionRepos: repos }));
  if (!valid) expect(parse).toThrow();
  else expect(parse().companionRepos?.every((repo) => repo.readOnly)).toBe(true);
});
const [dA, dB] = ["a".repeat(64), "b".repeat(64)];

const sysJson = (envVal?: string) =>
  JSON.stringify({
    version: 1,
    runtime: {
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
    },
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
  });
const wfYaml =
  "on: pull_request\njobs:\n  verify:\n    runs-on: kabiro-verification\n    steps:\n      - run: bun test\n";
const validFiles = () => [
  { path: SYSTEM_CONTRACT_PATH, content: sysJson() },
  { path: wfPath, content: wfYaml },
];

describe("deterministic setup configuration and starter templates", () => {
  test.each(["product-contributor", "developer"] as const)(
    "repository scan requires Developer access: %s",
    async (role) => {
      let sourceReads = 0;
      const authority = {
        projectId: "project",
        role,
        disabledAt: null,
        administratorSince: null,
        manageProject: true,
      };
      const query = {
        from: () => query,
        leftJoin: () => query,
        where: () => query,
        // biome-ignore lint/suspicious/noThenProperty: Drizzle authorization query fixture.
        then: (resolve: (rows: unknown[]) => unknown) => Promise.resolve([authority]).then(resolve),
        limit: async () => [{ url: "https://forge.test/owner/repo" }],
      };
      const controller = createProjectSetupController({
        database: { db: { select: () => query } } as never,
        forge: {
          getDefaultBranch: async () => {
            sourceReads++;
            return { headSha: "a".repeat(40) };
          },
          listFiles: async () => [{ path: "main.go" }],
        } as never,
        forgeOwner: "owner",
        forgeOrigin: "https://forge.test",
        importOrigins: [],
      });
      if (role === "product-contributor") {
        await expect(controller.listRepoPaths("user", "project")).rejects.toThrow(
          "Developer access required",
        );
        expect(sourceReads).toBe(0);
      } else {
        expect(await controller.listRepoPaths("user", "project")).toEqual(["main.go"]);
        expect(sourceReads).toBe(1);
      }
    },
  );
  test.each([
    ["src/main.tsx", "typescript", "bundled"],
    ["pyproject.toml", "python", "bundled"],
    ["go.mod", "go", "work-image"],
    ["Cargo.toml", "rust", "work-image"],
    ["main.java", "java", "work-image"],
    ["app.csproj", "csharp", "work-image"],
    ["src/main.cpp", "cpp", "work-image"],
    ["build.gradle.kts", "kotlin", "work-image"],
    ["main.tf", "terraform", "work-image"],
    ["config.yaml", "yaml", "bundled"],
    ["app.jsonc", "json", "bundled"],
    ["index.html", "html", "bundled"],
    ["style.scss", "css", "bundled"],
    ["build.sh", "shell", "bundled"],
    ["App.vue", "vue", "bundled"],
    ["App.svelte", "svelte", "bundled"],
    ["astro.config.mjs", "astro", "bundled"],
    ["composer.json", "php", "work-image"],
    ["Gemfile", "ruby", "work-image"],
    ["schema.sql", "sql", "work-image"],
  ] as const)("detects %s and recommends %s", (path, language, source) => {
    const report = scanRepositoryAdoption([path, path]);
    expect(report.detectedLanguages).toContain(language);
    expect(report.recommendedLanguageServers).toContainEqual(
      expect.objectContaining({ language, source }),
    );
    expect(report.recommendations.join(" ")).toContain(
      source === "bundled" ? "bundled" : "Pre-bake",
    );
  });
  test.each([
    [{ custom: { command: ["custom-ls", "--stdio"], extensions: [".custom"] } }, true],
    [{ python: { disabled: true } }, true],
    [{ Custom: { command: ["server"] } }, false],
    [{ custom: { command: [] } }, false],
    [{ custom: { command: ["server"], extensions: ["bad"] } }, false],
    [{ custom: { disabled: true, command: ["server"] } }, false],
  ])("validates language server overrides %j", (languageServers, valid) => {
    const result = validateAdoptionFiles([
      { path: SYSTEM_CONTRACT_PATH, content: JSON.stringify({ version: 1, languageServers }) },
    ]);
    expect(result.valid).toBe(valid);
  });
  test("validates factory files, system runtime bounds, adoption batch, and repo scan", async () => {
    expect(() => validateConfiguration(validFiles())).not.toThrow();
    expect(() =>
      validateConfiguration([{ path: SYSTEM_CONTRACT_PATH, content: sysJson(`$\u007BSECRET}`) }]),
    ).toThrow("interpolation is not supported");
    expect(() => validateConfiguration([{ path: SYSTEM_CONTRACT_PATH, content: "{}" }])).toThrow();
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

    const files = validFiles();
    expect(validateAdoptionFiles(files)).toEqual({ valid: true, errors: [] });
    const first = files[0];
    if (!first) throw new Error("Expected first fixture file");
    const badBatch = validateAdoptionFiles([
      first,
      first,
      { path: wfPath, content: "on: push\njobs: {}\n" },
    ]);
    expect([badBatch.valid, badBatch.errors.map((e) => e.path)]).toEqual([
      false,
      [SYSTEM_CONTRACT_PATH, wfPath],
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

  test("validates starter images and parses generated system contract with runtime", async () => {
    const images = {
      platform: "linux/arm64" as const,
      development: `r/dev@sha256:${dA}`,
      postgres: `r/pg@sha256:${dB}`,
    };
    expect(nativeStarterImages("linux/arm64", images)).toEqual(images);
    expect(() => nativeStarterImages("linux/amd64", images)).toThrow("do not match");
    expect(() => nativeStarterImages("linux/arm64", undefined)).toThrow("KABIRO_STARTER_IMAGES");
    const sFiles = await starterFiles({ platform: "linux/arm64", images });
    const sysFile = sFiles.find((f) => f.path === SYSTEM_CONTRACT_PATH);
    if (!sysFile) throw new Error("Expected starter .kabiro/system.json");
    const parsed = parseSystemContract(sysFile.content);
    expect(parsed.runtime?.containers.map((c) => c.name)).toEqual(["work", "postgres"]);
    const work = parsed.runtime?.containers.find((c) => c.name === "work");
    expect(work?.command?.join(" ")).toContain("/opt/kabiro-starter-deps/node_modules");
    for (const forbidden of ["npm ci", "db:wait", "db:migrate"])
      expect(work?.command?.join(" ")).not.toContain(forbidden);
    const appCommand = parsed.apps[0]?.command.join(" ");
    expect(appCommand).toContain("npm run db:wait && npm run db:migrate && exec npm run dev");
    expect(sFiles.find((f) => f.path === "vite.config.ts")?.content).toContain('cacheDir: "/tmp/');
  });
});
