import { isIP } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { loopbackURL } from "../kabiro/dev-proxy";
import { runCommand } from "./command";

const help =
  "Usage: mise exec -- bun run kabiro:connect [--namespace kabiro] [--release kabiro] [--context NAME]\nCtrl+C disconnects without stopping the installation.";

export function connectArguments(args: string[]) {
  const options = { namespace: "kabiro", release: "kabiro", context: "" };
  const flags: Record<string, keyof typeof options> = {
    "--namespace": "namespace",
    "-n": "namespace",
    "--release": "release",
    "-r": "release",
    "--context": "context",
  };
  const seen = new Set<string>();
  for (let i = 0; i < args.length; i += 2) {
    const key = flags[args[i] ?? ""];
    const value = args[i + 1];
    if (!key || !value || value.startsWith("-") || seen.has(key) || /[\0\r\n]/.test(value))
      throw new Error("Use --namespace NAME, --release NAME and optionally --context NAME.");
    seen.add(key);
    options[key] = value;
  }
  if (
    !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(options.namespace) ||
    !/^[a-z0-9](?:[a-z0-9-]{0,51}[a-z0-9])?$/.test(options.release)
  )
    throw new Error("Use a valid Kubernetes namespace and Helm release name.");
  return options;
}
type Options = ReturnType<typeof connectArguments>;

const configSchema = z.object({ data: z.record(z.string(), z.string()) });

function forgeOrigin(raw: string | undefined) {
  let url: URL;
  try {
    url = new URL(raw ?? "");
  } catch {
    throw new Error("Native Forgejo access requires an HTTPS DNS origin on port 443.");
  }
  const bad =
    url.protocol !== "https:" ||
    Boolean(url.username || url.password || url.search || url.hash || url.port) ||
    url.pathname !== "/" ||
    !/^[a-z0-9.-]+$/.test(url.hostname) ||
    Boolean(isIP(url.hostname)) ||
    url.hostname === "localhost" ||
    url.hostname.endsWith(".localhost");
  if (bad) throw new Error("Native Forgejo access requires an HTTPS DNS origin on port 443.");
  return url.origin;
}

export function localAccessConfiguration(value: unknown, options: Options) {
  const { data } = configSchema.parse(value);
  const name = options.release.slice(0, 40).replace(/-$/, "");
  if (data["KABIRO_HELM_RELEASE"] !== options.release || data["NODE_ENV"] !== "development")
    throw new Error("Select a Kabiro development Helm release.");
  const kabiro = loopbackURL(data["KABIRO_BASE_URL"], {
    path: "/",
    errorMessage: "Local access requires HTTP loopback browser addresses.",
  });
  return {
    forgejoURL: forgeOrigin(data["KABIRO_FORGEJO_PUBLIC_URL"]),
    targets: [
      {
        role: "Kabiro",
        component: "kabiro",
        remotePort: 3000,
        url: kabiro.href,
        port: Number(kabiro.port || "80"),
        address: kabiro.hostname === "[::1]" ? "::1" : "127.0.0.1",
        service: `${name}-kabiro`,
      },
    ],
  };
}
type Target = ReturnType<typeof localAccessConfiguration>["targets"][number];

const probeMS = (fallback: number) => {
  const n = Number(process.env["KABIRO_CONNECT_TEST_PROBE_MS"]);
  return Number.isFinite(n) && n >= 50 ? Math.floor(n) : fallback;
};

async function kubectl(context: string, args: string[]) {
  const cmd = [
    "kubectl",
    ...(context ? ["--context", context] : []),
    "--request-timeout=10s",
    ...args,
  ];
  const res = await runCommand(cmd, undefined, { timeoutMS: 12_000, outputBytes: 512 * 1024 });
  if (res.exitCode !== 0) throw new Error("Cannot read Kubernetes context or Kabiro release.");
  return res.stdout.trim();
}

