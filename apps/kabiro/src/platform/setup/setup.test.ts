import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type postgres from "postgres";
import { parse } from "yaml";
import { type createDatabase, drizzleTransaction } from "#db/client";
import type { ProjectSetupDraftRecord, ProjectSetupReadinessEntry } from "#db/schema";
import {
  projectSetupCreate,
  projectSetupRetry,
  projectSetupView,
  type SetupInspectionOutput,
} from "#domain/project";
import { createForgejoClient, ForgeAmbiguousWriteError } from "#forge/forge";
import { parseSubstrateProjectTemplate } from "#runtime-kubernetes/substrate-project-template";
import imagePins from "../../../../../deploy/helm/kabiro/image-pins.json";
import upstream from "../../../../../upstream.json";
import {
  type KnowledgeGenerationRecord,
  settleWikiSetupReadiness,
} from "../../planning/knowledge/repository-source";
import {
  configurationPath,
  requiredConfiguration,
  SetupConfigurationError,
  scanRepositoryAdoption,
  setupConfigurationFeedback,
  validateAdoptionFiles,
  validateConfiguration,
  validateRepositoryActorTemplate,
  validateSetupProposal,
} from "./configuration";
import { createProjectSetupController } from "./controller";
import { createSetupReadiness } from "./readiness";
import { starterFiles } from "./starter";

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

