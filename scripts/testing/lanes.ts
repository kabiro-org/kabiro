import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { basename, resolve } from "node:path";
import { runProcess } from "../owned-client-process";

const set = (s: string) => new Set(s.split(" "));
const nativeIntegrationExceptions = set(
  "build-browser native-enterprise-identity native-skill-loading openbao substrate-coding-stop",
);
const selfContainedIntegrationExceptions = set(
  "attachments-store.test.ts backup-runner.native.test.ts browser-tools-package.native.test.ts conversation-persistence.test.ts native-project-entry.test.ts openbao.test.ts substrate-adapter.native.test.ts substrate-workspaces.test.ts workspace-commands.test.ts",
);
const serverFunctionDatabaseExceptions = new Set(["server-function-authority.test.ts"]);
const noSharedDatabaseExceptions = set(
  "runtime-declared-apps.test.ts substrate-coding-stop.test.ts substrate-isolated.test.ts substrate-verification.test.ts",
);
const noApplicationBuildExceptions = set(
  "agent-turn-store.test.ts inbox.test.ts mcp-library.test.ts project-registration-authority.test.ts substrate-browser.test.ts substrate-factory-e2e.test.ts usage-policy.test.ts",
);
export const heavyUnitFiles = set(
  "scripts/kubernetes/backup.test.ts scripts/kubernetes/connect.test.ts scripts/testing/lanes.test.ts scripts/kubernetes/chart.test.ts",
);

export const laneExceptionSets = [
  { name: "nativeIntegrationExceptions", suffix: ".test.ts", entries: nativeIntegrationExceptions },
  {
    name: "selfContainedIntegrationExceptions",
    suffix: "",
    entries: selfContainedIntegrationExceptions,
  },
  {
    name: "serverFunctionDatabaseExceptions",
    suffix: "",
    entries: serverFunctionDatabaseExceptions,
  },
  { name: "noSharedDatabaseExceptions", suffix: "", entries: noSharedDatabaseExceptions },
  { name: "noApplicationBuildExceptions", suffix: "", entries: noApplicationBuildExceptions },
] as const;

const isSelfContained = (name: string) =>
  name.endsWith("-baseline.test.ts") || selfContainedIntegrationExceptions.has(name);

export function controllerNeedsDatabase(path: string) {
  const name = basename(path);
  return (
    !isSelfContained(name) &&
    !(name.startsWith("server-function-") && !serverFunctionDatabaseExceptions.has(name)) &&
    !name.startsWith("substrate-adapter") &&
    !name.startsWith("substrate-workspace") &&
    !noSharedDatabaseExceptions.has(name)
  );
}

export function integrationNeedsApplicationBuild(path: string) {
  const name = basename(path);
  return !isSelfContained(name) && !noApplicationBuildExceptions.has(name);
}

export function integrationLane(path: string) {
  const name = basename(path).replace(/\.test\.ts$/, "");
  return name.endsWith(".native") ||
    name.startsWith("opencode-") ||
    nativeIntegrationExceptions.has(name)
    ? "native"
    : "controllers";
}

export function laneSelections(requested: string[]) {
  const flags = requested.filter((a) => a.startsWith("--shard="));
  if (flags.length > 1) throw new Error("Select one test shard");
  for (const flag of flags) {
    const m = /^--shard=([1-9]\d*)\/([1-9]\d*)$/.exec(flag);
    if (
      !m ||
      !Number.isSafeInteger(Number(m[1])) ||
      !Number.isSafeInteger(Number(m[2])) ||
      Number(m[1]) > Number(m[2])
    )
      throw new Error("Use --shard=INDEX/TOTAL with 1 <= INDEX <= TOTAL");
  }
  return {
    flags,
    filters: requested.filter((s) => s !== "--list" && !s.startsWith("--shard=")),
  };
}

export function resolveControllerWorkerCount(
  fileCount: number,
  env: Record<string, string | undefined> = process.env,
  parallelism = availableParallelism(),
): number {
  if (fileCount <= 1) return 1;
  const configured = env["KABIRO_CONTROLLER_WORKERS"]?.trim();
  if (configured) {
    const parsed = Number(configured);
    if (!/^[1-9]\d*$/.test(configured) || !Number.isSafeInteger(parsed))
      throw new Error("KABIRO_CONTROLLER_WORKERS must be a positive integer");
    return Math.min(parsed, fileCount);
  }
  return Math.min(Math.min(4, Math.max(2, Math.floor(parallelism / 2))), fileCount);
}

export function planControllerBatches(selected: readonly string[], batchSize = 6): string[][] {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1)
    throw new Error("Controller batch size must be a positive integer");
  const [baseline, heavy, regular]: [string[], string[], string[]] = [[], [], []];
  for (const p of [...selected].sort()) {
    const n = basename(p);
    if (n.endsWith("-baseline.test.ts")) baseline.push(p);
    else if (isSelfContained(n) || n.startsWith("substrate-")) heavy.push(p);
    else regular.push(p);
  }
  const batches = [...baseline, ...heavy].map((f) => [f]);
  for (let i = 0; i < regular.length; i += batchSize) batches.push(regular.slice(i, i + batchSize));
  return batches;
}

