import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parse } from "yaml";
import type { SetupInspectionOutput } from "#domain/project";
import { parseSubstrateProjectTemplate } from "#runtime-kubernetes/substrate-project-template";
import imagePins from "../../../../../deploy/helm/kabiro/image-pins.json";
import upstream from "../../../../../upstream.json";
import {
  configurationPath,
  readRequiredEnvironmentVariables,
  requiredConfiguration,
  SetupConfigurationError,
  scanRepositoryAdoption,
  setupConfigurationFeedback,
  validateAdoptionFiles,
  validateConfiguration,
  validateSetupProposal,
} from "./configuration";
import { hasPendingIntentConflict, type RepositoryIntentRecord } from "./controller";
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

describe("readRequiredEnvironmentVariables", () => {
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
      expect(
        await readRequiredEnvironmentVariables(selected, async (path) => {
          reads.push(path);
          if (!(path in files)) throw new Error("Missing selected template");
          return files[path] ?? "";
        }),
      ).toEqual([]);
      expect(reads).toEqual([selected]);
    }

    const noEnv = nativeTemplate();
    Reflect.deleteProperty(noEnv.containers[0] ?? {}, "env");
    expect(
      await readRequiredEnvironmentVariables(templatePath, async () => JSON.stringify(noEnv)),
    ).toEqual([]);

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
          readRequiredEnvironmentVariables(templatePath, async (path) => {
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
      readRequiredEnvironmentVariables(templatePath, async () => escaped),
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
        readRequiredEnvironmentVariables(badPath, async (p) => {
          reads.push(p);
          return JSON.stringify(nativeTemplate());
        }),
      ).rejects.toThrow("fixed repository-relative ActorTemplate path");
      expect(reads).toEqual([]);
    }

    const missReads: string[] = [];
    await expect(
      readRequiredEnvironmentVariables(templatePath, async (p) => {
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
        readRequiredEnvironmentVariables(templatePath, async (p) => {
          reads.push(p);
          return badContent;
        }),
      ).rejects.toThrow("Project ActorTemplate");
      expect(reads).toEqual([templatePath]);
    }

    const priv = nativeTemplate("literal");
    for (const c of priv.containers) Object.assign(c, { privileged: true });
    await expect(
      readRequiredEnvironmentVariables(templatePath, async () => JSON.stringify(priv)),
    ).rejects.toThrow("Project ActorTemplate");

    const baseJson = JSON.stringify(nativeTemplate());
    expect(
      await readRequiredEnvironmentVariables(templatePath, async () => baseJson.padEnd(64_000)),
    ).toEqual([]);
    for (const oversized of [
      baseJson.padEnd(64_001),
      JSON.stringify(nativeTemplate("é".repeat(32_000))),
      " ".repeat(65_537),
    ]) {
      const reads: string[] = [];
      await expect(
        readRequiredEnvironmentVariables(templatePath, async (p) => {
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
});

describe("pending setup intent conflict checks", () => {
  const existingIntent = (
    state: RepositoryIntentRecord["state"],
  ): Pick<
    RepositoryIntentRecord,
    "projectID" | "setupID" | "slug" | "credentialKey" | "state"
  > => ({
    projectID: "proj-1",
    setupID: "setup-1",
    slug: "my-app",
    credentialKey: "imports/setup-1/cmd-1",
    state,
  });

  test.each([
    {
      label: "failed intent does not block retrying the same slug via startAnother",
      state: "failed" as const,
      params: { projectID: "proj-2", setupID: "setup-2", slug: "my-app", key: null },
      expected: false,
    },
    {
      label: "failed intent with new credential key does not block same slug",
      state: "failed" as const,
      params: {
        projectID: "proj-2",
        setupID: "setup-2",
        slug: "my-app",
        key: "imports/setup-2/cmd-2",
      },
      expected: false,
    },
    {
      label: "failed intent still blocks duplicate setupID",
      state: "failed" as const,
      params: { projectID: "proj-2", setupID: "setup-1", slug: "other-app", key: null },
      expected: true,
    },
    {
      label: "failed intent still blocks duplicate projectID",
      state: "failed" as const,
      params: { projectID: "proj-1", setupID: "setup-2", slug: "other-app", key: null },
      expected: true,
    },
    {
      label: "failed intent still blocks duplicate credentialKey",
      state: "failed" as const,
      params: {
        projectID: "proj-2",
        setupID: "setup-2",
        slug: "other-app",
        key: "imports/setup-1/cmd-1",
      },
      expected: true,
    },
    {
      label: "credential-intended intent blocks same slug",
      state: "credential-intended" as const,
      params: { projectID: "proj-2", setupID: "setup-2", slug: "my-app", key: null },
      expected: true,
    },
    {
      label: "create-intended intent blocks same slug",
      state: "create-intended" as const,
      params: { projectID: "proj-2", setupID: "setup-2", slug: "my-app", key: null },
      expected: true,
    },
    {
      label: "repository-ready intent blocks same slug",
      state: "repository-ready" as const,
      params: { projectID: "proj-2", setupID: "setup-2", slug: "my-app", key: null },
      expected: true,
    },
    {
      label: "uncertain intent blocks same slug",
      state: "uncertain" as const,
      params: { projectID: "proj-2", setupID: "setup-2", slug: "my-app", key: null },
      expected: true,
    },
    {
      label: "committed intent blocks same slug",
      state: "committed" as const,
      params: { projectID: "proj-2", setupID: "setup-2", slug: "my-app", key: null },
      expected: true,
    },
    {
      label: "active intent with distinct slug and IDs does not conflict",
      state: "create-intended" as const,
      params: { projectID: "proj-2", setupID: "setup-2", slug: "other-app", key: null },
      expected: false,
    },
  ])("$label", ({ state, params, expected }) => {
    expect(hasPendingIntentConflict([existingIntent(state)], params)).toBe(expected);
  });
});
