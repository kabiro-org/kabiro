import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseAllDocuments } from "yaml";
import upstream from "../../upstream.json";
import { connectArguments, localAccessConfiguration } from "./connect";

const options = connectArguments(["--namespace", "owned-proof", "--release", "proof"]);
const split = (s: string) => s.split(" ");

function configuration(ports = [58000, 58002]) {
  return {
    metadata: {
      name: "proof-config",
      namespace: options.namespace,
      uid: "owned-config-identity",
      labels: {
        "app.kubernetes.io/name": "kabiro",
        "app.kubernetes.io/instance": "proof",
        "app.kubernetes.io/managed-by": "Helm",
      },
    },
    data: {
      NODE_ENV: "development",
      KABIRO_HELM_RELEASE: "proof",
      KABIRO_BASE_URL: `http://127.0.0.1:${ports[0]}`,
      KABIRO_FORGEJO_PUBLIC_URL: "https://git.owned-test.invalid",
      KABIRO_ZERO_CACHE_PUBLIC_URL: `http://127.0.0.1:${ports[1]}/zero`,
    },
  };
}
type Config = ReturnType<typeof configuration>;

test("local access accepts the shipped native local chart without proxying its Forge TLS origin", async () => {
  const chartDir = resolve(import.meta.dir, "../../deploy/helm/kabiro");
  const args = [
    "helm",
    "template",
    options.release,
    chartDir,
    "--namespace",
    options.namespace,
    "--values",
    join(chartDir, "values.local.yaml"),
    "--set-string",
    `image=registry.example.invalid/kabiro@sha256:${"a".repeat(64)}`,
    "--set-string",
    "substrate.workspaceConfigurationSecret=owned-native-configuration",
    "--set-string",
    "substrate.provisionerTokenSecret=owned-native-provisioner",
  ];
  const child = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" });
  const [output, error, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exit !== 0) throw Error(`Owned native chart render failed: ${error}`);
  const config = parseAllDocuments(output)
    .map((d) => d.toJSON())
    .find((d) => d?.kind === "ConfigMap" && d.metadata?.name === "proof-config");
  if (!config) throw Error("Current chart's public configuration is missing");
  config.metadata.namespace = options.namespace;
  config.metadata.uid = "owned-rendered-native-chart";
  const selected = localAccessConfiguration(config, options);
  expect(selected.targets.map((t) => t.role)).toEqual(["Kabiro", "Planning"]);
  expect(selected.forgejoURL).toBe("https://git.kabiro.example");
  expect(selected.targets.every((t) => t.component !== "forgejo")).toBe(true);
});