export const controllerBatchTimeoutMS = (fileCount: number) =>
  Math.max(180_000, Math.max(1, Math.floor(fileCount)) * 45_000);

function resolveBunExecutable(env: Record<string, string | undefined>): string {
  const res = Bun.spawnSync(["mise", "which", "bun"], { env });
  const out = res.stdout.toString().trim();
  return res.exitCode === 0 && out ? out : process.execPath;
}

async function runProcessWithTimeout(
  command: string[],
  opts: {
    env: Record<string, string | undefined>;
    signal: AbortSignal;
    timeoutMS: number;
    label: string;
  },
) {
  const ctrl = new AbortController();
  let timedOut = false;
  const onAbort = () => {
    if (!ctrl.signal.aborted) ctrl.abort(opts.signal.reason);
  };
  if (opts.signal.aborted) onAbort();
  else opts.signal.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    if (!ctrl.signal.aborted)
      ctrl.abort(new Error(`${opts.label} timed out after ${opts.timeoutMS}ms`));
  }, opts.timeoutMS);
  try {
    return {
      ...(await runProcess(command, {
        env: opts.env,
        signal: ctrl.signal,
        output: "pipe",
        allowFailure: true,
      })),
      timedOut: false,
    };
  } catch (cause) {
    if (timedOut && !opts.signal.aborted)
      return {
        stdout: "",
        stderr: `${opts.label} timed out after ${Math.round(opts.timeoutMS / 1000)}s\n`,
        code: 124,
        timedOut: true,
      };
    throw cause;
  } finally {
    clearTimeout(timer);
    opts.signal.removeEventListener("abort", onAbort);
  }
}

async function runParallelLane(
  lane: "unit" | "controllers",
  selected: string[],
  env: Record<string, string | undefined>,
  signal: AbortSignal,
): Promise<number> {
  const bun = resolveBunExecutable(env);
  let jobs: string[][];
  let workerCount: number;
  if (lane === "unit") {
    const solo = [...selected]
      .sort()
      .filter((p) => heavyUnitFiles.has(p))
      .map((p) => resolve(p));
    const batch = [...selected]
      .sort()
      .filter((p) => !heavyUnitFiles.has(p))
      .map((p) => resolve(p));
    jobs = solo.map((f) => [f]);
    for (let i = 0; i < batch.length; i += 48) jobs.push(batch.slice(i, i + 48));
    workerCount = Math.min(4, Math.max(2, Math.floor(availableParallelism() / 2)), selected.length);
  } else {
    jobs = planControllerBatches(selected);
    workerCount = Math.min(resolveControllerWorkerCount(selected.length, env), jobs.length);
  }
  const retries = lane === "controllers" ? env["KABIRO_CONTROLLER_RETRIES"] : undefined;
  const startedAt = performance.now();
  let [nextJob, completed] = [0, 0];
  const failures: Array<{ files: string[]; stdout: string; stderr: string; code: number }> = [];

  const settled = await Promise.allSettled(
    Array.from({ length: workerCount }, async () => {
      while (!signal.aborted) {
        const files = jobs[nextJob++];
        if (!files) return;
        const t0 = performance.now();
        const names = files.map((f) => basename(f)).join(", ");
        const cmd = [
          bun,
          "--no-env-file",
          "test",
          ...files.map((f) => resolve(f)),
          "--timeout",
          lane === "unit" ? "10000" : "60000",
          ...(retries ? ["--retry", retries] : []),
        ];
        const res =
          lane === "unit"
            ? {
                ...(await runProcess(cmd, { env, signal, output: "pipe", allowFailure: true })),
                timedOut: false,
              }
            : await runProcessWithTimeout(cmd, {
                env,
                signal,
                timeoutMS: controllerBatchTimeoutMS(files.length),
                label: `[controllers] batch (${names})`,
              });
        completed += 1;
        if (lane === "controllers") {
          const verdict = res.code === 0 ? "PASS" : res.timedOut ? "TIMEOUT" : "FAIL";
          console.log(
            `[controllers] ${completed}/${jobs.length} ${verdict} (${((performance.now() - t0) / 1000).toFixed(1)}s): ${names}`,
          );
        }
        if (res.code !== 0) failures.push({ files, ...res });
      }
    }),
  );
  signal.throwIfAborted();
  const rejected = settled.find((r) => r.status === "rejected");
  if (rejected?.status === "rejected") throw rejected.reason;
  for (const f of failures) {
    if (lane === "controllers")
      process.stderr.write(
        `\n[controllers] FAILED batch (${f.files.map((p) => basename(p)).join(", ")})\n`,
      );
    if (f.stdout) process.stdout.write(f.stdout);
    if (f.stderr) process.stderr.write(f.stderr);
  }
  console.log(
    `[${lane}] ${selected.length} files across ${workerCount} parallel workers in ${((performance.now() - startedAt) / 1000).toFixed(2)}s (${failures.length === 0 ? "PASS" : `${failures.length} batch(es) failed`})`,
  );
  return failures.length === 0 ? 0 : (failures[0]?.code ?? 1);
}

