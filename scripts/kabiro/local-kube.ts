import { resolve } from "node:path";
import { runProcess } from "../kubernetes/command";

export const namespace = process.env["KABIRO_LOCAL_NAMESPACE"] ?? "kabiro-local";
export const release = process.env["KABIRO_LOCAL_DEPLOYMENT"] ?? "kabiro";
for (const [name, value] of [
  ["KABIRO_LOCAL_NAMESPACE", namespace],
  ["KABIRO_LOCAL_DEPLOYMENT", release],
] as const)
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(value))
    throw new Error(
      `${name} must be a Kubernetes name of at most 63 lowercase letters, digits, or hyphens`,
    );
export const localBaseURL = process.env["KABIRO_LOCAL_URL"] ?? "https://kabiro.local";
const kenv = {
  ...process.env,
  KUBECONFIG: process.env["KUBECONFIG"] ?? resolve(".kabiro/local-cluster.kubeconfig"),
};

type Opts = {
  env?: Record<string, string | undefined>;
  allowFailure?: boolean;
  captureStderr?: boolean;
  stream?: boolean;
  stdin?: string | Uint8Array;
};

export const elapsedSeconds = (sinceMs: number) =>
  `${((performance.now() - sinceMs) / 1000).toFixed(1)}s`;

export async function run(cmd: readonly string[], opts: Opts = {}) {
  const { captureStderr = false, stream = false } = opts;
  const { stdout, stderr, exitCode } = await runProcess(cmd, {
    env: opts.env ?? kenv,
    ...(opts.stdin !== undefined
      ? { input: opts.stdin }
      : { stdin: stream || !captureStderr ? "inherit" : "ignore" }),
    stdout: stream ? "inherit" : "pipe",
    stderr: !stream && captureStderr ? "pipe" : "inherit",
  });
  if (exitCode !== 0 && !opts.allowFailure)
    throw new Error(
      `Command failed (${exitCode}): ${cmd.join(" ")}${stderr.trim() ? `\n${stderr.trim()}` : ""}`,
    );
  return { ok: exitCode === 0, stdout: stdout.trim(), stderr: stderr.trim() };
}

export const runStream = (cmd: readonly string[]) => run(cmd, { stream: true });
export const helm = (args: readonly string[], opts?: Opts) =>
  run(["helm", "-n", namespace, ...args], opts);
export const kubectl = (args: readonly string[], opts?: Opts) =>
  run(["kubectl", "-n", namespace, ...args], opts);
export const kubectlPsql = (sql: string, opts?: Opts) =>
  kubectl(
    ["exec", `${release}-postgres-0`, "--", "psql", "-U", "kabiro", "-d", "kabiro", "-tAc", sql],
    opts,
  );
export const kubectlBun = (code: string, opts?: Opts) =>
  kubectl(["exec", `deployment/${release}`, "--", "bun", "-e", code], opts);