test("argument parsing, target mapping, loopback hosts, and long Helm release names", () => {
  expect(connectArguments([])).toEqual({ namespace: "kabiro", release: "kabiro", context: "" });
  expect(connectArguments(["-n", "owned-proof", "-r", "proof", "--context", "selected"])).toEqual({
    namespace: "owned-proof",
    release: "proof",
    context: "selected",
  });
  const badArgs = [
    ["--other", "value"],
    ["--namespace"],
    ["--namespace", "--release"],
    ["-n", "one", "--namespace", "two"],
    ["--namespace", "other/namespace"],
    ["--release", "x".repeat(54)],
    ["--release", "-unsafe"],
    ["--context", "line\nbreak"],
    ["constructor", "value"],
  ];
  for (const args of badArgs) expect(() => connectArguments(args)).toThrow();

  const base = configuration();
  const res = localAccessConfiguration(base, options);
  expect(res.uid).toBe(base.metadata.uid);
  expect(
    res.targets.map(({ service, port, remotePort, address }) => ({
      service,
      port,
      remotePort,
      address,
    })),
  ).toEqual([
    { service: "proof-kabiro", port: 58000, remotePort: 3000, address: "127.0.0.1" },
    { service: "proof-zero", port: 58002, remotePort: 4848, address: "127.0.0.1" },
  ]);
  expect(res.targets[1]?.url).toBe(base.data.KABIRO_ZERO_CACHE_PUBLIC_URL);
  expect(res.forgejoURL).toBe(base.data.KABIRO_FORGEJO_PUBLIC_URL);

  const explicitPort = configuration();
  explicitPort.data.KABIRO_FORGEJO_PUBLIC_URL = "https://git.owned-test.invalid:443/";
  expect(localAccessConfiguration(explicitPort, options).forgejoURL).toBe(
    "https://git.owned-test.invalid",
  );

  for (const host of ["localhost", "[::1]"]) {
    const v = configuration();
    v.data.KABIRO_BASE_URL = v.data.KABIRO_BASE_URL.replace("127.0.0.1", host);
    v.data.KABIRO_ZERO_CACHE_PUBLIC_URL = v.data.KABIRO_ZERO_CACHE_PUBLIC_URL.replace(
      "127.0.0.1",
      host,
    );
    expect(localAccessConfiguration(v, options).targets[0]?.address).toBe(
      host === "[::1]" ? "::1" : "127.0.0.1",
    );
  }
  for (const [release, prefix] of [
    [`${"a".repeat(39)}-suffix`, "a".repeat(39)],
    [`${"a".repeat(38)}--suffix`, `${"a".repeat(38)}-`],
  ] as const) {
    const v = configuration();
    v.metadata.name = `${prefix}-config`;
    v.metadata.labels["app.kubernetes.io/instance"] = release;
    v.data.KABIRO_HELM_RELEASE = release;
    expect(localAccessConfiguration(v, { ...options, release }).targets[0]?.service).toBe(
      `${prefix}-kabiro`,
    );
  }
});

test("config validation refuses wrong Helm identity, production mode, unsafe URLs, and non-HTTPS Forgejo", () => {
  const reject = (mutate: (v: Config) => void, msg?: string) => {
    const v = configuration();
    mutate(v);
    expect(() => localAccessConfiguration(v, options)).toThrow(msg);
  };
  const identityMutators: Array<(v: Config) => void> = [
    (v) => (v.metadata.uid = ""),
    (v) => (v.metadata.name = "other-config"),
    (v) => (v.metadata.namespace = "other"),
    (v) => (v.metadata.labels["app.kubernetes.io/instance"] = "other"),
    (v) => (v.metadata.labels["app.kubernetes.io/name"] = "other"),
    (v) => (v.metadata.labels["app.kubernetes.io/managed-by"] = "other"),
    (v) => (v.data.KABIRO_HELM_RELEASE = "other"),
    (v) => (v.data.NODE_ENV = "production"),
  ];
  for (const m of identityMutators) reject(m);
  const badBaseUrls = split(
    "http://example.com:58000 http://127.0.0.2:58000 https://127.0.0.1:58000 http://user:password@127.0.0.1:58000 http://127.0.0.1:58000/other http://127.0.0.1:58000/?other http://127.0.0.1:58000/#other",
  );
  for (const u of badBaseUrls) reject((v) => (v.data.KABIRO_BASE_URL = u));
  reject(
    (v) => (v.data.KABIRO_ZERO_CACHE_PUBLIC_URL = "http://localhost:58002/zero"),
    "same cookie hostname",
  );
  expect(() => localAccessConfiguration(configuration([58000, 58000]), options)).toThrow(
    "distinct ports",
  );
  reject((v) => (v.data.KABIRO_ZERO_CACHE_PUBLIC_URL += "/other"));
  const badForgeUrls = split(
    "http://git.owned-test.invalid http://127.0.0.1:58001 https://127.0.0.1 https://[::1] https://localhost https://git.localhost https://git.owned-test.invalid:8443 https://user:password@git.owned-test.invalid https://git.owned-test.invalid/api https://git.owned-test.invalid/?secret=value https://git.owned-test.invalid/#fragment",
  );
  for (const u of badForgeUrls)
    reject((v) => (v.data.KABIRO_FORGEJO_PUBLIC_URL = u), "HTTPS DNS origin");
});

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  detail: string,
  timeoutMS = 5_000,
) {
  const deadline = Date.now() + timeoutMS;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await Bun.sleep(20);
  }
  throw new Error(`Did not observe ${detail}`);
}

