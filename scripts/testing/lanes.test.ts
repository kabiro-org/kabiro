import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { access, chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import playwright from "../../playwright.config";
import {
  browserLane,
  controllerBatchTimeoutMS,
  controllerNeedsDatabase,
  integrationLane,
  integrationNeedsApplicationBuild,
  laneSelections,
  planControllerBatches,
  resolveControllerWorkerCount,
} from "./lanes";

const intPath = (name: string) => `test/integration/${name}.test.ts`;

async function laneFixture(phase: string) {
  const root = resolve(import.meta.dirname, "../..");
  const parent = resolve(root, ".kabiro/test-results");
  await mkdir(parent, { recursive: true });
  const dir = await mkdtemp(resolve(parent, "lane-cancellation-"));
  for (const d of "scripts/testing test/integration test/fixtures bin templates/starter-app/.kabiro".split(
    " ",
  ))
    await mkdir(resolve(dir, d), { recursive: true });
  for (const p of [
    "scripts/testing/lanes.ts",
    "scripts/testing/test-prerequisites.ts",
    "scripts/owned-client-process.ts",
  ])
    await writeFile(resolve(dir, p), await readFile(resolve(root, p)));
  await writeFile(resolve(dir, "test/integration/starter.test.ts"), "");
  for (const p of ["package.json", "package-lock.json"])
    await writeFile(resolve(dir, "templates/starter-app", p), "{}");
  await writeFile(resolve(dir, "templates/starter-app/.kabiro/repair-framework-export.mjs"), "");
  await writeFile(
    resolve(dir, "package.json"),
    JSON.stringify({ scripts: { "kabiro:build": "node fixture-process.mjs build" } }),
  );
  await writeFile(
    resolve(dir, "test/fixtures/postgres-server.ts"),
    `import { writeFile, rm } from "node:fs/promises";
const d = process.env["FIXTURE_DIRECTORY"];
export async function ownedPostgresServer() {
  await writeFile(d + "/database", "owned");
  if (process.env["FIXTURE_FAIL"] === "database") throw new Error("Database create outcome unknown");
  if (process.env["FIXTURE_PHASE"] === "database") {
    const settled = new Promise(r => { const s = () => setTimeout(r, 50); process.once("SIGINT", s); process.once("SIGTERM", s); });
    await writeFile(d + "/ready.json", JSON.stringify({ pid: process.pid }));
    await settled;
  }
  return { identity: { owner: "fixture", url: "unused" }, async dispose() {
    if (process.env["FIXTURE_FAIL"] === "cleanup") throw new Error("Database cleanup outcome unknown");
    await rm(d + "/database");
    await writeFile(d + "/disposed", "owned database disposed");
  }};
}`,
  );
  await writeFile(
    resolve(dir, "fixture-process.mjs"),
    `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
const d = process.env.FIXTURE_DIRECTORY, phase = process.argv[2];
await writeFile(d + "/" + phase + "-started", "started");
if (phase === "build") { await mkdir(process.env.KABIRO_BUILD_DIRECTORY, { recursive: true }); await writeFile(process.env.KABIRO_BUILD_DIRECTORY + "/partial", "owned build"); }
if (process.env.FIXTURE_FAIL === phase) process.exit(7);
if (phase !== process.env.FIXTURE_PHASE) process.exit(0);
const grandchild = spawn("node", ["--input-type=module", "--eval", \`
  import { writeFileSync } from "node:fs";
  for (const s of ["SIGINT", "SIGTERM"]) process.on(s, () => writeFileSync(process.env.FIXTURE_DIRECTORY + "/grandchild-signal", s));
  writeFileSync(process.env.FIXTURE_DIRECTORY + "/grandchild.json", JSON.stringify({pid: process.pid}));
  setInterval(() => {}, 1000);
\`], { stdio: "inherit" });
while (true) { try { await readFile(d + "/grandchild.json"); break; } catch {} await new Promise(r => setTimeout(r, 10)); }
for (const s of ["SIGINT", "SIGTERM"]) process.on(s, () => { writeFileSync(d + "/child-signal", s); process.exit(0); });
await writeFile(d + "/ready.json", JSON.stringify({ pid: process.pid, grandchild: grandchild.pid }));
setInterval(() => {}, 1000);
`,
  );
  for (const [name, stage] of [
    ["mise", "runner"],
    ["npm", "prerequisite"],
  ] as const) {
    const p = resolve(dir, "bin", name);
    await writeFile(
      p,
      `#!/bin/sh\nexec node ${JSON.stringify(resolve(dir, "fixture-process.mjs"))} ${stage}\n`,
    );
    await chmod(p, 0o755);
  }
  return { directory: dir, phase };
}

test.each(["success", "runner", "build", "database", "cleanup"] as const)(
  "lane %s preserves verdict and never adopts an uncertain database",
  async (outcome) => {
    const { directory: dir } = await laneFixture("none");
    const retained = resolve(dir, ".kabiro/test-results/application-builds/retained");
    await mkdir(retained, { recursive: true });
    await writeFile(resolve(retained, "sentinel"), "other owner's build");
    const child = Bun.spawn(
      [process.execPath, "--no-env-file", "scripts/testing/lanes.ts", "controllers"],
      {
        cwd: dir,
        env: {
          ...process.env,
          PATH: `${resolve(dir, "bin")}:${process.env["PATH"]}`,
          FIXTURE_DIRECTORY: dir,
          FIXTURE_PHASE: "none",
          FIXTURE_FAIL: outcome,
          KABIRO_BUILD_DIRECTORY: retained,
          KABIRO_TEST_POSTGRES: "unrelated identity",
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    try {
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect(code, stdout + stderr).toBe(outcome === "success" ? 0 : outcome === "runner" ? 7 : 1);
      expect(await readFile(resolve(retained, "sentinel"), "utf8")).toBe("other owner's build");
      expect(await readdir(resolve(dir, ".kabiro/test-results/application-builds"))).toEqual([
        "retained",
      ]);
      if (outcome === "database" || outcome === "cleanup") {
        expect(stderr).toContain(
          `Database ${outcome === "database" ? "create" : "cleanup"} outcome unknown`,
        );
        expect(await readFile(resolve(dir, "database"), "utf8")).toBe("owned");
        await expect(access(resolve(dir, "disposed"))).rejects.toMatchObject({ code: "ENOENT" });
      } else if (outcome !== "build") {
        expect(await readFile(resolve(dir, "disposed"), "utf8")).toBe("owned database disposed");
      }
      if (outcome === "build" || outcome === "database")
        await expect(access(resolve(dir, "runner-started"))).rejects.toMatchObject({
          code: "ENOENT",
        });
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
      await child.exited;
      await rm(dir, { recursive: true, force: true });
    }
  },
);

async function eventually<T>(read: () => Promise<T>, timeout = 4000): Promise<T> {
  const deadline = Date.now() + timeout;
  while (true) {
    try {
      return await read();
    } catch (cause) {
      if (Date.now() >= deadline) throw cause;
      await Bun.sleep(20);
    }
  }
}

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== "ESRCH") throw cause;
    return false;
  }
}

const sigCases = (["prerequisite", "build", "database", "runner"] as const).flatMap((p) =>
  (["SIGINT", "SIGTERM"] as const).map((s) => [p, s] as const),
);

test.each(sigCases)(
  "lane %s on %s reaps its tree, stops admissions and cleans owned output",
  async (phase, signal) => {
    const { directory: dir } = await laneFixture(phase);
    const child = spawn(
      process.execPath,
      ["--no-env-file", "scripts/testing/lanes.ts", "controllers"],
      {
        cwd: dir,
        env: {
          ...process.env,
          PATH: `${resolve(dir, "bin")}:${process.env["PATH"]}`,
          FIXTURE_DIRECTORY: dir,
          FIXTURE_PHASE: phase,
        },
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let output = "";
    child.stdout?.on("data", (c) => {
      output += c;
    });
    child.stderr?.on("data", (c) => {
      output += c;
    });
    const exited = new Promise<number | null>((ok, fail) => {
      child.once("error", fail);
      child.once("exit", ok);
    });
    let ready: { pid: number; grandchild?: number } | undefined;
    try {
      ready = await eventually(async () =>
        JSON.parse(await readFile(resolve(dir, "ready.json"), "utf8")),
      );
      child.kill(signal);
      const code = await Promise.race([
        exited,
        Bun.sleep(4000).then(() => {
          throw new Error(`Lane hung after ${signal}: ${output}`);
        }),
      ]);
      if (ready?.grandchild) {
        const pid = ready.grandchild;
        await eventually(async () => expect(alive(pid)).toBe(false), 1500);
        expect(await readFile(resolve(dir, "grandchild-signal"), "utf8")).toBe(signal);
        expect(await readFile(resolve(dir, "child-signal"), "utf8")).toBe(signal);
      }
      expect(code, output).toBe(signal === "SIGINT" ? 130 : 143);
      if (phase !== "runner")
        await expect(access(resolve(dir, "runner-started"))).rejects.toMatchObject({
          code: "ENOENT",
        });
      if (phase === "database" || phase === "runner") {
        expect(await readFile(resolve(dir, "disposed"), "utf8")).toBe("owned database disposed");
        await expect(access(resolve(dir, "database"))).rejects.toMatchObject({ code: "ENOENT" });
      }
      expect(
        await readdir(resolve(dir, ".kabiro/test-results/application-builds")).catch(() => []),
      ).toEqual([]);
    } finally {
      for (const pid of [ready?.grandchild, ready?.pid, child.pid])
        if (pid && alive(pid)) process.kill(pid, "SIGKILL");
      await exited;
      await rm(dir, { recursive: true, force: true });
    }
  },
  12_000,
);

test("lane classification, database/build requirements, sharding, workers, batching, and timeouts", () => {
  const laneMap: Array<[string, "native" | "controllers" | "live", boolean?, boolean?]> = [
    ["backup-runner.native", "native", false, false],
    ["project-environment", "controllers"],
    ["native-skill-loading", "native"],
    ["substrate-adapter.native", "native", false, false],
    ["substrate-workspaces.native", "native", false, true],
    ["developer-ide-kubernetes.native", "native", false],
    ["substrate-workspaces", "controllers", false, false],
    ["substrate-verification", "controllers", false],
    ["substrate-source", "controllers", false, false],
    ["substrate-adapter", "controllers", false],
    ["project-environments.live", "live"],
    ["openbao", "native", false, false],
    ["candidate-review-delivery", "controllers"],
    ["candidate-review", "controllers"],
    ["review-recording", "controllers"],
    ["session-archive-store", "controllers"],
    ["substrate-browser", "controllers", true, false],
    ["runtime-app-origins", "controllers", false],
    ["runtime-declared-apps", "controllers", false],
    ["verification-cancellation", "controllers", false],
    ["usage-cleanup", "controllers", false],
    ["example-feature.native", "native"],
    ["example-feature.native.live", "live"],
  ];
  for (const [name, lane, db, build] of laneMap) {
    const p = intPath(name);
    expect(integrationLane(p), name).toBe(lane);
    if (db !== undefined) expect(controllerNeedsDatabase(p), name).toBe(db);
    if (build !== undefined) expect(integrationNeedsApplicationBuild(p), name).toBe(build);
  }
  expect(browserLane("skill-settings.spec.ts")).toBe("ui");
  expect(() => browserLane("unclassified.live.spec.ts")).toThrow("Unclassified");
  expect([intPath("substrate-adapter.native")].some(integrationNeedsApplicationBuild)).toBe(false);
  expect(
    [intPath("substrate-adapter.native"), intPath("substrate-workspaces.native")].some(
      integrationNeedsApplicationBuild,
    ),
  ).toBe(true);

  const filter = playwright.grepInvert;
  expect(filter).toBeInstanceOf(RegExp);
  expect((filter as RegExp).test("ticket journey real Luna @paid")).toBe(true);
  expect((filter as RegExp).test("ticket journey personal rich draft")).toBe(false);

  const noDbNames = (
    "attachments-store conversation-persistence review-media native-project-releases schema-baseline " +
    "postgres-baseline source-startup native-project-entry substrate-source-seed server-function-knowledge " +
    "server-function-workspaces server-function-attachments server-function-writer-review " +
    "server-function-mcp-inputs server-function-setup server-function-skills server-function-settings " +
    "server-function-access example-baseline substrate-source-example server-function-example"
  ).split(" ");
  for (const n of noDbNames) expect(controllerNeedsDatabase(intPath(n)), n).toBe(false);
  for (const n of "server-functions bootstrap project-setup-observation project-registration-authority server-function-mcp-authority".split(
    " ",
  ))
    expect(controllerNeedsDatabase(intPath(n)), n).toBe(true);

  const noBuildNames = (
    "attachments-store conversation-persistence review-media schema-baseline postgres-baseline source-startup " +
    "substrate-source-seed project-registration-authority example-baseline substrate-source-example " +
    "project-release-store mcp-library mcp-oauth mcp-cancellation agent-read agent-turn-store " +
    "retained-stop-maintenance inbox usage-journal usage-policy coding-budget workspace-sharing " +
    "workspace-commands workspace-container-files substrate-source-access developer-ide"
  ).split(" ");
  for (const n of noBuildNames) expect(integrationNeedsApplicationBuild(intPath(n)), n).toBe(false);
  for (const n of ["server-function-runtime", "server-function-example"])
    expect(integrationNeedsApplicationBuild(intPath(n)), n).toBe(true);

  // Sharding.
  expect(laneSelections(["test/integration/change-agent-turns.test.ts", "--shard=1/2"])).toEqual({
    filters: ["test/integration/change-agent-turns.test.ts"],
    flags: ["--shard=1/2"],
  });
  expect(laneSelections(["--shard=2/2", "--list"])).toEqual({
    filters: [],
    flags: ["--shard=2/2"],
  });
  for (const args of [
    ["--shard=0/2"],
    ["--shard=3/2"],
    ["--shard=1/0"],
    ["--shard=one/two"],
    ["--shard=1/9007199254740992"],
    ["--shard=1/2", "--shard=2/2"],
  ])
    expect(() => laneSelections(args)).toThrow();

  // Workers.
  const workerCases: Array<[number, Record<string, string>, number, number]> = [
    [20, {}, 2, 2],
    [20, {}, 4, 2],
    [20, {}, 6, 3],
    [165, {}, 16, 4],
    [3, {}, 16, 3],
    [1, { KABIRO_CONTROLLER_WORKERS: "4" }, 16, 1],
    [20, { KABIRO_CONTROLLER_WORKERS: "3" }, 16, 3],
    [20, { KABIRO_CONTROLLER_WORKERS: "1" }, 16, 1],
    [5, { KABIRO_CONTROLLER_WORKERS: "8" }, 16, 5],
  ];
  for (const [fc, env, par, exp] of workerCases)
    expect(resolveControllerWorkerCount(fc, env, par)).toBe(exp);
  for (const v of ["0", "-2", "four", "2.5"])
    expect(() => resolveControllerWorkerCount(20, { KABIRO_CONTROLLER_WORKERS: v }, 8)).toThrow(
      "KABIRO_CONTROLLER_WORKERS must be a positive integer",
    );

  // Batches & timeouts.
  expect(
    planControllerBatches(
      "epics schema-baseline attachments substrate-workspaces postgres-baseline bootstrap conversation-persistence inbox substrate-factory-e2e"
        .split(" ")
        .map(intPath),
      2,
    ),
  ).toEqual(
    [
      ["postgres-baseline"],
      ["schema-baseline"],
      ["conversation-persistence"],
      ["substrate-factory-e2e"],
      ["substrate-workspaces"],
      ["attachments", "bootstrap"],
      ["epics", "inbox"],
    ].map((b) => b.map(intPath)),
  );
  expect(planControllerBatches("g b a f e d c".split(" ").map(intPath))).toEqual([
    "a b c d e f".split(" ").map(intPath),
    [intPath("g")],
  ]);
  for (const bs of [0, -1, 1.5])
    expect(() => planControllerBatches([intPath("a")], bs)).toThrow(
      "Controller batch size must be a positive integer",
    );
  for (const [fc, ms] of [
    [1, 180_000],
    [4, 180_000],
    [5, 225_000],
    [6, 270_000],
    [8, 360_000],
    [0, 180_000],
  ] as const)
    expect(controllerBatchTimeoutMS(fc)).toBe(ms);
});