function configurationFiles() {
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
            port: 4321,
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

function proposal(): SetupInspectionOutput {
  return {
    purpose: "Web application with PostgreSQL",
    services: [
      { name: "web", description: "Application", port: 4321 },
      { name: "postgres", description: "Database", port: 5432 },
    ],
    uncertainty: [],
    questions: [],
    files: configurationFiles(),
  };
}

const validateTemplate = (value: unknown) =>
  validateConfiguration([{ path: templatePath, content: JSON.stringify(value) }], []);

describe("setup configuration validation", () => {
  test("validates native templates, optional image Dockerfiles, work prep argv, and rejects legacy/unsafe fields", () => {
    const files = configurationFiles();
    expect(requiredConfiguration).toEqual([templatePath, ".kabiro/system.json", workflowPath]);
    expect(() =>
      validateConfiguration(
        files,
        files.map((f) => f.path),
      ),
    ).not.toThrow();
    expect(() => validateSetupProposal(proposal(), [])).not.toThrow();

    const withDockerfiles = proposal();
    for (const name of ["work", "postgres-18", "tools"])
      withDockerfiles.files.push({
        path: `.kabiro/images/${name}/Dockerfile`,
        content: "FROM node:24\nRUN echo project-image\n",
      });
    const before = structuredClone(withDockerfiles);
    expect(() => validateSetupProposal(withDockerfiles, [])).not.toThrow();
    expect(withDockerfiles).toEqual(before);

    const prep = nativeTemplate();
    Object.assign(prep.containers[0] ?? {}, {
      command: ["/bin/sh", "-ec"],
      args: ["npm ci && npm run db:migrate"],
    });
    const prepFiles = [{ path: templatePath, content: JSON.stringify(prep) }];
    const prepBefore = structuredClone(prepFiles);
    expect(() => validateConfiguration(prepFiles, [])).not.toThrow();
    expect(prepFiles).toEqual(prepBefore);

    for (const legacy of [
      { image: "node:24" },
      { build: { dockerfile: "Dockerfile" } },
      { dockerComposeFile: "compose.yaml", service: "app" },
      { services: { app: { image: "node:24" } } },
    ])
      expect(() => validateTemplate(legacy)).toThrow("Project ActorTemplate");

    for (const field of [
      "metadata",
      "workerSelector",
      "placement",
      "resources",
      "snapshotConfig",
      "build",
      "include",
    ])
      expect(() => validateTemplate({ ...nativeTemplate(), [field]: {} })).toThrow(
        "Project ActorTemplate",
      );

    for (const field of [
      "privileged",
      "securityContext",
      "devices",
      "ports",
      "build",
      "depends_on",
      "unknown",
    ]) {
      const t = nativeTemplate();
      for (const c of t.containers) Object.assign(c, { [field]: true });
      expect(() => validateTemplate(t)).toThrow("Project ActorTemplate");
    }

    for (const fields of [
      { args: ["--serve"] },
      { wakeupProbe: { httpGet: { path: "/ready", port: 4321 } } },
    ]) {
      const t = nativeTemplate();
      Object.assign(t.containers[0] ?? {}, fields);
      expect(() => validateTemplate(t)).toThrow();
    }

    for (const name of ["work", "postgres"]) {
      const t = nativeTemplate();
      for (const c of t.containers) if (c.name === name) c.image = "postgres:18";
      expect(() => validateTemplate(t)).toThrow("immutable OCI image digest");
    }
    const noCmd = nativeTemplate();
    Reflect.deleteProperty(noCmd.containers[1] ?? {}, "command");
    expect(() => validateTemplate(noCmd)).toThrow("explicit entrypoint");

    for (const mountPath of ["/work/../escape", "/", "/opt/kabiro/source"]) {
      const t = nativeTemplate();
      if (t.containers[0]) t.containers[0].volumeMounts = [{ name: "source", mountPath }];
      expect(() => validateTemplate(t)).toThrow("mount path");
    }
    const missingMount = nativeTemplate();
    if (missingMount.containers[0])
      missingMount.containers[0].volumeMounts = [
        { name: "missing", mountPath: "/workspaces/project" },
      ];
    expect(() => validateTemplate(missingMount)).toThrow("source exactly once");
    for (const field of ["hostPath", "external", "image"]) {
      const t = nativeTemplate();
      for (const v of t.volumes) Object.assign(v, { [field]: "/host/source" });
      expect(() => validateTemplate(t)).toThrow("Project ActorTemplate");
    }

    for (const badEnv of [
      `\${DATABASE_URL}`,
      `\${OPTIONAL:-default}`,
      "$(read-secret)",
      `$\${ESCAPED}`,
    ]) {
      const t = nativeTemplate();
      for (const c of t.containers) c.env = [{ name: "APP_VALUE", value: badEnv }];
      expect(() => validateTemplate(t)).toThrow(
        "Configure Project Environments or use literal values",
      );
    }
    for (const badJson of ["{", '{ "containers": [], }', "// JSONC\n{}"])
      expect(() => validateConfiguration([{ path: templatePath, content: badJson }], [])).toThrow(
        "valid JSON",
      );
  });

  test("enforces path allowlist, bounds, workflow YAML rules, system contract, overwrite/question rules, and feedback", () => {
    for (const ok of [...requiredConfiguration, ".kabiro/images/work-24/Dockerfile"])
      expect(configurationPath(ok)).toBe(true);
    for (const bad of [
      ".devcontainer/devcontainer.json",
      ".devcontainer/Dockerfile",
      ".devcontainer/compose.yaml",
      "compose.yml",
      "../.kabiro/actor-template.json",
      ".kabiro/images/../Dockerfile",
      ".kabiro/images/Work/Dockerfile",
      ".kabiro/images/work/compose.yml",
      ".kabiro/images/work/Dockerfile\n",
    ]) {
      expect(configurationPath(bad)).toBe(false);
      expect(() => validateConfiguration([{ path: bad, content: "{}" }], [bad])).toThrow();
    }

    for (const path of [...requiredConfiguration, ".kabiro/images/work/Dockerfile"])
      for (const content of ["", "a".repeat(64_001), "é".repeat(32_001)])
        expect(() => validateConfiguration([{ path, content }], [path])).toThrow();

    const tooMany = proposal();
    tooMany.files.push(
      ...["work", "database", "tools", "extra"].map((name) => ({
        path: `.kabiro/images/${name}/Dockerfile`,
        content: "FROM node:24\n",
      })),
    );
    expect(() => validateConfiguration(tooMany.files, [])).toThrow();
    expect(() => validateSetupProposal(tooMany, [])).toThrow();

    for (const trigger of ["pull_request", "[push, pull_request]", "{ pull_request: {} }"]) {
      const content = `on: ${trigger}\njobs:\n  verify:\n    runs-on: kabiro-verification\n    steps: [{run: bun test}]\n`;
      expect(() => validateConfiguration([{ path: workflowPath, content }], [])).not.toThrow();
    }
    for (const badWorkflow of [
      "on: push\njobs: {}",
      "on: [push]\njobs: {}",
      "on: {push: {}}\njobs: {}",
      "on: pull_request\njobs: {}",
      "on: pull_request\njobs:\n  verify:\n    runs-on: ubuntu-latest\n    steps: [{run: bun test}]",
      "on: pull_request\njobs:\n  verify:\n    runs-on: kabiro-verification\n    steps: []",
      "on: pull_request\njobs:\n  verify:\n    runs-on: kabiro-verification\n    steps: [{uses: actions/checkout}]",
      "on: pull_request\njobs:\n  first: &job\n    runs-on: kabiro-verification\n    steps: [{run: bun test}]\n  second: *job",
      "on: [pull_request\n",
      "on: push\non: pull_request\njobs: {}",
    ])
      expect(() =>
        validateConfiguration([{ path: workflowPath, content: badWorkflow }], []),
      ).toThrow();

    const aliasFlood = `on: pull_request\nrepeated: &value test\nvalues: [${Array(21).fill("*value").join(",")}]\njobs:\n  verify:\n    runs-on: kabiro-verification\n    steps: [{run: bun test}]`;
    expect(() => validateConfiguration([{ path: workflowPath, content: aliasFlood }], [])).toThrow(
      "alias count",
    );

    for (const badSys of ["{", "{}", '{"version": 1, "primaryApp": "web", "apps": []}'])
      expect(() =>
        validateConfiguration([{ path: ".kabiro/system.json", content: badSys }], []),
      ).toThrow();

    for (const file of configurationFiles()) {
      const out = proposal();
      const snap = structuredClone(out);
      expect(() => validateSetupProposal(out, [file.path])).toThrow("cannot overwrite");
      expect(out).toEqual(snap);
    }
    const dup = proposal();
    dup.files.push({ path: templatePath, content: JSON.stringify(nativeTemplate()) });
    expect(() => validateSetupProposal(dup, [])).toThrow("cannot overwrite");

    const withQ = proposal();
    withQ.questions = [{ id: "port", question: "Which port should the App use?" }];
    expect(() => validateSetupProposal(withQ, [])).toThrow("Resolve open questions");
    expect(() => validateSetupProposal({ ...withQ, files: [] }, [])).not.toThrow();

    for (const path of requiredConfiguration) {
      const out = proposal();
      out.files = out.files.filter((f) => f.path !== path);
      expect(() => validateSetupProposal(out, [])).toThrow(SetupConfigurationError);
      expect(() => validateSetupProposal(out, [path])).not.toThrow();
    }
    expect(() =>
      validateSetupProposal({ ...proposal(), files: [] }, [
        ".devcontainer/devcontainer.json",
        ".devcontainer/compose.yaml",
      ]),
    ).toThrow("missing required files");
    expect(() =>
      validateSetupProposal({ ...proposal(), files: [] }, requiredConfiguration),
    ).not.toThrow();

    try {
      validateSetupProposal({ ...proposal(), files: [] }, []);
      throw new Error("Missing required files must fail");
    } catch (error) {
      expect(error).toBeInstanceOf(SetupConfigurationError);
      if (!(error instanceof SetupConfigurationError)) throw error;
      expect(setupConfigurationFeedback(error.recovery)).toBe(error.recovery);
      expect(error.recovery).toContain("Answers and source are unchanged");
    }
    for (const failure of [null, "", "Unknown failure", "Project ActorTemplate is invalid"])
      expect(setupConfigurationFeedback(failure)).toBeUndefined();
  });

  test.each([
    {
      label: "greenfield Node+Terraform+Agents repo needs adoption",
      paths: [
        "package.json",
        "bun.lock",
        ".github/workflows/ci.yml",
        "terraform/main.tf",
        "src/mastra/agents/triage.ts",
        ".mcp.json",
        ".env.example",
      ],
      ready: false,
      runtimes: ["bun", "node"],
      expectMissingCount: 3,
      expectAgentFramework: "mastra",
      expectTerraformCount: 1,
    },
    {
      label: "already adopted Kabiro + Pulumi repo is ready",
      paths: [...requiredConfiguration, "go.mod", "infra/Pulumi.yaml", "Dockerfile"],
      ready: true,
      runtimes: ["docker", "go"],
      expectMissingCount: 0,
      expectAgentFramework: null,
      expectTerraformCount: 0,
    },
  ])(
    "scanRepositoryAdoption: $label",
    ({
      paths,
      ready,
      runtimes,
      expectMissingCount,
      expectAgentFramework,
      expectTerraformCount,
    }) => {
      const report = scanRepositoryAdoption(paths);
      expect(report.ready).toBe(ready);
      expect(report.runtimes).toEqual([...runtimes]);
      expect(report.factoryFiles.missing).toHaveLength(expectMissingCount);
      expect(report.iac.terraform).toHaveLength(expectTerraformCount);
      if (expectAgentFramework) expect(report.agents.frameworks).toContain(expectAgentFramework);
    },
  );

  test("validateAdoptionFiles reports per-file schema errors cleanly", () => {
    const ok = validateAdoptionFiles(configurationFiles());
    expect(ok).toEqual({ valid: true, errors: [] });

    const bad = validateAdoptionFiles([
      { path: ".kabiro/system.json", content: "{}" },
      { path: workflowPath, content: "on: push\njobs: {}" },
    ]);
    expect(bad.valid).toBe(false);
    expect(bad.errors.map((e) => e.path)).toEqual([".kabiro/system.json", workflowPath]);
  });
});

describe("validateRepositoryActorTemplate", () => {
  test("reads only selected native template, rejects interpolation/unsafe paths/legacy templates, and enforces 64KB byte bound", async () => {
    for (const selected of [templatePath, "environments/backend.json"]) {
      const files: Record<string, string> = {
        [selected]: JSON.stringify(nativeTemplate("postgres://postgres/project?currency=$literal")),
        ".kabiro/unselected.json": "{",
        ".devcontainer/devcontainer.json": `{"containerEnv":{"TOKEN":"\${localEnv:APP_TOKEN}"}}`,
        ".devcontainer/compose.yaml": `include: ../outside.yml\nservices: \${LEGACY}`,
        ".env": "TOKEN=not-to-be-read",
      };
      const reads: string[] = [];
      await validateRepositoryActorTemplate(selected, async (path) => {
        reads.push(path);
        if (!(path in files)) throw new Error("Missing selected template");
        return files[path] ?? "";
      });
      expect(reads).toEqual([selected]);
    }

    const noEnv = nativeTemplate();
    Reflect.deleteProperty(noEnv.containers[0] ?? {}, "env");
    await validateRepositoryActorTemplate(templatePath, async () => JSON.stringify(noEnv));

    for (const value of [
      `\${DATABASE_URL}`,
      `\${DATABASE_URL:?required}`,
      `\${DATABASE_URL?required}`,
      `\${OPTIONAL:-default}`,
      `\${EMPTY-default}`,
      `\${localEnv:APP_TOKEN}`,
      `\${localWorkspaceFolder}`,
      `$\${ESCAPED}`,
      "$(read-secret)",
    ]) {
      for (const name of ["work", "postgres"]) {
        const t = nativeTemplate();
        for (const c of t.containers)
          if (c.name === name) Object.assign(c, { env: [{ name: "APP_VALUE", value }] });
        const reads: string[] = [];
        await expect(
          validateRepositoryActorTemplate(templatePath, async (path) => {
            reads.push(path);
            return JSON.stringify(t);
          }),
        ).rejects.toThrow("Configure Project Environments or use literal values");
        expect(reads).toEqual([templatePath]);
      }
    }

    const escaped = JSON.stringify(nativeTemplate(`\${TOKEN}`)).replace(
      `\${TOKEN}`,
      "\\u0024{TOKEN}",
    );
    await expect(
      validateRepositoryActorTemplate(templatePath, async () => escaped),
    ).rejects.toThrow("interpolation is not supported");

    for (const badPath of [
      "",
      ".",
      "..",
      "/host/actor-template.json",
      "//host/actor-template.json",
      "../actor-template.json",
      ".kabiro/../../outside.json",
      ".kabiro/../actor-template.json",
      "./.kabiro/actor-template.json",
      ".kabiro//actor-template.json",
      `\${localEnv:ACTOR_TEMPLATE}`,
      "$(select-template)",
      ".kabiro\\actor-template.json",
      "C:/host/actor-template.json",
      "https://example.test/actor-template.json",
      ".kabiro/%2e%2e/actor-template.json",
      ".kabiro/actor-template.json?token=value",
      ".kabiro/actor-template.json#fragment",
      ".kabiro/actor-template.json\n",
      ".kabiro/actor\0-template.json",
      ".kabiro/actor\u007f-template.json",
      "a".repeat(501),
    ]) {
      const reads: string[] = [];
      await expect(
        validateRepositoryActorTemplate(badPath, async (p) => {
          reads.push(p);
          return JSON.stringify(nativeTemplate());
        }),
      ).rejects.toThrow("fixed repository-relative ActorTemplate path");
      expect(reads).toEqual([]);
    }

    const missReads: string[] = [];
    await expect(
      validateRepositoryActorTemplate(templatePath, async (p) => {
        missReads.push(p);
        throw new Error("Missing selected template");
      }),
    ).rejects.toThrow("Missing selected template");
    expect(missReads).toEqual([templatePath]);

    for (const badContent of [
      "{",
      "// JSONC\n{}",
      '{"image":"node:24"}',
      '{"dockerComposeFile":"../compose.yml","service":"app"}',
      '{"include":"../outside.yml","services":{}}',
      JSON.stringify({ ...nativeTemplate(), include: "../outside.json" }),
      JSON.stringify({ ...nativeTemplate(), extends: { file: "../outside.json" } }),
    ]) {
      const reads: string[] = [];
      await expect(
        validateRepositoryActorTemplate(templatePath, async (p) => {
          reads.push(p);
          return badContent;
        }),
      ).rejects.toThrow("Project ActorTemplate");
      expect(reads).toEqual([templatePath]);
    }

    const priv = nativeTemplate("literal");
    for (const c of priv.containers) Object.assign(c, { privileged: true });
    await expect(
      validateRepositoryActorTemplate(templatePath, async () => JSON.stringify(priv)),
    ).rejects.toThrow("Project ActorTemplate");

    const baseJson = JSON.stringify(nativeTemplate());
    await validateRepositoryActorTemplate(templatePath, async () => baseJson.padEnd(64_000));
    for (const oversized of [
      baseJson.padEnd(64_001),
      JSON.stringify(nativeTemplate("é".repeat(32_000))),
      " ".repeat(65_537),
    ]) {
      const reads: string[] = [];
      await expect(
        validateRepositoryActorTemplate(templatePath, async (p) => {
          reads.push(p);
          return oversized;
        }),
      ).rejects.toThrow("size bound");
      expect(reads).toEqual([templatePath]);
    }
  });
});

describe("starter template materialization", () => {
  const images = {
    platform: "linux/arm64",
    development: `registry.example.test/starter-work@sha256:${digestA}`,
    postgres: `registry.example.test/starter-postgres@sha256:${digestB}`,
  };
  const selected = { platform: images.platform, images };

  test.each(["linux/arm64", "linux/amd64"])(
    "materializes valid direct-container template, workflow, recipes, and toolchain for %s",
    async (platform) => {
      const files = await starterFiles({ platform, images: { ...images, platform } });
      const content = (path: string) => {
        const file = files.find((f) => f.path === path);
        if (!file) throw new Error(`Starter file missing: ${path}`);
        return file.content;
      };
      const template = parseSubstrateProjectTemplate(content(templatePath));
      expect(template.containers).toEqual([
        {
          name: "work",
          image: images.development,
          command: ["/bin/sh", "-ec", "npm ci && npm run db:wait && npm run db:migrate"],
          volumeMounts: [{ name: "source", mountPath: "/workspace" }],
        },
        {
          name: "postgres",
          image: images.postgres,
          command: ["/usr/local/bin/docker-entrypoint.sh", "postgres", "-h", "127.0.0.1"],
          env: [
            { name: "POSTGRES_DB", value: "app" },
            { name: "POSTGRES_USER", value: "app" },
            { name: "PGDATA", value: "/data/pgdata" },
          ],
          volumeMounts: [{ name: "database", mountPath: "/data" }],
        },
      ]);
      expect(template.volumes).toEqual([
        { name: "source", durableDir: {} },
        { name: "database", durableDir: {} },
      ]);
      expect(files.some((f) => /devcontainer|compose\.ya?ml/.test(f.path))).toBe(false);
      expect(() =>
        validateConfiguration(
          files.filter((f) => configurationPath(f.path)),
          files.map((f) => f.path),
        ),
      ).not.toThrow();

      expect(parse(content(workflowPath)).jobs.verify.steps).toEqual([
        {
          name: "Confirm the assigned commit",
          "working-directory": `\${{ env.KABIRO_CHECKOUT_ROOT }}`,
          run: `test "$(git rev-parse HEAD)" = "\${{ forgejo.event.pull_request.head.sha }}"`,
        },
        {
          name: "Check the starter",
          "working-directory": `\${{ env.KABIRO_CHECKOUT_ROOT }}`,
          run: "npm run check",
        },
      ]);
      expect(JSON.parse(content(".kabiro/system.json")).apps[0].command).toEqual([
        "npm",
        "run",
        "dev",
      ]);
      const workRecipe = content(".kabiro/images/work/Dockerfile");
      expect(workRecipe).toStartWith(`FROM ${upstream.nodeDevelopment.image}\n`);
      expect(workRecipe).toContain("ca-certificates git");
      expect(workRecipe).toContain('test "$(id -u node)" = 1000');
      expect(workRecipe).toEndWith("USER 1000:1000\n");
      expect(content(".kabiro/images/postgres/Dockerfile")).toBe(
        `FROM ${imagePins.postgres}\nUSER postgres\n`,
      );
      expect(content("src/db/wait.ts")).toContain("SELECT 1");
      expect(content("src/db/readiness.ts")).toContain("attempt === 29");
      expect(content("src/db/readiness.ts")).not.toContain("migrate(");

      if (platform === "linux/arm64") {
        const manifest = JSON.parse(content("package.json"));
        const kabiro = await Bun.file(
          new URL("../../../../../package.json", import.meta.url),
        ).json();
        expect(manifest.engines.node).toBe(upstream.nodeDevelopment.version);
        expect(manifest.scripts["db:wait"]).toBe("node src/db/wait.ts");
        for (const name of ["solid-js", "@solidjs/web"]) {
          expect(manifest.dependencies[name]).toBe(kabiro.dependencies[name]);
          expect(manifest.dependencies[name]).toMatch(/^2\.\d+\.\d+$/);
        }
        expect(manifest.devDependencies["@solidjs/vite-plugin"]).toBe(
          kabiro.devDependencies["@solidjs/vite-plugin"],
        );
        expect(manifest.devDependencies["@solidjs/vite-plugin"]).toMatch(/^3\.\d+\.\d+$/);
        for (const name of ["@tanstack/solid-router", "@tanstack/solid-start"])
          expect(manifest.dependencies[name]).toBe(kabiro.dependencies[name]);
        for (const name of ["@solidjs/compiler", "@solidjs/signals"]) {
          expect(manifest.overrides[name]).toBe(kabiro.overrides[name]);
          expect(manifest.overrides[name]).toMatch(/^2\.\d+\.\d+$/);
        }
        const lock = JSON.parse(content("package-lock.json"));
        expect(lock.packages[""].dependencies).toEqual(manifest.dependencies);
        expect(lock.packages[""].devDependencies).toEqual(manifest.devDependencies);
        expect(content("src/auth.ts")).toContain("betterAuth(");
        expect(content("src/otel.ts")).toContain("OTEL_EXPORTER_OTLP_ENDPOINT");
        expect(content("test/auth.test.ts")).toContain("production HTTP routing");
        expect(
          files.some((f) => /(^|\/)(node_modules|dist|\.output|\.tanstack)\//.test(f.path)),
        ).toBe(false);
        expect(files.some((f) => /(^|\/)\.env/.test(f.path))).toBe(false);
      }
    },
  );

  test("gitignore behavior, catalog/platform fail-closed selection, and starter SQL-readiness tests", async () => {
    const files = await starterFiles(selected);
    const ignore = files.find((f) => f.path === ".gitignore");
    const template = files.find((f) => f.path === templatePath);
    if (!ignore || !template) throw new Error("Starter files missing");
    const dir = await mkdtemp(join(tmpdir(), "kabiro-starter-"));
    const prevCatalog = process.env["KABIRO_STARTER_IMAGES"];
    const prevCfg = process.env["KABIRO_SUBSTRATE_WORKSPACES_CONFIGURATION"];
    const generated = ".tanstack/generated.json";
    const git = async (...args: string[]) => {
      const child = Bun.spawn(["git", ...args], { cwd: dir, stdout: "pipe", stderr: "pipe" });
      const [out, err, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      if (code !== 0) throw new Error(`Git fixture failed: ${err}`);
      return out;
    };
    try {
      await Promise.all([mkdir(join(dir, ".tanstack")), mkdir(join(dir, ".kabiro"))]);
      await Promise.all([
        writeFile(join(dir, ".gitignore"), ignore.content),
        writeFile(join(dir, generated), "{}\n"),
        writeFile(join(dir, template.path), template.content),
      ]);
      await git("init", "--initial-branch=main");
      await git("add", "--all");
      const tracked = (await git("ls-files")).split("\n");
      expect(tracked).not.toContain(generated);
      expect(tracked).toContain(template.path);
      await git("add", "--force", generated);
      expect((await git("ls-files")).split("\n")).toContain(generated);
      expect(await readFile(join(dir, generated), "utf8")).toBe("{}\n");

      await expect(starterFiles({ platform: "linux/arm64", images: undefined })).rejects.toThrow(
        "Publish",
      );
      await expect(starterFiles({ platform: "linux/amd64", images })).rejects.toThrow(
        "selected native runtime",
      );

      delete process.env["KABIRO_STARTER_IMAGES"];
      delete process.env["KABIRO_SUBSTRATE_WORKSPACES_CONFIGURATION"];
      await expect(starterFiles()).rejects.toThrow("Starter creation requires");
      const cfgPath = join(dir, "native.json");
      process.env["KABIRO_SUBSTRATE_WORKSPACES_CONFIGURATION"] = cfgPath;
      for (const arch of ["arm64", "amd64"]) {
        await writeFile(
          cfgPath,
          JSON.stringify({
            runtime: { version: { attributes: [{ key: "architecture", value: arch }] } },
          }),
        );
        process.env["KABIRO_STARTER_IMAGES"] = JSON.stringify({
          ...images,
          platform: `linux/${arch}`,
        });
        expect((await starterFiles()).find((f) => f.path === templatePath)).toBeDefined();
      }
      process.env["KABIRO_STARTER_IMAGES"] = JSON.stringify(images);
      await expect(starterFiles()).rejects.toThrow("selected native runtime");
    } finally {
      if (prevCatalog === undefined) delete process.env["KABIRO_STARTER_IMAGES"];
      else process.env["KABIRO_STARTER_IMAGES"] = prevCatalog;
      if (prevCfg === undefined) delete process.env["KABIRO_SUBSTRATE_WORKSPACES_CONFIGURATION"];
      else process.env["KABIRO_SUBSTRATE_WORKSPACES_CONFIGURATION"] = prevCfg;
      await rm(dir, { recursive: true, force: true });
    }

    const child = Bun.spawn(["node", "--test", "test/readiness.test.ts"], {
      cwd: resolve(import.meta.dir, "../../../../../templates/starter-app"),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exit, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect({ exit, stderr }).toEqual({ exit: 0, stderr: "" });
    expect(stdout).toContain("tests 4");
    expect(stdout).toContain("fail 0");
  });

  test("memoizes starterFiles without exposing mutable cache references", async () => {
    const first = await starterFiles(selected);
    const second = await starterFiles(selected);
    expect(second).toEqual(first);
    expect(second).not.toBe(first);
    if (first[0]) first[0].content = "mutated";
    const third = await starterFiles(selected);
    expect(third[0]?.content).toBe(second[0]?.content);
  });
});

type FakeQuery = { sql: string; params: unknown[] };

function createFakeDatabase(
  dispatch: (query: string, params: unknown[]) => readonly (readonly unknown[])[],
): {
  database: ReturnType<typeof createDatabase>;
  queries: FakeQuery[];
  notifications: string[];
} {
  const queries: FakeQuery[] = [];
  const notifications: string[] = [];
  const run = (query: string, params: unknown[]) => {
    queries.push({ sql: query, params });
    if (query.includes("pg_notify")) {
      for (const param of params) {
        if (typeof param === "string" && param.startsWith("{")) notifications.push(param);
      }
      return [];
    }
    return dispatch(query, params);
  };
  const fakeClient = Object.assign(async () => [], {
    unsafe(query: string, params: unknown[] = []) {
      const promise = Promise.resolve().then(() => run(query, params));
      return Object.assign(promise, {
        values: () => promise,
      });
    },
    async begin<T>(fn: (tx: postgres.TransactionSql) => Promise<T>): Promise<T> {
      return fn(fakeClient as unknown as postgres.TransactionSql);
    },
  }) as unknown as postgres.Sql;
  const db = drizzleTransaction(fakeClient);
  return {
    database: { client: fakeClient, db } as unknown as ReturnType<typeof createDatabase>,
    queries,
    notifications,
  };
}

function makeReadinessEntry(
  task: string,
  state: ProjectSetupReadinessEntry["state"],
  operationId?: string,
): ProjectSetupReadinessEntry {
  const now = new Date().toISOString();
  return {
    id: crypto.randomUUID(),
    state,
    payload: { task, commandId: crypto.randomUUID() },
    result: operationId ? { operationId } : null,
    error: null,
    createdBy: crypto.randomUUID(),
    createdAt: now,
    updatedAt: now,
    completedAt: state === "ready" || state === "failed" ? now : null,
  };
}

function makeGeneration(
  id: string,
  state: KnowledgeGenerationRecord["state"],
): KnowledgeGenerationRecord {
  const now = new Date().toISOString();
  return {
    id,
    projectId: crypto.randomUUID(),
    state,
    sourceCommitSha: "a".repeat(40),
    pageCount: null,
    conflictCount: null,
    failure: null,
    createdBy: crypto.randomUUID(),
    modelId: null,
    attemptId: null,
    modelConnectionId: null,
    modelConnectionVersion: null,
    progress: null,
    createdAt: now,
    updatedAt: now,
    completedAt: state === "succeeded" || state === "failed" ? now : null,
  };
}

const gitBlobSha1 = (content: string) => {
  const body = Buffer.from(content, "utf8");
  return createHash("sha1").update(`blob ${body.byteLength}\0`).update(body).digest("hex");
};

describe("project setup schemas", () => {
  const uid = () => crypto.randomUUID();

  test.each([
    {
      label: "starter create omits sourceURL",
      schema: projectSetupCreate,
      input: { commandID: uid(), name: "Acme", slug: "acme-app", kind: "starter" },
      valid: true,
    },
    {
      label: "import create accepts sourceURL and importToken",
      schema: projectSetupCreate,
      input: {
        commandID: uid(),
        name: "Private",
        slug: "private-app",
        kind: "import",
        sourceURL: "https://github.com/team/repo.git",
        importToken: "ghp_secret123",
      },
      valid: true,
    },
    {
      label: "create rejects obsolete version field",
      schema: projectSetupCreate,
      input: { commandID: uid(), version: 1, name: "Acme", slug: "acme-app", kind: "starter" },
      valid: false,
    },
    {
      label: "create rejects invalid slug",
      schema: projectSetupCreate,
      input: { commandID: uid(), name: "Acme", slug: "A", kind: "starter" },
      valid: false,
    },
    {
      label: "retry accepts optional importToken",
      schema: projectSetupRetry,
      input: { id: uid(), importToken: "fresh-token" },
      valid: true,
    },
    {
      label: "retry rejects control characters in token",
      schema: projectSetupRetry,
      input: { id: uid(), importToken: "bad\ntoken" },
      valid: false,
    },
    {
      label: "view accepts active post-submit states without version",
      schema: projectSetupView,
      input: {
        id: uid(),
        name: "Acme",
        slug: "acme-app",
        kind: "starter",
        sourceURL: "",
        state: "creating",
        projectID: uid(),
        commandID: uid(),
        failure: null,
      },
      valid: true,
    },
    {
      label: "view rejects legacy draft state",
      schema: projectSetupView,
      input: {
        id: uid(),
        name: "",
        slug: "",
        kind: "starter",
        sourceURL: "",
        state: "draft",
        projectID: null,
        commandID: null,
        failure: null,
      },
      valid: false,
    },
  ])("$label", ({ schema, input, valid }) => {
    expect(schema.safeParse(input).success).toBe(valid);
  });
});

describe("setup readiness lifecycle and parallel execution", () => {
  test.each([
    {
      label: "settles running wiki to ready when matching generation succeeds",
      wikiState: "running" as const,
      genState: "succeeded" as const,
      matchingOp: true,
      expectedState: "ready",
      expectedError: null,
    },
    {
      label: "settles running wiki to failed when matching generation fails",
      wikiState: "running" as const,
      genState: "failed" as const,
      matchingOp: true,
      expectedState: "failed",
      expectedError: "Wiki generation needs retry.",
    },
    {
      label: "ignores running generation",
      wikiState: "running" as const,
      genState: "running" as const,
      matchingOp: true,
      expectedState: null,
      expectedError: null,
    },
    {
      label: "ignores foreign generation ID",
      wikiState: "running" as const,
      genState: "succeeded" as const,
      matchingOp: false,
      expectedState: null,
      expectedError: null,
    },
    {
      label: "ignores already settled wiki entry",
      wikiState: "ready" as const,
      genState: "failed" as const,
      matchingOp: true,
      expectedState: null,
      expectedError: null,
    },
  ])(
    "settleWikiSetupReadiness: $label",
    ({ wikiState, genState, matchingOp, expectedState, expectedError }) => {
      const opID = crypto.randomUUID();
      const readiness = { wiki: makeReadinessEntry("wiki", wikiState, opID) };
      const generations = [makeGeneration(matchingOp ? opID : crypto.randomUUID(), genState)];
      const now = "2026-12-13T10:00:00.000Z";
      const settled = settleWikiSetupReadiness(readiness, generations, now);
      if (expectedState === null) {
        expect(settled).toBeNull();
      } else {
        expect(settled?.["wiki"]?.state).toBe(expectedState);
        expect(settled?.["wiki"]?.error).toBe(expectedError);
        expect(settled?.["wiki"]?.completedAt).toBe(now);
      }
    },
  );

  test.each([
    {
      label: "wiki succeeded + preview ready",
      wikiGenState: "succeeded" as const,
      previewState: "ready",
      expectedWiki: "ready",
      expectedPreview: "ready",
    },
    {
      label: "wiki failed + preview stopped",
      wikiGenState: "failed" as const,
      previewState: "stopped",
      expectedWiki: "failed",
      expectedPreview: "failed",
    },
  ])(
    "status() persists terminal wiki & main-preview states and returns logical task order: $label",
    async ({ wikiGenState, previewState, expectedWiki, expectedPreview }) => {
      const projectID = crypto.randomUUID();
      const userID = crypto.randomUUID();
      const wikiOp = crypto.randomUUID();
      const previewOp = crypto.randomUUID();
      // Intentionally scrambled insertion order to prove logical dependency sorting.
      const readinessState: Record<string, ProjectSetupReadinessEntry> = {
        "main-preview": makeReadinessEntry("main-preview", "running", previewOp),
        wiki: makeReadinessEntry("wiki", "running", wikiOp),
        "preview-secrets": makeReadinessEntry("preview-secrets", "ready"),
        hook: makeReadinessEntry("hook", "ready"),
        "development-secrets": makeReadinessEntry("development-secrets", "ready"),
        protection: makeReadinessEntry("protection", "ready"),
        configuration: makeReadinessEntry("configuration", "ready"),
      };
      const persistedPatches: Array<{ task: string; patch: Record<string, unknown> }> = [];
      const fake = createFakeDatabase((query, params) => {
        if (query.startsWith("select") && query.includes('"setup_readiness"')) {
          return [[readinessState, { generations: [makeGeneration(wikiOp, wikiGenState)] }]];
        }
        if (query.startsWith("select") && query.includes('"runtime_attempt"')) {
          return [[previewState]];
        }
        if (query.startsWith("update") && query.includes("jsonb_set")) {
          const taskName = String(params[0]);
          const patch = JSON.parse(String(params[2])) as Record<string, unknown>;
          persistedPatches.push({ task: taskName, patch });
          const current = readinessState[taskName];
          if (current) readinessState[taskName] = { ...current, ...patch };
          return [[projectID]];
        }
        return [];
      });

      const readiness = createSetupReadiness({
        database: fake.database,
        environments: {} as Parameters<typeof createSetupReadiness>[0]["environments"],
        signingKey: "test-key",
        protection: async () => {},
        hook: async () => {},
        wiki: async () => wikiOp,
        preview: async () => previewOp,
        access: { requireProject: async () => ({}) as never },
      });

      const rows = await readiness.status(projectID, userID);
      expect(rows.map((r) => r.task)).toEqual([
        "configuration",
        "protection",
        "hook",
        "development-secrets",
        "preview-secrets",
        "wiki",
        "main-preview",
      ]);
      expect(rows.find((r) => r.task === "wiki")?.state).toBe(expectedWiki);
      expect(rows.find((r) => r.task === "main-preview")?.state).toBe(expectedPreview);
      expect(persistedPatches.map((p) => p.task).sort()).toEqual(["main-preview", "wiki"]);
      expect(readinessState["wiki"]?.state).toBe(expectedWiki);
      expect(readinessState["main-preview"]?.state).toBe(expectedPreview);
      expect(fake.notifications.some((n) => n.includes('"scope":"lifecycle"'))).toBe(true);
    },
  );

  test.each([
    { label: "idle when no recoverable rows exist", matchedRows: [], expected: false },
    {
      label: "active when a recoverable project exists",
      matchedRows: [[crypto.randomUUID(), crypto.randomUUID(), true]],
      expected: true,
    },
  ])("recover() narrows SQL and returns boolean: $label", async ({ matchedRows, expected }) => {
    const fake = createFakeDatabase((query) => {
      if (query.startsWith("select") && query.includes("jsonb_each")) return matchedRows;
      return [];
    });
    const readiness = createSetupReadiness({
      database: fake.database,
      environments: {} as Parameters<typeof createSetupReadiness>[0]["environments"],
      signingKey: "test-key",
      protection: async () => {},
      hook: async () => {},
      wiki: async () => crypto.randomUUID(),
      preview: async () => crypto.randomUUID(),
      access: { requireProject: async () => ({}) as never },
    });

    const outcome = await readiness.recover();
    expect(outcome).toBe(expected);
    const recoverQuery = fake.queries.find((q) => q.sql.includes("jsonb_each"))?.sql ?? "";
    expect(recoverQuery).toContain("t.v->>'state' = 'pending'");
    expect(recoverQuery).toContain("(t.v->'result'->>'operationId') IS NULL");
    expect(recoverQuery).not.toContain("IN ('pending', 'running')");
    await readiness.close();
  });

  test("parallelizes protection, env secrets, and main-preview without waiting on hook/wiki and validates actor template once", async () => {
    const projectID = crypto.randomUUID();
    const userID = crypto.randomUUID();
    const hookGate = Promise.withResolvers<void>();
    const wikiGate = Promise.withResolvers<void>();
    const previewDone = Promise.withResolvers<void>();
    let templateValidations = 0;
    const completedBeforeHookAndWiki: string[] = [];
    const readinessState: Record<string, ProjectSetupReadinessEntry> = {
      configuration: makeReadinessEntry("configuration", "ready"),
      protection: makeReadinessEntry("protection", "pending"),
      hook: makeReadinessEntry("hook", "pending"),
      "development-secrets": makeReadinessEntry("development-secrets", "pending"),
      "preview-secrets": makeReadinessEntry("preview-secrets", "pending"),
      wiki: makeReadinessEntry("wiki", "pending"),
      "main-preview": makeReadinessEntry("main-preview", "pending"),
    };

    const fake = createFakeDatabase((query, params) => {
      if (query.startsWith("update") && query.includes("IS DISTINCT FROM")) return [];
      if (query.startsWith("select") && query.includes("->>'state'")) {
        const taskName = String(params[0]);
        return [[readinessState[taskName]?.state ?? null]];
      }
      if (query.startsWith("update") && query.includes("jsonb_set")) {
        const taskName = String(params[0]);
        const patch = JSON.parse(String(params[2])) as Record<string, unknown>;
        const current = readinessState[taskName];
        if (!current) return [];
        if (query.includes("->>'state' = 'pending'") && current.state !== "pending") return [];
        readinessState[taskName] = { ...current, ...patch };
        return [[current.payload?.["commandId"] ?? crypto.randomUUID()]];
      }
      return [];
    });

    const readiness = createSetupReadiness({
      database: fake.database,
      environments: {
        get: async () => ({ version: 1, variables: [] }),
      } as unknown as Parameters<typeof createSetupReadiness>[0]["environments"],
      signingKey: "test-key",
      validateActorTemplate: async () => {
        templateValidations++;
      },
      protection: async () => {
        completedBeforeHookAndWiki.push("protection");
      },
      hook: async () => {
        await hookGate.promise;
      },
      wiki: async () => {
        await wikiGate.promise;
        return crypto.randomUUID();
      },
      preview: async () => {
        completedBeforeHookAndWiki.push("main-preview");
        previewDone.resolve();
        return crypto.randomUUID();
      },
      access: { requireProject: async () => ({}) as never },
    });

    const runPromise = readiness.start(projectID, userID, false);
    await previewDone.promise;
    // All configured tasks progressed & main-preview started while hook and wiki are still blocked!
    expect(completedBeforeHookAndWiki).toContain("protection");
    expect(completedBeforeHookAndWiki).toContain("main-preview");
    expect(readinessState["development-secrets"]?.state).toBe("ready");
    expect(readinessState["preview-secrets"]?.state).toBe("ready");
    expect(templateValidations).toBe(1);

    hookGate.resolve();
    wikiGate.resolve();
    await runPromise;
  });
});

describe("project setup controller", () => {
  function setupHarness(options?: {
    existingSlug?: string;
    initialDraft?: ProjectSetupDraftRecord | null;
    checkingTimeoutMs?: number;
    forgeOverrides?: Partial<ReturnType<typeof createForgejoClient>>;
  }) {
    const userID = crypto.randomUUID();
    let draft: ProjectSetupDraftRecord | null = options?.initialDraft ?? null;
    const projects = new Map<string, { id: string; slug: string }>();
    if (options?.existingSlug) {
      const id = crypto.randomUUID();
      projects.set(id, { id, slug: options.existingSlug });
    }
    let createdCallbacks = 0;

    const fake = createFakeDatabase((query, params) => {
      if (query.startsWith("select") && query.includes('"setup_draft"')) {
        if (query.includes("IN ('creating', 'checking')")) {
          if (draft && draft.completedAt === null && ["creating", "checking"].includes(draft.state))
            return [[userID, draft]];
          return [];
        }
        return [[draft]];
      }
      if (query.startsWith("select") && query.includes('"administrator_since"')) {
        return [[userID]];
      }
      if (
        query.startsWith("select") &&
        (query.includes('"slug" =') || query.includes('"project"."id" ='))
      ) {
        const key = String(params[0]);
        for (const p of projects.values()) {
          if (p.slug === key || p.id === key) return [[p.id]];
        }
        return [];
      }
      if (query.startsWith("update") && query.includes('"setup_draft" = $1')) {
        const next = params[0];
        if (next === null) {
          if (
            !draft ||
            !["checking", "failed", "created", "draft"].includes(draft.state) ||
            (params.length >= 3 && draft.id !== params[2])
          )
            return [];
          draft = null;
          return [[userID]];
        }
        draft = (typeof next === "string" ? JSON.parse(next) : next) as ProjectSetupDraftRecord;
        return [[draft]];
      }
      if (query.startsWith("update") && query.includes('"setup_draft" ||')) {
        if (!draft || draft.completedAt !== null) return [];
        const patch = JSON.parse(String(params[0])) as Partial<ProjectSetupDraftRecord>;
        const setupID = String(params[2]);
        if (draft.id !== setupID) return [];
        if (query.includes("->>'state' = 'failed'") && draft.state !== "failed") return [];
        if (query.includes("->>'state' <> 'created'") && draft.state === "created") return [];
        if (query.includes("->>'state' = 'creating'") && draft.state !== "creating") return [];
        if (query.includes("->>'kind' = 'import'") && draft.kind !== "import") return [];
        draft = { ...draft, ...patch };
        return [[draft]];
      }
      return [];
    });

    const forge = createForgejoClient({
      apiURL: "https://forge.test/api/v1/",
      token: "test-token",
      fetch: async () => {
        throw new Error("Unexpected network fetch");
      },
    });
    Object.assign(forge, options?.forgeOverrides);

    const controller = createProjectSetupController({
      database: fake.database,
      forge,
      forgeOwner: "kabiro",
      forgeOrigin: "https://forge.test",
      importOrigins: ["https://github.com"],
      access: { requireSystemManager: async () => {} },
      createProjectIn: async (_tx, input) => {
        projects.set(input.id, { id: input.id, slug: input.slug });
      },
      onCreated: async () => {
        createdCallbacks++;
      },
      ...(options?.checkingTimeoutMs !== undefined
        ? { checkingTimeoutMs: options.checkingTimeoutMs }
        : {}),
    });

    return {
      userID,
      controller,
      fake,
      getDraft: () => draft,
      getCreatedCallbacks: () => createdCallbacks,
    };
  }

  test("create() returns creating immediately (async non-blocking), settles to created, and emits projects SSE", async () => {
    const forgeGate = Promise.withResolvers<void>();
    const h = setupHarness({
      forgeOverrides: {
        setupRepository: async () => null,
        createSetupRepository: async () => {
          await forgeGate.promise;
          return { defaultBranch: "main", empty: false };
        },
        getBranch: async () => ({ name: "main", headSha: "a".repeat(40) }),
      },
    });

    const view = await h.controller.create(h.userID, {
      commandID: crypto.randomUUID(),
      name: "Async Import",
      slug: "async-import",
      kind: "import",
      sourceURL: "https://github.com/team/repo.git",
    });
    expect(view.state).toBe("creating");
    expect(h.getCreatedCallbacks()).toBe(0);

    forgeGate.resolve();
    await h.controller.settle();
    const settled = await h.controller.view(h.userID);
    expect(settled?.state).toBe("created");
    expect(h.getCreatedCallbacks()).toBe(1);
    expect(
      h.fake.notifications.filter((n) => n.includes('"scope":"projects"')).length,
    ).toBeGreaterThanOrEqual(2);
  });

  test("slug collision returns distinct plain-language error message", async () => {
    const h = setupHarness({ existingSlug: "taken-slug" });
    await expect(
      h.controller.create(h.userID, {
        commandID: crypto.randomUUID(),
        name: "Duplicate",
        slug: "taken-slug",
        kind: "starter",
      }),
    ).rejects.toThrow("A Project with that slug already exists.");
  });

  test("empty imported repository fails immediately instead of entering checking", async () => {
    const h = setupHarness({
      forgeOverrides: {
        setupRepository: async () => null,
        createSetupRepository: async () => ({ defaultBranch: "main", empty: true }),
      },
    });
    const view = await h.controller.create(h.userID, {
      commandID: crypto.randomUUID(),
      name: "Empty Repo",
      slug: "empty-repo",
      kind: "import",
      sourceURL: "https://github.com/team/empty.git",
    });
    expect(view.state).toBe("creating");
    await h.controller.settle();
    const failed = await h.controller.view(h.userID);
    expect(failed?.state).toBe("failed");
    expect(failed?.failure).toBe("The imported repository is empty and has no default branch.");
  });

  test.each([
    {
      label: "stays checking within timeout window without resetting updatedAt",
      ageMs: 1_000,
      timeoutMs: 30_000,
      expectedState: "checking" as const,
      expectedUpdatedUnchanged: true,
    },
    {
      label: "transitions to failed once checking timeout elapses",
      ageMs: 60_000,
      timeoutMs: 30_000,
      expectedState: "failed" as const,
      expectedUpdatedUnchanged: false,
    },
  ])(
    "checking recovery timeout: $label",
    async ({ ageMs, timeoutMs, expectedState, expectedUpdatedUnchanged }) => {
      const updatedAt = new Date(Date.now() - ageMs).toISOString();
      const initialDraft: ProjectSetupDraftRecord = {
        id: crypto.randomUUID(),
        state: "checking",
        version: 1,
        name: "Stuck",
        slug: "stuck-repo",
        kind: "import",
        sourceURL: "https://github.com/team/stuck.git",
        commandID: crypto.randomUUID(),
        projectID: crypto.randomUUID(),
        failure: "Repository setup is unconfirmed.",
        createdAt: updatedAt,
        updatedAt,
        completedAt: null,
      };
      const h = setupHarness({
        initialDraft,
        checkingTimeoutMs: timeoutMs,
        forgeOverrides: {
          setupRepository: async () => null,
        },
      });
      expect(await h.controller.recover()).toBe(true);
      expect(h.getDraft()?.state).toBe(expectedState);
      if (expectedUpdatedUnchanged) expect(h.getDraft()?.updatedAt).toBe(updatedAt);
      if (expectedState === "failed") {
        expect(await h.controller.recover()).toBe(false);
      }
    },
  );

  test("private import retry accepts fresh importToken after authentication failure", async () => {
    const receivedTokens: Array<string | undefined> = [];
    const h = setupHarness({
      forgeOverrides: {
        setupRepository: async () => null,
        createSetupRepository: async (input) => {
          receivedTokens.push(input.importToken);
          if (!input.importToken) {
            throw Object.assign(new Error("Forge request failed with HTTP 401"), { status: 401 });
          }
          return { defaultBranch: "main", empty: false };
        },
        getBranch: async () => ({ name: "main", headSha: "b".repeat(40) }),
      },
    });
    const first = await h.controller.create(h.userID, {
      commandID: crypto.randomUUID(),
      name: "Private Repo",
      slug: "private-repo",
      kind: "import",
      sourceURL: "https://github.com/team/private.git",
    });
    await h.controller.settle();
    const afterFail = await h.controller.view(h.userID);
    expect(afterFail?.state).toBe("failed");
    expect(afterFail?.failure).toContain("authentication failed");

    const retried = await h.controller.retry(h.userID, {
      id: first.id,
      importToken: "ghp_fresh_token",
    });
    expect(retried.state).toBe("creating");
    await h.controller.settle();
    expect((await h.controller.view(h.userID))?.state).toBe("created");
    expect(receivedTokens).toEqual([undefined, "ghp_fresh_token"]);
  });

  test("starter recovery verifies repository files via local Git blob SHA-1 without calling getFile", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kabiro-sha1-"));
    const prevCatalog = process.env["KABIRO_STARTER_IMAGES"];
    const prevCfg = process.env["KABIRO_SUBSTRATE_WORKSPACES_CONFIGURATION"];
    let getFileCalls = 0;
    try {
      const cfgPath = join(dir, "native.json");
      await writeFile(
        cfgPath,
        JSON.stringify({
          runtime: { version: { attributes: [{ key: "architecture", value: "arm64" }] } },
        }),
      );
      process.env["KABIRO_SUBSTRATE_WORKSPACES_CONFIGURATION"] = cfgPath;
      process.env["KABIRO_STARTER_IMAGES"] = JSON.stringify({
        platform: "linux/arm64",
        development: `registry.example.test/starter-work@sha256:${digestA}`,
        postgres: `registry.example.test/starter-postgres@sha256:${digestB}`,
      });
      const expectedFiles = await starterFiles();
      let initialized = false;
      const h = setupHarness({
        forgeOverrides: {
          setupRepository: async () =>
            initialized ? { defaultBranch: "main", empty: false } : null,
          createSetupRepository: async () => ({ defaultBranch: "main", empty: true }),
          getBranch: async () => (initialized ? { name: "main", headSha: "c".repeat(40) } : null),
          createSetupFiles: async () => {
            initialized = true;
            throw new ForgeAmbiguousWriteError("Lost response after commit");
          },
          listFiles: async () =>
            expectedFiles.map((file) => ({
              path: file.path,
              sha: gitBlobSha1(file.content),
              size: Buffer.byteLength(file.content),
            })),
          getFile: async () => {
            getFileCalls++;
            throw new Error("getFile must not be called when verifying by Git blob SHA-1");
          },
        },
      });
      await h.controller.create(h.userID, {
        commandID: crypto.randomUUID(),
        name: "SHA Starter",
        slug: "sha-starter",
        kind: "starter",
      });
      await h.controller.settle();
      expect((await h.controller.view(h.userID))?.state).toBe("checking");

      expect(await h.controller.recover()).toBe(true);
      expect((await h.controller.view(h.userID))?.state).toBe("created");
      expect(getFileCalls).toBe(0);
    } finally {
      if (prevCatalog === undefined) delete process.env["KABIRO_STARTER_IMAGES"];
      else process.env["KABIRO_STARTER_IMAGES"] = prevCatalog;
      if (prevCfg === undefined) delete process.env["KABIRO_SUBSTRATE_WORKSPACES_CONFIGURATION"];
      else process.env["KABIRO_SUBSTRATE_WORKSPACES_CONFIGURATION"] = prevCfg;
      await rm(dir, { recursive: true, force: true });
    }
  });
});