const parseJsonLines = async <T>(path: string) =>
  (await readFile(path, "utf8"))
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as T);

async function fixture(extraEnv: Record<string, string> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "kabiro-connect-"));
  const paths = split("config.json trace.jsonl http.jsonl hung-forward upstream-unavailable").map(
    (n) => join(dir, n),
  );
  const [configPath, tracePath, httpTracePath, hangPath, unavailablePath] = paths as [
    string,
    string,
    string,
    string,
    string,
  ];
  const reservations = Array.from({ length: 2 }, () =>
    Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("reserved") }),
  );
  const value = configuration(
    reservations.map((s) => {
      if (s.port === undefined) throw new Error("Owned TCP listener has no port");
      return s.port;
    }),
  );
  for (const s of reservations) await s.stop(true);
  await writeFile(configPath, JSON.stringify(value));
  await writeFile(tracePath, "");
  await writeFile(httpTracePath, "");
  await writeFile(
    join(dir, "pinned-kubectl"),
    `#!${process.execPath}
import { appendFileSync, existsSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_TRACE, JSON.stringify({ args, pid: process.pid }) + "\\n");
if (args.includes("version") && args.includes("--client")) console.log(JSON.stringify({ clientVersion: { gitVersion: process.env.FAKE_KUBECTL_VERSION ?? ${JSON.stringify(`v${upstream.kubectl.version}`)} } }));
else if (args.includes("current-context")) console.log("owned-context");
else if (args.includes("get") && args.includes("configmap")) console.log(readFileSync(process.env.FAKE_CONFIG, "utf8"));
else if (args.includes("get") && args.includes("--raw")) { if (existsSync(process.env.FAKE_UPSTREAM_UNAVAILABLE)) process.exit(1); console.log("owned upstream response"); }
else if (args.includes("port-forward")) {
  if (process.env.FAKE_FAIL_SERVICE && args.includes("service/" + process.env.FAKE_FAIL_SERVICE)) { console.error("error: test-owned connection failure"); process.exit(1); }
  const mapping = args.at(-1).split(":");
  let server;
  try {
    server = Bun.serve({
      hostname: args[args.indexOf("--address") + 1], port: Number(mapping[0]),
      fetch: async (req) => {
        appendFileSync(process.env.FAKE_HTTP_TRACE, JSON.stringify({ method: req.method, connection: req.headers.get("connection") }) + "\\n");
        if (existsSync(process.env.FAKE_HANG) && readFileSync(process.env.FAKE_HANG, "utf8") === String(process.pid)) return new Promise(() => {});
        if (process.env.FAKE_HTTP_DELAY_MS) await Bun.sleep(Number(process.env.FAKE_HTTP_DELAY_MS));
        return new Response("owned forward", { status: Number(process.env.FAKE_HTTP_STATUS ?? 200) });
      },
    });
  } catch { console.error("error: unable to listen on any of the requested ports"); process.exit(1); }
  const stop = async () => { await server.stop(true); process.exit(0); };
  process.on("SIGTERM", stop); process.on("SIGINT", stop);
  if (!process.env.FAKE_SILENT_SERVICE || !args.includes("service/" + process.env.FAKE_SILENT_SERVICE)) console.log("Forwarding from 127.0.0.1:" + mapping[0] + " -> " + mapping[1]);
} else process.exit(2);
`,
    { mode: 0o700 },
  );
  await writeFile(
    join(dir, "mise"),
    `#!${process.execPath}\nif (process.argv.slice(2).join(" ") !== "which kubectl") process.exit(2);\nconsole.log(${JSON.stringify(join(dir, "pinned-kubectl"))});\n`,
    { mode: 0o700 },
  );
  await writeFile(
    join(dir, "kubectl"),
    `#!${process.execPath}\nif (process.env.FAKE_SHADOW_KUBECTL) { console.error("An unrelated PATH kubectl must not run"); process.exit(2); }\nawait import(${JSON.stringify(join(dir, "pinned-kubectl"))});\n`,
    { mode: 0o700 },
  );
  let child: ReturnType<typeof Bun.spawn> | undefined;
  let output = "";
  let error = "";
  let settled: Promise<number> | undefined;
  async function capture(stream: ReadableStream<Uint8Array>, append: (t: string) => void) {
    const reader = stream.getReader();
    const dec = new TextDecoder();
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) return;
        append(dec.decode(chunk.value, { stream: true }));
      }
    } finally {
      reader.releaseLock();
    }
  }
  const trace = () => parseJsonLines<{ args: string[]; pid: number }>(tracePath);
  const forwards = async () => (await trace()).filter((e) => e.args.includes("port-forward"));
  const forward = async (svc?: string) => {
    const found = (await forwards()).find((c) => !svc || c.args.includes(`service/${svc}`));
    if (!found) throw new Error(`Owned forward ${svc ?? ""} is missing`);
    return found;
  };
  return {
    value,
    trace,
    forwards,
    forward,
    requests: () => parseJsonLines<{ method: string; connection: string | null }>(httpTracePath),
    output: () => output,
    error: () => error,
    waitConnected: (ms = 5_000) =>
      waitFor(() => output.includes("Local access connected."), "local connections", ms),
    waitRestored: (ms = 10_000) =>
      waitFor(() => output.includes("Local access restored."), "restored connection", ms),
    update: () => writeFile(configPath, JSON.stringify(value)),
    hang: (pid: number) => writeFile(hangPath, String(pid)),
    upstreamAvailable: (ok: boolean) =>
      ok ? rm(unavailablePath, { force: true }) : writeFile(unavailablePath, "unconfirmed"),
    start(args = ["--namespace", options.namespace, "--release", options.release]) {
      child = Bun.spawn(
        [process.execPath, "--no-env-file", resolve(import.meta.dir, "connect.ts"), ...args],
        {
          env: {
            ...process.env,
            PATH: `${dir}:${process.env["PATH"]}`,
            FAKE_CONFIG: configPath,
            FAKE_TRACE: tracePath,
            FAKE_HTTP_TRACE: httpTracePath,
            FAKE_HANG: hangPath,
            FAKE_UPSTREAM_UNAVAILABLE: unavailablePath,
            ...extraEnv,
          },
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      settled = Promise.all([
        child.exited,
        capture(child.stdout as ReadableStream<Uint8Array>, (t) => (output += t)),
        capture(child.stderr as ReadableStream<Uint8Array>, (t) => (error += t)),
      ]).then(([code]) => code);
      return { exited: settled, process: child };
    },
    async cleanup() {
      if (child?.exitCode === null) child.kill("SIGTERM");
      const timer = setTimeout(() => child?.exitCode === null && child.kill("SIGKILL"), 1_000);
      try {
        await settled;
      } finally {
        clearTimeout(timer);
        const leaked: number[] = [];
        for (const entry of await forwards()) {
          try {
            process.kill(entry.pid, 0);
            leaked.push(entry.pid);
            process.kill(entry.pid, "SIGKILL");
          } catch {}
        }
        await rm(dir, { recursive: true, force: true });
        expect(leaked, "all owned forwards should have been reaped by the command").toEqual([]);
      }
    },
  };
}

type Proof = Awaited<ReturnType<typeof fixture>>;
async function withProof(fn: (p: Proof) => Promise<void>, env: Record<string, string> = {}) {
  const p = await fixture(env);
  try {
    await fn(p);
  } finally {
    await p.cleanup();
  }
}

test("CLI connects both forwards, pins context, uses HEAD/close probes, ignores shadowed PATH, and disconnects only its children", async () => {
  const unrelated = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response("unrelated"),
  });
  try {
    await withProof(async (p) => {
      const cmd = p.start();
      await p.waitConnected();
      const fwds = await p.forwards();
      expect(fwds).toHaveLength(2);
      expect(fwds.some((c) => c.args.includes("service/proof-forgejo"))).toBe(false);
      expect(p.output()).toContain(`Forgejo: ${p.value.data.KABIRO_FORGEJO_PUBLIC_URL}`);
      for (const c of fwds) {
        expect(c.args.slice(0, 4)).toEqual(["--context", "owned-context", "-n", options.namespace]);
        expect(c.args).toContain("--address");
        expect(c.args).toContain("127.0.0.1");
        expect(c.args).not.toContain("secrets");
      }
      const reqs = await p.requests();
      expect(reqs.length).toBeGreaterThanOrEqual(2);
      expect(reqs.every((r) => r.method === "HEAD" && r.connection === "close")).toBe(true);
      cmd.process.kill("SIGINT");
      expect(await cmd.exited).toBe(0);
      expect(await (await fetch(unrelated.url)).text()).toBe("unrelated");
    });
  } finally {
    await unrelated.stop(true);
  }

  await withProof(
    async (p) => {
      p.start();
      await p.waitConnected(3_000);
      expect((await p.trace()).filter((c) => c.args.includes("version"))).toHaveLength(1);
      expect(await p.forwards()).toHaveLength(2);
      expect(p.error()).not.toContain("unrelated PATH");
    },
    { FAKE_SHADOW_KUBECTL: "1" },
  );
}, 10_000);

