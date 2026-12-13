import { resolve } from "node:path";

const kubeconfig = process.env["KUBECONFIG"] ?? resolve(".kabiro/local-cluster.kubeconfig");
export const namespace = process.env["KABIRO_LOCAL_NAMESPACE"] ?? "kabiro-local";
export const release = process.env["KABIRO_LOCAL_DEPLOYMENT"] ?? "kabiro";
export const localBaseURL = process.env["KABIRO_LOCAL_URL"] ?? "https://kabiro.local";
export const kenv: Record<string, string | undefined> = {
  ...process.env,
  KUBECONFIG: kubeconfig,
};

export type RunOptions = {
  env?: Record<string, string | undefined>;
  allowFailure?: boolean;
  captureStderr?: boolean;
  stdin?: string | Uint8Array;
};

export function elapsedSeconds(sinceMs: number): string {
  return `${((performance.now() - sinceMs) / 1000).toFixed(1)}s`;
}

export async function run(command: readonly string[], options: RunOptions = {}) {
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

export function kubectl(args: readonly string[], options?: RunOptions) {
  return run(["kubectl", "-n", namespace, ...args], options);
}

export function kubectlStreaming(args: readonly string[]) {
  return runStreaming(["kubectl", "-n", namespace, ...args], kenv);
}

export async function kubectlJsonpath(
  target: readonly string[],
  jsonpath: string,
  options?: RunOptions,
): Promise<string> {
  const res = await kubectl(["get", ...target, "-o", `jsonpath=${jsonpath}`], options);
  return res.ok ? res.stdout : "";
}

export function kubectlConfigMapKey(name: string, key: string, options?: RunOptions) {
  return kubectlJsonpath(["configmap", name], `{.data.${key}}`, {
    allowFailure: true,
    captureStderr: true,
    ...options,
  });
}

export async function kubectlSecretKey(name: string, key: string, options?: RunOptions) {
  const encoded = await kubectlJsonpath(["secret", name], `{.data.${key}}`, {
    captureStderr: true,
    ...options,
  });
  return encoded ? Buffer.from(encoded, "base64").toString("utf8") : "";
}

export async function kubectlPsql(sql: string, options?: RunOptions): Promise<string> {
  const res = await kubectl(
    ["exec", `${release}-postgres-0`, "--", "psql", "-U", "kabiro", "-d", "kabiro", "-tAc", sql],
    options,
  );
  return res.ok ? res.stdout : "";
}

export async function kubectlRollout(
  deploymentName: string,
  options: { timeout?: string; streaming?: boolean; captureStderr?: boolean } = {},
) {
  const args = [
    "rollout",
    "status",
    `deployment/${deploymentName}`,
    `--timeout=${options.timeout ?? "180s"}`,
  ];
  if (options.streaming) {
    await kubectlStreaming(args);
    return;
  }
  await kubectl(args, { captureStderr: options.captureStderr ?? false });
}

export async function pollUntil<T>(
  check: () => Promise<T | false | null | undefined>,
  options: {
    timeoutMs: number;
    intervalMs?: number;
    onTimeout: () => string | Promise<string>;
  },
): Promise<T> {
  const deadline = Date.now() + options.timeoutMs;
  const intervalMs = options.intervalMs ?? 500;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await Bun.sleep(intervalMs);
  }
  throw new Error(await options.onTimeout());
}
