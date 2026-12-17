import { isIP } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { loopbackURL } from "../kabiro/dev-proxy";
import { runCommand } from "./command";

const HELP =
  "Usage: mise exec -- bun run kabiro:connect [--namespace kabiro] [--release kabiro] [--context NAME]\nCtrl+C disconnects without stopping the installation.";
const FLAGS: Record<string, "namespace" | "release" | "context"> = {
  "--namespace": "namespace",
  "-n": "namespace",
  "--release": "release",
  "-r": "release",
  "--context": "context",
};

type Options = { namespace: string; release: string; context: string };
type Target = { url: string; port: number; address: string; service: string };

const probeMS = (fallback: number) => {
  const n = Number(process.env["KABIRO_CONNECT_TEST_PROBE_MS"]);
  return Number.isFinite(n) && n >= 50 ? Math.floor(n) : fallback;
};

function parseArguments(args: string[]): Options {
  const options: Options = { namespace: "kabiro", release: "kabiro", context: "" };
  const seen = new Set<string>();
  for (let i = 0; i < args.length; i += 2) {
    const key = FLAGS[args[i] ?? ""];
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

function forgeOrigin(raw: string | undefined) {
  const url = URL.parse(raw ?? "");
  if (
    url?.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.port ||
    url.pathname !== "/" ||
    !/^[a-z0-9.-]+$/.test(url.hostname) ||
    isIP(url.hostname) ||
    url.hostname === "localhost" ||
    url.hostname.endsWith(".localhost")
  )
    throw new Error("Native Forgejo access requires an HTTPS DNS origin on port 443.");
  return url.origin;
}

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

async function loadConfig(options: Options): Promise<{ forgejoURL: string; target: Target }> {
  const prefix = options.release.slice(0, 40).replace(/-$/, "");
  const raw = await kubectl(options.context, [
    "-n",
    options.namespace,
    "get",
    "configmap",
    `${prefix}-config`,
    "-o",
    "json",
  ]);
  const data = (JSON.parse(raw) as { data?: Record<string, string> }).data ?? {};
  if (data["KABIRO_HELM_RELEASE"] !== options.release || data["NODE_ENV"] !== "development")
    throw new Error("Select a Kabiro development Helm release.");
  const kabiro = loopbackURL(data["KABIRO_BASE_URL"], {
    path: "/",
    errorMessage: "Local access requires HTTP loopback browser addresses.",
  });
  return {
    forgejoURL: forgeOrigin(data["KABIRO_FORGEJO_PUBLIC_URL"]),
    target: {
      url: kabiro.href,
      port: Number(kabiro.port || "80"),
      address: kabiro.hostname === "[::1]" ? "::1" : "127.0.0.1",
      service: `${prefix}-kabiro`,
    },
  };
}

async function probeHealth(url: string, signal: AbortSignal, onReady: () => void) {
  const ms = probeMS(5_000);
  for (let fails = 0, ok = false; !signal.aborted; ) {
    const res = await fetch(new URL("/health/ready", url), {
      method: "HEAD",
      headers: { connection: "close" },
      redirect: "manual",
      signal: AbortSignal.any([signal, AbortSignal.timeout(ms)]),
    }).catch(() => null);
    if (signal.aborted) return false;
    if (res) {
      fails = 0;
      if (!ok) {
        ok = true;
        onReady();
      }
    } else if (++fails >= 2) return true;
    await delay(ms, undefined, { signal }).catch(() => {});
  }
  return false;
}

async function forward(options: Options, target: Target, signal: AbortSignal, onReady: () => void) {
  signal.throwIfAborted();
  const child = Bun.spawn(
    [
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
      `${target.port}:3000`,
    ],
    { env: process.env, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
  );
  const life = new AbortController();
  const ready = Promise.withResolvers<void>();
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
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

  const marker = `Forwarding from ${target.address === "::1" ? "[::1]" : target.address}:${target.port} -> 3000`;
  const watchStdout = async () => {
    let tail = "";
    const dec = new TextDecoder();
    for await (const chunk of child.stdout) {
      tail = (tail + dec.decode(chunk, { stream: true })).slice(-4_096);
      if (!signal.aborted && tail.includes(marker)) ready.resolve();
    }
  };

  try {
    const [, stderr, , probeFailed] = await Promise.all([
      watchStdout(),
      new Response(child.stderr).text(),
      child.exited,
      ready.promise.then(async () => {
        const failed = await probeHealth(target.url, life.signal, () => {
          clearTimeout(startTimer);
          onReady();
        });
        if (failed) stop();
        return failed;
      }),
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

async function connect(input: Options, signal: AbortSignal) {
  const options = {
    ...input,
    context: input.context || (await kubectl("", ["config", "current-context"])),
  };
  const initial = await loadConfig(options);
  const initialJSON = JSON.stringify(initial);
  signal.throwIfAborted();
  console.log(`Connecting to ${options.release} in ${options.namespace} on ${options.context}.`);

  const base = probeMS(1_000);
  let backoff = base;
  let announced = false;
  while (!signal.aborted) {
    if (announced && JSON.stringify(await loadConfig(options).catch(() => initial)) !== initialJSON)
      throw new Error("Kabiro installation addresses changed. Reconnect explicitly.");
    const res = await forward(options, initial.target, signal, () => {
      backoff = base;
      console.log(
        announced
          ? "Local access restored."
          : `Local access connected.\n  Kabiro: ${initial.target.url}\n  Forgejo: ${initial.forgejoURL}`,
      );
      announced = true;
    });
    if (signal.aborted) return;
    if (res.portUnavailable)
      throw new Error(`Kabiro port ${initial.target.port} is already in use.`);
    if (!announced) throw new Error(`Kabiro connection ${res.timedOut ? "timed out" : "failed"}.`);
    console.log(`Kabiro connection lost: ${res.reason}. Reconnecting.`);
    await delay(backoff, undefined, { signal }).catch(() => {});
    backoff = Math.min(backoff * 2, probeMS(10_000));
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length === 1 && ["--help", "-h"].includes(args[0] ?? "")) console.log(HELP);
  else {
    const ac = new AbortController();
    const stop = () => ac.abort();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    try {
      await connect(parseArguments(args), ac.signal);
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
