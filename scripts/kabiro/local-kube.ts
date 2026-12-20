import { resolve } from "node:path";
import { runProcess } from "../kubernetes/command";

export const namespace = process.env["KABIRO_LOCAL_NAMESPACE"] ?? "kabiro-local";
export const release = process.env["KABIRO_LOCAL_DEPLOYMENT"] ?? "kabiro";
export const localBaseURL = process.env["KABIRO_LOCAL_URL"] ?? "https://kabiro.local";
const kenv: Record<string, string | undefined> = {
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

export const sh = (s: string) => s.trim().split(/\s+/);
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
  if (exitCode !== 0 && !opts.allowFailure) {
    const err = stderr.trim();
    throw new Error(`Command failed (${exitCode}): ${cmd.join(" ")}${err ? `\n${err}` : ""}`);
  }
  return { ok: exitCode === 0, stdout: stdout.trim(), stderr: stderr.trim() };
}

export const runStream = (cmd: readonly string[]) => run(cmd, { stream: true });
export const helm = (args: readonly string[], opts?: Opts) =>
  run(["helm", "-n", namespace, ...args], opts);
export const kubectl = (args: readonly string[], opts?: Opts) =>
  run(["kubectl", "-n", namespace, ...args], opts);
export const kubectlPsql = (sql: string, opts?: Opts) =>
  kubectl([...sh(`exec ${release}-postgres-0 -- psql -U kabiro -d kabiro -tAc`), sql], opts);
export const kubectlBun = (code: string, opts?: Opts) =>
  kubectl([...sh(`exec deployment/${release} -- bun -e`), code], opts);