async function forward(options: Options, target: Target, signal: AbortSignal, onReady: () => void) {
  signal.throwIfAborted();
  const args = [
    "kubectl",
    "--context",
    options.context,
    "-n",
    options.namespace,
    "port-forward",
    "--address",
    target.address,
    "--pod-running-timeout=60s",
    `service/${target.service}`,
    `${target.port}:${target.remotePort}`,
  ];
  const child = Bun.spawn(args, {
    env: process.env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const life = new AbortController();
  const ready = Promise.withResolvers<void>();
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  let probeFailed = false;
  const stop = () => {
    life.abort();
    ready.resolve();
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      killTimer ??= setTimeout(() => child.exitCode === null && child.kill("SIGKILL"), 1_000);
    }
  };
  signal.addEventListener("abort", stop, { once: true });
  const startTimer = setTimeout(() => {
    timedOut = true;
    stop();
  }, 65_000);
  void child.exited.then(stop);

  const probe = async () => {
    await ready.promise;
    const ms = probeMS(5_000);
    for (let fails = 0, ok = false; !life.signal.aborted; ) {
      const res = await fetch(new URL("/health/ready", target.url), {
        method: "HEAD",
        headers: { connection: "close" },
        redirect: "manual",
        signal: AbortSignal.any([life.signal, AbortSignal.timeout(ms)]),
      }).catch(() => null);
      if (life.signal.aborted) return;
      if (res) {
        fails = 0;
        if (!ok) {
          ok = true;
          clearTimeout(startTimer);
          onReady();
        }
      } else if (++fails >= 2) {
        probeFailed = true;
        stop();
        return;
      }
      await delay(ms, undefined, { signal: life.signal }).catch(() => {});
    }
  };

  const host = target.address === "::1" ? "[::1]" : target.address;
  const marker = `Forwarding from ${host}:${target.port} -> ${target.remotePort}`;
  const drain = async (stream: ReadableStream<Uint8Array>, watch: boolean) => {
    let tail = "";
    const dec = new TextDecoder();
    for await (const chunk of stream) {
      tail = (tail + dec.decode(chunk, { stream: true })).slice(-4_096);
      if (watch && !signal.aborted && tail.includes(marker)) ready.resolve();
    }
    return tail;
  };

  try {
    const [, stderr] = await Promise.all([
      drain(child.stdout, true),
      drain(child.stderr, false),
      child.exited,
      probe(),
    ]);
    return {
      portUnavailable: /address already in use|unable to listen on any/i.test(stderr),
      timedOut,
      reason: timedOut ? "timed out" : probeFailed ? "HTTP probe failed" : "kubectl exited",
    };
  } finally {
    clearTimeout(startTimer);
    signal.removeEventListener("abort", stop);
    stop();
    await child.exited;
    clearTimeout(killTimer);
  }
}

export async function connectLocalKabiro(
  input: Options,
  signal: AbortSignal,
  report = console.log,
) {
  const context = input.context || (await kubectl("", ["config", "current-context"]));
  const options = { ...input, context };
  const cmName = `${options.release.slice(0, 40).replace(/-$/, "")}-config`;
  const load = async () => {
    const raw = await kubectl(context, [
      "-n",
      options.namespace,
      "get",
      "configmap",
      cmName,
      "-o",
      "json",
    ]);
    return localAccessConfiguration(JSON.parse(raw), options);
  };
  const original = await load();
  const [target] = original.targets;
  if (!target) throw new Error("Kabiro local access target is missing.");
  signal.throwIfAborted();
  report(`Connecting to ${options.release} in ${options.namespace} on ${options.context}.`);

  const base = probeMS(1_000);
  let backoff = base;
  let announced = false;
  while (!signal.aborted) {
    if (
      announced &&
      JSON.stringify(await load().catch(() => original)) !== JSON.stringify(original)
    )
      throw new Error("Kabiro installation addresses changed. Reconnect explicitly.");
    const res = await forward(options, target, signal, () => {
      backoff = base;
      report(
        announced
          ? "Local access restored."
          : `Local access connected.\n  ${target.role}: ${target.url}\n  Forgejo: ${original.forgejoURL}`,
      );
      announced = true;
    });
    if (signal.aborted) return;
    if (res.portUnavailable)
      throw new Error(`${target.role} port ${target.port} is already in use.`);
    if (!announced)
      throw new Error(`${target.role} connection ${res.timedOut ? "timed out" : "failed"}.`);
    report(`${target.role} connection lost: ${res.reason}. Reconnecting.`);
    await delay(backoff, undefined, { signal }).catch(() => {});
    backoff = Math.min(backoff * 2, probeMS(10_000));
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length === 1 && ["--help", "-h"].includes(args[0] ?? "")) console.log(help);
  else {
    const ac = new AbortController();
    const stop = () => ac.abort();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    try {
      await connectLocalKabiro(connectArguments(args), ac.signal);
    } catch (e) {
      if (!ac.signal.aborted) {
        console.error(e instanceof Error ? e.message : "Local access failed.");
        process.exitCode = 1;
      }
    } finally {
      process.removeListener("SIGINT", stop);
      process.removeListener("SIGTERM", stop);
    }
  }
}
