import { describe, expect, test } from "bun:test";
import { parseSystemContract, SYSTEM_CONTRACT_PATH } from "#domain/system-contract";
import {
  requiredConfiguration,
  SetupConfigurationError,
  scanRepositoryAdoption,
  validateAdoptionFiles,
  validateConfiguration,
} from "./configuration";
import { nativeStarterImages, starterFiles } from "./starter";

const wfPath = ".forgejo/workflows/kabiro-verification.yml";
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