test("interrupted forward reconnects automatically without replacing the other connection", () =>
  withProof(async (p) => {
    p.start(["-n", options.namespace, "-r", options.release, "--context", "explicit-context"]);
    await p.waitConnected();
    process.kill((await p.forward("proof-kabiro")).pid, "SIGTERM");
    await p.waitRestored();
    const calls = await p.trace();
    const fwds = await p.forwards();
    expect(fwds).toHaveLength(3);
    expect(fwds.filter((c) => c.args.includes("service/proof-kabiro"))).toHaveLength(2);
    expect(fwds.filter((c) => c.args.includes("service/proof-zero"))).toHaveLength(1);
    expect(fwds.filter((c) => c.args.includes("service/proof-forgejo"))).toHaveLength(0);
    expect(
      calls
        .filter((c) => !c.args.includes("version"))
        .every((c) => c.args.includes("explicit-context")),
    ).toBe(true);
    const forbidden = split("apply delete exec rollout");
    expect(calls.every((c) => !c.args.some((a) => forbidden.includes(a)))).toBe(true);
  }));

test.concurrent(
  "half-open forward heals before a browser request, even when kubectl never exits",
  () =>
    withProof(
      async (p) => {
        p.start();
        await p.waitConnected();
        await p.hang((await p.forward("proof-kabiro")).pid);
        await p.waitRestored();
        expect(await p.forwards()).toHaveLength(3);
        expect(await (await fetch(p.value.data.KABIRO_BASE_URL)).text()).toBe("owned forward");
      },
      { KABIRO_CONNECT_TEST_PROBE_MS: "250" },
    ),
  15_000,
);

