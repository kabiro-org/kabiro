import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { basename, resolve } from "node:path";
import { runProcess, withSignalCancellation } from "../owned-client-process";

const set = (s: string) => new Set(s.split(" "));
const selfContained = set(
  "native-project-entry.test.ts substrate-adapter.native.test.ts substrate-workspaces.test.ts workspace-commands.test.ts",
);
const noSharedDb = set(
  "runtime-declared-apps.test.ts substrate-isolated.test.ts substrate-verification.test.ts",
);
const noAppBuild = set(
  "inbox.test.ts mcp-library.test.ts substrate-browser.test.ts usage-policy.test.ts",
);
export const heavyUnitFiles = set("scripts/kubernetes/chart.test.ts");
export const laneExceptionSets = [
  { name: "selfContainedIntegrationExceptions", suffix: "", entries: selfContained },
  { name: "noSharedDatabaseExceptions", suffix: "", entries: noSharedDb },
  { name: "noApplicationBuildExceptions", suffix: "", entries: noAppBuild },
] as const;

const isSelfContained = (n: string) => n.endsWith("-baseline.test.ts") || selfContained.has(n);
const needsDb = (p: string) => {
  const n = basename(p);
  return (
    !isSelfContained(n) &&
    !/^(?:server-function-|substrate-adapter|substrate-workspace)/.test(n) &&
    !noSharedDb.has(n)
  );
};
const needsBuild = (p: string) => !isSelfContained(basename(p)) && !noAppBuild.has(basename(p));

function parseArgs(args: string[]) {
  const flags = args.filter((a) => a.startsWith("--shard="));
  if (flags.length > 1) throw new Error("Select one test shard");
  for (const f of flags) {
    const m = /^--shard=([1-9]\d*)\/([1-9]\d*)$/.exec(f);
    if (
      !m ||
      !Number.isSafeInteger(Number(m[1])) ||
      !Number.isSafeInteger(Number(m[2])) ||
      Number(m[1]) > Number(m[2])
    )
      throw new Error("Use --shard=INDEX/TOTAL with 1 <= INDEX <= TOTAL");
  }
  return { flags, filters: args.filter((s) => s !== "--list" && !s.startsWith("--shard=")) };
}

function planBatches(lane: "unit" | "controllers", selected: readonly string[]): string[][] {
  const sorted = [...selected].sort();
  if (lane === "unit") {
    const jobs = sorted.filter((p) => heavyUnitFiles.has(p)).map((p) => [resolve(p)]);
    const rest = sorted.filter((p) => !heavyUnitFiles.has(p)).map((p) => resolve(p));
    for (let i = 0; i < rest.length; i += 48) jobs.push(rest.slice(i, i + 48));
    return jobs;
  }
  const [base, heavy, reg]: [string[], string[], string[]] = [[], [], []];
  for (const p of sorted) {
    const n = basename(p);
    (n.endsWith("-baseline.test.ts")
      ? base
      : isSelfContained(n) || n.startsWith("substrate-")
        ? heavy
        : reg
    ).push(p);
  }
  const jobs = [...base, ...heavy].map((f) => [f]);
  for (let i = 0; i < reg.length; i += 6) jobs.push(reg.slice(i, i + 6));
  return jobs;
}