if (import.meta.main) {
  const [lane = "unit", ...requested] = process.argv.slice(2);
  if (!["unit", "controllers", "native"].includes(lane)) throw new Error("Unknown test lane");
  const roots =
    lane === "unit"
      ? ["apps/kabiro/src", "packages", "scripts", "test/support"]
      : ["test/integration"];
  const paths: string[] = [];
  for (const r of roots)
    for await (const p of new Bun.Glob("**/*.test.ts").scan(r)) {
      const full = `${r}/${p}`;
      if (lane === "unit" || integrationLane(full) === lane) paths.push(full);
    }
  const { filters, flags } = laneSelections(requested);
  const unmatched = filters.filter((s) => !paths.some((p) => p.includes(s)));
  if (unmatched.length)
    throw new Error(`No tests matched filter(s) in ${lane}: ${unmatched.join(", ")}`);
  const selected = filters.length ? paths.filter((p) => filters.some((s) => p.includes(s))) : paths;
  if (!selected.length) throw new Error("No tests selected in this lane");
  if (requested.includes("--list")) {
    for (const p of selected.sort()) console.log(p);
  } else {
    const prereqs = await import("./test-prerequisites");
    const env = prereqs.verificationEnvironment(process.env);
    const cancellation = new AbortController();
    let interrupted: number | undefined;
    const interrupt = (sig: "SIGINT" | "SIGTERM") => {
      interrupted ??= sig === "SIGINT" ? 130 : 143;
      process.exitCode = interrupted;
      if (!cancellation.signal.aborted) cancellation.abort(sig);
    };
    const [onInt, onTerm] = [() => interrupt("SIGINT"), () => interrupt("SIGTERM")];
    process.on("SIGINT", onInt);
    process.on("SIGTERM", onTerm);
    let buildDir: string | undefined;
    let owned:
      | Awaited<
          ReturnType<typeof import("../../test/fixtures/postgres-server").ownedPostgresServer>
        >
      | undefined;
    try {
      await prereqs.prepareTestPrerequisites(selected, env, cancellation.signal);
      cancellation.signal.throwIfAborted();
      if (lane !== "unit" && selected.some(integrationNeedsApplicationBuild)) {
        const parent = resolve(".kabiro/test-results/application-builds");
        await mkdir(parent, { recursive: true });
        cancellation.signal.throwIfAborted();
        buildDir = await mkdtemp(resolve(parent, "lane-"));
        env["KABIRO_BUILD_DIRECTORY"] = buildDir;
        const build = await runProcess([process.execPath, "--no-env-file", "run", "kabiro:build"], {
          env: prereqs.productionBuildEnvironment(env),
          signal: cancellation.signal,
          output: "inherit",
          allowFailure: true,
        });
        if (build.code !== 0) throw new Error("Kabiro test application build failed");
      }
      cancellation.signal.throwIfAborted();
      if (lane !== "unit" && selected.some(controllerNeedsDatabase)) {
        const postgres = await import("../../test/fixtures/postgres-server");
        cancellation.signal.throwIfAborted();
        owned = await postgres.ownedPostgresServer();
      }
      cancellation.signal.throwIfAborted();
      if (owned) env["KABIRO_TEST_POSTGRES"] = JSON.stringify(owned.identity);
      else delete env["KABIRO_TEST_POSTGRES"];
      if (
        (lane === "unit" && flags.length === 0 && selected.length > 16) ||
        (lane === "controllers" && flags.length === 0 && selected.length > 8)
      ) {
        process.exitCode = await runParallelLane(lane, selected, env, cancellation.signal);
      } else {
        const child = await runProcess(
          [
            "mise",
            "exec",
            "--",
            "bun",
            "--no-env-file",
            "test",
            ...selected.map((p) => resolve(p)),
            "--timeout",
            lane === "unit" ? "10000" : "60000",
            ...flags,
            ...(lane === "controllers" && env["KABIRO_CONTROLLER_RETRIES"]
              ? ["--retry", env["KABIRO_CONTROLLER_RETRIES"]]
              : []),
          ],
          { env, signal: cancellation.signal, output: "inherit", allowFailure: true },
        );
        process.exitCode = child.code;
      }
    } catch (cause) {
      if (!cancellation.signal.aborted || cause !== cancellation.signal.reason) throw cause;
    } finally {
      try {
        try {
          await owned?.dispose();
        } finally {
          if (buildDir) await rm(buildDir, { recursive: true, force: true });
        }
      } finally {
        if (interrupted !== undefined) process.exitCode = interrupted;
        process.off("SIGINT", onInt);
        process.off("SIGTERM", onTerm);
      }
    }
  }
}