test.concurrent(
  "unconfirmed upstream never causes healthy local transports to churn",
  () =>
    withProof(
      async (p) => {
        p.start();
        await p.waitConnected();
        await p.upstreamAvailable(false);
        await p.hang((await p.forward("proof-kabiro")).pid);
        await waitFor(
          async () =>
            (await p.trace()).some((c) => c.args.includes("--raw")) ||
            (await p.forwards()).length > 2,
          "upstream observation instead of local restart",
          10_000,
        );
        expect(await p.forwards()).toHaveLength(2);
        expect(p.output()).not.toContain("connection lost");
        await p.upstreamAvailable(true);
        await p.waitRestored();
        expect(await p.forwards()).toHaveLength(3);
      },
      { KABIRO_CONNECT_TEST_PROBE_MS: "250" },
    ),
  20_000,
);

test.concurrent("HTTP 503 bootstrap status and slow healthy HTTP responses do not churn connections", async () => {
  await withProof(
    async (p) => {
      p.start();
      await p.waitConnected();
      expect(await p.forwards()).toHaveLength(2);
      expect(p.output()).not.toContain("Kabiro ready");
    },
    { FAKE_HTTP_STATUS: "503" },
  );
  await withProof(
    async (p) => {
      p.start();
      await p.waitConnected(10_000);
      await Bun.sleep(1_200);
      expect(await p.forwards()).toHaveLength(2);
      expect(p.output()).not.toContain("connection lost");
    },
    { KABIRO_CONNECT_TEST_PROBE_MS: "400", FAKE_HTTP_DELAY_MS: "150" },
  );
}, 15_000);