async function runParallel(
  lane: "unit" | "controllers",
  selected: string[],
  env: Record<string, string | undefined>,
  signal: AbortSignal,
) {
  const which = Bun.spawnSync(["mise", "which", "bun"], { env });
  const bun =
    which.exitCode === 0 && which.stdout.toString().trim()
      ? which.stdout.toString().trim()
      : process.execPath;
  const jobs = planBatches(lane, selected);
  const rawW = lane === "controllers" ? env["KABIRO_CONTROLLER_WORKERS"]?.trim() : undefined;
  if (rawW && (!/^[1-9]\d*$/.test(rawW) || !Number.isSafeInteger(Number(rawW))))
    throw new Error("KABIRO_CONTROLLER_WORKERS must be a positive integer");
  const maxW = rawW
    ? Number(rawW)
    : Math.min(4, Math.max(2, Math.floor(availableParallelism() / 2)));
  const workers = Math.min(maxW, selected.length, jobs.length);
  const retries = lane === "controllers" ? env["KABIRO_CONTROLLER_RETRIES"] : undefined;
  const tStart = performance.now();
  let [next, done] = [0, 0];
  const failures: Array<{ files: string[]; stdout: string; stderr: string; code: number }> = [];

  const settled = await Promise.allSettled(
    Array.from({ length: workers }, async () => {
      while (!signal.aborted) {
        const files = jobs[next++];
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
        const timeoutMS =
          lane === "controllers" ? Math.max(180_000, files.length * 45_000) : undefined;
        const sig = timeoutMS ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMS)]) : signal;
        let res: { stdout: string; stderr: string; code: number; timedOut: boolean };
        try {
          res = {
            ...(await runProcess(cmd, { env, signal: sig, output: "pipe", allowFailure: true })),
            timedOut: false,
          };
        } catch (e) {
          if (timeoutMS && sig.aborted && !signal.aborted)
            res = {
              stdout: "",
              stderr: `[controllers] batch (${names}) timed out after ${Math.round(timeoutMS / 1000)}s\n`,
              code: 124,
              timedOut: true,
            };
          else throw e;
        }
        done++;
        if (lane === "controllers")
          console.log(
            `[controllers] ${done}/${jobs.length} ${res.code === 0 ? "PASS" : res.timedOut ? "TIMEOUT" : "FAIL"} (${((performance.now() - t0) / 1000).toFixed(1)}s): ${names}`,
          );
        if (res.code !== 0) failures.push({ files, ...res });
      }
    }),
  );
  signal.throwIfAborted();
  const rej = settled.find((r) => r.status === "rejected");
  if (rej?.status === "rejected") throw rej.reason;
  for (const f of failures) {
    if (lane === "controllers")
      process.stderr.write(
        `\n[controllers] FAILED batch (${f.files.map((p) => basename(p)).join(", ")})\n`,
      );
    if (f.stdout) process.stdout.write(f.stdout);
    if (f.stderr) process.stderr.write(f.stderr);
  }
  console.log(
    `[${lane}] ${selected.length} files across ${workers} parallel workers in ${((performance.now() - tStart) / 1000).toFixed(2)}s (${failures.length ? `${failures.length} batch(es) failed` : "PASS"})`,
  );
  return failures.length ? (failures[0]?.code ?? 1) : 0;
}

if (import.meta.main) {
  const [lane = "unit", ...requested] = process.argv.slice(2);
  if (!["unit", "controllers", "native"].includes(lane)) throw new Error("Unknown test lane");
  const roots =
    lane === "unit"
      ? ["apps/kabiro/src", "packages", "scripts", "deploy/theia-ide/test"]
      : ["test/integration"];
  const paths: string[] = [];
  for (const r of roots)
    for await (const p of new Bun.Glob("**/*.test.ts").scan(r)) {
      const full = `${r}/${p}`;
      if (
        lane === "unit" ||
        (basename(full).endsWith(".native.test.ts") ? "native" : "controllers") === lane
      )
        paths.push(full);
    }
  const { filters, flags } = parseArgs(requested);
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
    await withSignalCancellation(async (signal) => {
      let buildDir: string | undefined;
      let owned:
        | Awaited<
            ReturnType<typeof import("../../test/fixtures/postgres-server").ownedPostgresServer>
          >
        | undefined;
      try {
        await prereqs.prepareTestPrerequisites(selected, env, signal);
        signal.throwIfAborted();
        if (lane !== "unit" && selected.some(needsBuild)) {
          const parent = resolve(".kabiro/test-results/application-builds");
          await mkdir(parent, { recursive: true });
          buildDir = await mkdtemp(resolve(parent, "lane-"));
          env["KABIRO_BUILD_DIRECTORY"] = buildDir;
          const b = await runProcess([process.execPath, "--no-env-file", "run", "build"], {
            env: prereqs.productionBuildEnvironment(env),
            signal,
            output: "inherit",
            allowFailure: true,
          });
          if (b.code !== 0) throw new Error("Kabiro test application build failed");
        }
        signal.throwIfAborted();
        if (lane !== "unit" && selected.some(needsDb))
          owned = await (await import("../../test/fixtures/postgres-server")).ownedPostgresServer();
        signal.throwIfAborted();
        if (owned) env["KABIRO_TEST_POSTGRES"] = JSON.stringify(owned.identity);
        else delete env["KABIRO_TEST_POSTGRES"];
        if (
          (lane === "unit" && !flags.length && selected.length > 16) ||
          (lane === "controllers" && !flags.length && selected.length > 8)
        ) {
          process.exitCode = await runParallel(lane, selected, env, signal);
        } else {
          const retry =
            lane === "controllers" && env["KABIRO_CONTROLLER_RETRIES"]
              ? ["--retry", env["KABIRO_CONTROLLER_RETRIES"]]
              : [];
          const cmd = [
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
            ...retry,
          ];
          process.exitCode = (
            await runProcess(cmd, { env, signal, output: "inherit", allowFailure: true })
          ).code;
        }
      } finally {
        try {
          await owned?.dispose();
        } finally {
          if (buildDir) await rm(buildDir, { recursive: true, force: true });
        }
      }
    });
  }
}
