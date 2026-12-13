import { resolve } from "node:path";

const kubeconfig = process.env["KUBECONFIG"] ?? resolve(".kabiro/local-cluster.kubeconfig");
export const namespace = process.env["KABIRO_LOCAL_NAMESPACE"] ?? "kabiro-local";
export const release = process.env["KABIRO_LOCAL_DEPLOYMENT"] ?? "kabiro";
export const localBaseURL = process.env["KABIRO_LOCAL_URL"] ?? "https://kabiro.local";
export const kenv: Record<string, string | undefined> = {
  ...process.env,
  KUBECONFIG: kubeconfig,
};

export async function run(
  command: readonly string[],
  options: {
    env?: Record<string, string | undefined>;
    allowFailure?: boolean;
    captureStderr?: boolean;
    stdin?: string | Uint8Array;
  } = {},
) {
  const captureStderr = options.captureStderr ?? false;
  const stdin =
    options.stdin === undefined
      ? captureStderr
        ? "ignore"
        : "inherit"
      : typeof options.stdin === "string"
        ? new TextEncoder().encode(options.stdin)
        : options.stdin;
  const proc = Bun.spawn([...command], {
    env: options.env ?? kenv,
    stdin,
    stdout: "pipe",
    stderr: captureStderr ? "pipe" : "inherit",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    captureStderr && proc.stderr ? new Response(proc.stderr).text() : Promise.resolve(""),
    proc.exited,
  ]);
  if (code !== 0 && !options.allowFailure) {
    const detail = stderr.trim();
    throw new Error(`Command failed (${code}): ${command.join(" ")}${detail ? `\n${detail}` : ""}`);
  }
  return { ok: code === 0, stdout: stdout.trim(), stderr: stderr.trim() };
}

export async function runStreaming(
  command: readonly string[],
  env: Record<string, string | undefined> = kenv,
) {
  const proc = Bun.spawn([...command], {
    env,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  const code = await proc.exited;
  if (code !== 0) {
    throw new Error(`Command failed (${code}): ${command.join(" ")}`);
  }
}