test.each(["uid", "local", "Forge TLS"] as const)(
  "reconnection refuses silent %s identity or address changes on the installation",
  (scope) =>
    withProof(async (p) => {
      const cmd = p.start();
      await p.waitConnected();
      if (scope === "uid") p.value.metadata.uid = "another-installation";
      else if (scope === "Forge TLS")
        p.value.data.KABIRO_FORGEJO_PUBLIC_URL = "https://other.owned-test.invalid";
      else {
        p.value.data.KABIRO_BASE_URL = p.value.data.KABIRO_BASE_URL.replace(
          "127.0.0.1",
          "localhost",
        );
        p.value.data.KABIRO_ZERO_CACHE_PUBLIC_URL =
          p.value.data.KABIRO_ZERO_CACHE_PUBLIC_URL.replace("127.0.0.1", "localhost");
      }
      await p.update();
      process.kill((await p.forward()).pid, "SIGTERM");
      expect(await cmd.exited).toBe(1);
      expect(p.error()).toContain("installation identity or addresses changed");
      expect(await p.forwards()).toHaveLength(2);
    }),
);

test("startup failures, client pin mismatch, occupied port, silent forward, help, and invalid args", async () => {
  await withProof(
    async (p) => {
      const cmd = p.start();
      await waitFor(
        () => p.error().includes(`kubectl v${upstream.kubectl.version}`),
        "pin rejection",
        3_000,
      );
      expect(await cmd.exited).toBe(1);
      expect((await p.trace()).every((c) => c.args.includes("version"))).toBe(true);
      expect(p.output()).not.toContain("Local access connected.");
    },
    { FAKE_KUBECTL_VERSION: "v1.33.9" },
  );
  await withProof(
    async (p) => {
      expect(await p.start().exited).toBe(1);
      expect(p.error()).toContain("Planning connection failed");
      expect(p.output()).not.toContain("Local access connected.");
    },
    { FAKE_FAIL_SERVICE: "proof-zero" },
  );
  await withProof(async (p) => {
    const occupied = Bun.serve({
      hostname: "127.0.0.1",
      port: new URL(p.value.data.KABIRO_BASE_URL).port,
      fetch: () => new Response("not Kabiro"),
    });
    try {
      expect(await p.start().exited).toBe(1);
      expect(p.error()).toContain("already in use");
      expect(await (await fetch(occupied.url)).text()).toBe("not Kabiro");
      expect(p.output()).not.toContain("Local access connected.");
    } finally {
      await occupied.stop(true);
    }
  });
  await withProof(
    async (p) => {
      const cmd = p.start();
      await waitFor(async () => (await p.forwards()).length === 2, "forward subprocesses");
      expect(p.output()).not.toContain("Local access connected.");
      cmd.process.kill("SIGTERM");
      expect(await cmd.exited).toBe(0);
    },
    { FAKE_SILENT_SERVICE: "proof-zero" },
  );
  await withProof(async (p) => {
    expect(await p.start(["--help"]).exited).toBe(0);
    expect(p.output()).toContain("Ctrl+C");
    expect(await p.trace()).toEqual([]);
  });
  await withProof(async (p) => {
    expect(await p.start(["--namespace", "invalid/name"]).exited).toBe(1);
    expect(await p.trace()).toEqual([]);
  });
}, 15_000);
