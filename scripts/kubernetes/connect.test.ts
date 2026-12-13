import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseAllDocuments } from "yaml";
import upstream from "../../upstream.json";
import { connectArguments, localAccessConfiguration } from "./connect";

const options = connectArguments(["--namespace", "owned-proof", "--release", "proof"]);
const split = (s: string) => s.split(" ");

function configuration(port = 58000) {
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
      KABIRO_BASE_URL: `http://127.0.0.1:${port}`,
      KABIRO_FORGEJO_PUBLIC_URL: "https://git.owned-test.invalid",
    },
  };
}
type Config = ReturnType<typeof configuration>;

test("local access accepts the shipped native local chart without proxying its Forge TLS origin", async () => {
  const chartDir = resolve(import.meta.dir, "../../deploy/helm/kabiro");
  const sets = [
    `image=registry.example.invalid/kabiro@sha256:${"a".repeat(64)}`,
    `developerIDE.image=registry.example.invalid/developer-ide@sha256:${"b".repeat(64)}`,
    "substrate.workspaceConfigurationSecret=owned-native-configuration",
    "substrate.provisionerTokenSecret=owned-native-provisioner",
  ].flatMap((v) => ["--set-string", v]);
  const child = Bun.spawn(
    [
      "helm",
      "template",
      options.release,
      chartDir,
      "--namespace",
      options.namespace,
      "--values",
      join(chartDir, "values.local.yaml"),
      ...sets,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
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
  expect(selected.targets.map((t) => t.role)).toEqual(["Kabiro"]);
  expect(selected.forgejoURL).toBe("https://git.kabiro.example");
  expect(selected.targets.every((t) => t.component !== "forgejo")).toBe(true);
});

test("argument parsing, target mapping, loopback hosts, long release names, and config validation", () => {
  expect(connectArguments([])).toEqual({ namespace: "kabiro", release: "kabiro", context: "" });
  expect(connectArguments(["-n", "owned-proof", "-r", "proof", "--context", "selected"])).toEqual({
    namespace: "owned-proof",
    release: "proof",
    context: "selected",
  });
  for (const args of [
    ["--other", "value"],
    ["--namespace"],
    ["--namespace", "--release"],
    ["-n", "one", "--namespace", "two"],
    ["--namespace", "other/namespace"],
    ["--release", "x".repeat(54)],
    ["--release", "-unsafe"],
    ["--context", "line\nbreak"],
    ["constructor", "value"],
  ])
    expect(() => connectArguments(args)).toThrow();

  const base = configuration();
  const res = localAccessConfiguration(base, options);
  expect(res.uid).toBe(base.metadata.uid);
  expect(res.forgejoURL).toBe(base.data.KABIRO_FORGEJO_PUBLIC_URL);
  expect(res.targets).toMatchObject([
    { service: "proof-kabiro", port: 58000, remotePort: 3000, address: "127.0.0.1" },
  ]);

  const withPort = configuration();
  withPort.data.KABIRO_FORGEJO_PUBLIC_URL = "https://git.owned-test.invalid:443/";
  expect(localAccessConfiguration(withPort, options).forgejoURL).toBe(
    "https://git.owned-test.invalid",
  );

  for (const [host, addr] of [
    ["localhost", "127.0.0.1"],
    ["[::1]", "::1"],
  ] as const) {
    const v = configuration();
    v.data.KABIRO_BASE_URL = v.data.KABIRO_BASE_URL.replace("127.0.0.1", host);
    expect(localAccessConfiguration(v, options).targets[0]?.address).toBe(addr);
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

  const reject = (mutate: (v: Config) => void, msg?: string) => {
    const v = configuration();
    mutate(v);
    expect(() => localAccessConfiguration(v, options)).toThrow(msg);
  };
  for (const m of [
    (v: Config) => (v.metadata.uid = ""),
    (v: Config) => (v.metadata.name = "other-config"),
    (v: Config) => (v.metadata.namespace = "other"),
    (v: Config) => (v.metadata.labels["app.kubernetes.io/instance"] = "other"),
    (v: Config) => (v.metadata.labels["app.kubernetes.io/name"] = "other"),
    (v: Config) => (v.metadata.labels["app.kubernetes.io/managed-by"] = "other"),
    (v: Config) => (v.data.KABIRO_HELM_RELEASE = "other"),
    (v: Config) => (v.data.NODE_ENV = "production"),
  ])
    reject(m);
  for (const u of split(
    "http://example.com:58000 http://127.0.0.2:58000 https://127.0.0.1:58000 http://user:password@127.0.0.1:58000 http://127.0.0.1:58000/other http://127.0.0.1:58000/?other http://127.0.0.1:58000/#other",
  ))
    reject((v) => (v.data.KABIRO_BASE_URL = u));
  for (const u of split(
    "http://git.owned-test.invalid http://127.0.0.1:58001 https://127.0.0.1 https://[::1] https://localhost https://git.localhost https://git.owned-test.invalid:8443 https://user:password@git.owned-test.invalid https://git.owned-test.invalid/api https://git.owned-test.invalid/?secret=value https://git.owned-test.invalid/#fragment",
  ))
    reject((v) => (v.data.KABIRO_FORGEJO_PUBLIC_URL = u), "HTTPS DNS origin");
});

async function waitFor(predicate: () => boolean | Promise<boolean>, detail: string, ms = 5_000) {
  const deadline = Date.now() + ms;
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
  const file = (n: string) => join(dir, n);
  const reservation = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response("ok"),
  });
  if (reservation.port === undefined) throw new Error("Owned TCP listener has no port");
  const value = configuration(reservation.port);
  await reservation.stop(true);
  await writeFile(file("config.json"), JSON.stringify(value));
  await writeFile(file("trace.jsonl"), "");
  await writeFile(file("http.jsonl"), "");
  await writeFile(
    file("pinned-kubectl"),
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
    file("mise"),
    `#!${process.execPath}\nif (process.argv.slice(2).join(" ") !== "which kubectl") process.exit(2);\nconsole.log(${JSON.stringify(file("pinned-kubectl"))});\n`,
    { mode: 0o700 },
  );
  await writeFile(
    file("kubectl"),
    `#!${process.execPath}\nif (process.env.FAKE_SHADOW_KUBECTL) { console.error("An unrelated PATH kubectl must not run"); process.exit(2); }\nawait import(${JSON.stringify(file("pinned-kubectl"))});\n`,
    { mode: 0o700 },
  );
  let child: ReturnType<typeof Bun.spawn> | undefined;
  let output = "";
  let error = "";
  let settled: Promise<number> | undefined;
  const capture = async (s: ReadableStream<Uint8Array>, append: (t: string) => void) => {
    const dec = new TextDecoder();
    for await (const chunk of s) append(dec.decode(chunk, { stream: true }));
  };
  const trace = () => parseJsonLines<{ args: string[]; pid: number }>(file("trace.jsonl"));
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
    requests: () =>
      parseJsonLines<{ method: string; connection: string | null }>(file("http.jsonl")),
    output: () => output,
    error: () => error,
    waitConnected: (ms = 5_000) =>
      waitFor(() => output.includes("Local access connected."), "local connections", ms),
    waitRestored: (ms = 10_000) =>
      waitFor(() => output.includes("Local access restored."), "restored connection", ms),
    update: () => writeFile(file("config.json"), JSON.stringify(value)),
    hang: (pid: number) => writeFile(file("hung-forward"), String(pid)),
    upstreamAvailable: (ok: boolean) =>
      ok
        ? rm(file("upstream-unavailable"), { force: true })
        : writeFile(file("upstream-unavailable"), "1"),
    start(args = ["--namespace", options.namespace, "--release", options.release]) {
      child = Bun.spawn(
        [process.execPath, "--no-env-file", resolve(import.meta.dir, "connect.ts"), ...args],
        {
          env: {
            ...process.env,
            PATH: `${dir}:${process.env["PATH"]}`,
            FAKE_CONFIG: file("config.json"),
            FAKE_TRACE: file("trace.jsonl"),
            FAKE_HTTP_TRACE: file("http.jsonl"),
            FAKE_HANG: file("hung-forward"),
            FAKE_UPSTREAM_UNAVAILABLE: file("upstream-unavailable"),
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

test("CLI connects forward, pins context, uses HEAD/close probes, ignores shadowed PATH, and disconnects only its children", async () => {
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
      expect(fwds).toHaveLength(1);
      expect(fwds.some((c) => c.args.includes("service/proof-forgejo"))).toBe(false);
      expect(p.output()).toContain(`Forgejo: ${p.value.data.KABIRO_FORGEJO_PUBLIC_URL}`);
      for (const c of fwds) {
        expect(c.args.slice(0, 4)).toEqual(["--context", "owned-context", "-n", options.namespace]);
        expect(c.args).toContain("--address");
        expect(c.args).toContain("127.0.0.1");
        expect(c.args).not.toContain("secrets");
      }
      const reqs = await p.requests();
      expect(reqs.length).toBeGreaterThanOrEqual(1);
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
      expect(await p.forwards()).toHaveLength(1);
      expect(p.error()).not.toContain("unrelated PATH");
    },
    { FAKE_SHADOW_KUBECTL: "1" },
  );
}, 10_000);

test("interrupted forward reconnects automatically", () =>
  withProof(async (p) => {
    p.start(["-n", options.namespace, "-r", options.release, "--context", "explicit-context"]);
    await p.waitConnected();
    process.kill((await p.forward("proof-kabiro")).pid, "SIGTERM");
    await p.waitRestored();
    const [calls, fwds] = await Promise.all([p.trace(), p.forwards()]);
    expect(fwds).toHaveLength(2);
    expect(fwds.filter((c) => c.args.includes("service/proof-kabiro"))).toHaveLength(2);
    expect(fwds.filter((c) => c.args.includes("service/proof-forgejo"))).toHaveLength(0);
    expect(
      calls
        .filter((c) => !c.args.includes("version"))
        .every((c) => c.args.includes("explicit-context")),
    ).toBe(true);
    expect(
      calls.every((c) => !c.args.some((a) => split("apply delete exec rollout").includes(a))),
    ).toBe(true);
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
        expect(await p.forwards()).toHaveLength(2);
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
            (await p.forwards()).length > 1,
          "upstream observation instead of local restart",
          10_000,
        );
        expect(await p.forwards()).toHaveLength(1);
        expect(p.output()).not.toContain("connection lost");
        await p.upstreamAvailable(true);
        await p.waitRestored();
        expect(await p.forwards()).toHaveLength(2);
      },
      { KABIRO_CONNECT_TEST_PROBE_MS: "250" },
    ),
  20_000,
);

test.concurrent.each([
  {
    label: "HTTP 503 bootstrap",
    env: { FAKE_HTTP_STATUS: "503" } as Record<string, string>,
    sleepMs: 0,
    forbid: "Kabiro ready",
  },
  {
    label: "slow healthy HTTP",
    env: { KABIRO_CONNECT_TEST_PROBE_MS: "400", FAKE_HTTP_DELAY_MS: "150" } as Record<
      string,
      string
    >,
    sleepMs: 1_200,
    forbid: "connection lost",
  },
])("$label responses do not churn connections", ({ env, sleepMs, forbid }) =>
  withProof(async (p) => {
    p.start();
    await p.waitConnected(10_000);
    if (sleepMs) await Bun.sleep(sleepMs);
    expect(await p.forwards()).toHaveLength(1);
    expect(p.output()).not.toContain(forbid);
  }, env),
);

test.each(["uid", "local", "Forge TLS"] as const)(
  "reconnection refuses silent %s identity or address changes on the installation",
  (scope) =>
    withProof(async (p) => {
      const cmd = p.start();
      await p.waitConnected();
      if (scope === "uid") p.value.metadata.uid = "another-installation";
      else if (scope === "Forge TLS")
        p.value.data.KABIRO_FORGEJO_PUBLIC_URL = "https://other.owned-test.invalid";
      else
        p.value.data.KABIRO_BASE_URL = p.value.data.KABIRO_BASE_URL.replace(
          "127.0.0.1",
          "localhost",
        );
      await p.update();
      process.kill((await p.forward()).pid, "SIGTERM");
      expect(await cmd.exited).toBe(1);
      expect(p.error()).toContain("installation identity or addresses changed");
      expect(await p.forwards()).toHaveLength(1);
    }),
);

type ExitCase = {
  label: string;
  args?: string[];
  env?: Record<string, string>;
  code: number;
  out?: string;
  err?: string;
  trace?: "empty" | "version";
};
test.each<ExitCase>([
  {
    label: "pin mismatch",
    env: { FAKE_KUBECTL_VERSION: "v1.33.9" },
    code: 1,
    err: `kubectl v${upstream.kubectl.version}`,
    trace: "version",
  },
  {
    label: "service failure",
    env: { FAKE_FAIL_SERVICE: "proof-kabiro" },
    code: 1,
    err: "Kabiro connection failed",
  },
  { label: "help", args: ["--help"], code: 0, out: "Ctrl+C", trace: "empty" },
  { label: "invalid args", args: ["--namespace", "invalid/name"], code: 1, trace: "empty" },
])("CLI startup handles $label", ({ args, env, code, out, err, trace }) =>
  withProof(async (p) => {
    expect(await p.start(args).exited).toBe(code);
    if (out) expect(p.output()).toContain(out);
    if (err) expect(p.error()).toContain(err);
    if (code !== 0) expect(p.output()).not.toContain("Local access connected.");
    if (trace === "empty") expect(await p.trace()).toEqual([]);
    if (trace === "version")
      expect((await p.trace()).every((c) => c.args.includes("version"))).toBe(true);
  }, env),
);

test("occupied port and silent forward exit cleanly", async () => {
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
      await waitFor(async () => (await p.forwards()).length === 1, "forward subprocesses");
      expect(p.output()).not.toContain("Local access connected.");
      cmd.process.kill("SIGTERM");
      expect(await cmd.exited).toBe(0);
    },
    { FAKE_SILENT_SERVICE: "proof-kabiro" },
  );
}, 10_000);
