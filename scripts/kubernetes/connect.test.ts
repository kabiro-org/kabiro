import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseAllDocuments } from "yaml";
import { spawnText } from "../../test/fixtures/integration-helpers";
import { connectArguments, localAccessConfiguration } from "./connect";

const options = connectArguments(["-n", "owned-proof", "-r", "proof"]);
const makeConfig = (port = 58000) => ({
  data: {
    NODE_ENV: "development",
    KABIRO_HELM_RELEASE: "proof",
    KABIRO_BASE_URL: `http://127.0.0.1:${port}`,
    KABIRO_FORGEJO_PUBLIC_URL: "https://git.owned-test.invalid",
  },
});

test("argument parsing, chart config compatibility, loopback hosts, and validation", async () => {
  expect(connectArguments([])).toEqual({ namespace: "kabiro", release: "kabiro", context: "" });
  expect(connectArguments(["-n", "ns-1", "-r", "rel-1", "--context", "ctx"])).toEqual({
    namespace: "ns-1",
    release: "rel-1",
    context: "ctx",
  });
  for (const bad of [
    ["--other", "v"],
    ["--namespace"],
    ["-n", "a", "--namespace", "b"],
    ["--namespace", "bad/ns"],
    ["--release", "x".repeat(54)],
    ["--context", "a\nb"],
  ])
    expect(() => connectArguments(bad)).toThrow();

  const chartDir = resolve(import.meta.dir, "../../deploy/helm/kabiro");
  const { stdout, stderr, exitCode } = await spawnText([
    "helm",
    "template",
    options.release,
    chartDir,
    "--namespace",
    options.namespace,
    "--values",
    join(chartDir, "values.local.yaml"),
    "--set-string",
    `image=registry.example/kabiro@sha256:${"a".repeat(64)}`,
    "--set-string",
    `developerIDE.image=registry.example/ide@sha256:${"b".repeat(64)}`,
    "--set-string",
    "substrate.workspaceConfigurationSecret=ws",
    "--set-string",
    "substrate.provisionerTokenSecret=prov",
  ]);
  expect(exitCode, stderr).toBe(0);
  const cm = parseAllDocuments(stdout)
    .map((d) => d.toJSON())
    .find((d) => d?.kind === "ConfigMap" && d.metadata?.name === "proof-config");
  expect(localAccessConfiguration(cm, options)).toMatchObject({
    forgejoURL: "https://git.kabiro.example",
    targets: [{ role: "Kabiro", service: "proof-kabiro", remotePort: 3000 }],
  });

  for (const [host, addr] of [
    ["localhost", "127.0.0.1"],
    ["[::1]", "::1"],
  ] as const) {
    const cfg = { data: { ...makeConfig().data, KABIRO_BASE_URL: `http://${host}:58000` } };
    expect(localAccessConfiguration(cfg, options).targets[0]?.address).toBe(addr);
  }
  for (const patch of [
    { NODE_ENV: "production" },
    { KABIRO_HELM_RELEASE: "other" },
    { KABIRO_BASE_URL: "http://example.com:58000" },
    { KABIRO_FORGEJO_PUBLIC_URL: "http://git.example" },
    { KABIRO_FORGEJO_PUBLIC_URL: "https://127.0.0.1" },
  ])
    expect(() =>
      localAccessConfiguration({ data: { ...makeConfig().data, ...patch } }, options),
    ).toThrow();
});

test("CLI connects, heals hung probes, detects occupied ports, and handles errors", async () => {
  const script = `#!${process.execPath}
import { appendFileSync, existsSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_TRACE, JSON.stringify({ args, pid: process.pid }) + "\\n");
if (args.includes("current-context")) console.log("owned-ctx");
else if (args.includes("configmap")) console.log(readFileSync(process.env.FAKE_CONFIG, "utf8"));
else if (args.includes("port-forward")) {
  if (process.env.FAKE_FAIL) { console.error("fail"); process.exit(1); }
  const [lp, rp] = args.at(-1).split(":");
  let s;
  try {
    s = Bun.serve({ hostname: args[args.indexOf("--address") + 1], port: Number(lp), fetch: () =>
      existsSync(process.env.FAKE_HANG) && readFileSync(process.env.FAKE_HANG, "utf8") === String(process.pid) ? new Promise(() => {}) : new Response("ok") });
  } catch { console.error("address already in use"); process.exit(1); }
  const q = async () => { await s.stop(true); process.exit(0); };
  process.on("SIGTERM", q); process.on("SIGINT", q);
  console.log(\`Forwarding from 127.0.0.1:\${lp} -> \${rp}\`);
} else process.exit(2);`;

  async function runCase(
    extraEnv: Record<string, string>,
    fn: (c: {
      dir: string;
      port: number;
      start: (args?: string[]) => { exited: Promise<number>; child: Bun.Subprocess };
      out: () => string;
      err: () => string;
      forwards: () => Promise<Array<{ pid: number }>>;
      waitOut: (s: string) => Promise<void>;
    }) => Promise<void>,
  ) {
    const dir = await mkdtemp(join(tmpdir(), "kabiro-connect-"));
    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
    const port = probe.port ?? 0;
    await probe.stop(true);
    await writeFile(join(dir, "config.json"), JSON.stringify(makeConfig(port)));
    await writeFile(join(dir, "trace.jsonl"), "");
    await writeFile(join(dir, "kubectl"), script, { mode: 0o700 });
    let child: Bun.Subprocess | undefined;
    let out = "";
    let err = "";
    let exited: Promise<number> | undefined;
    const forwards = async () =>
      (await readFile(join(dir, "trace.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { args: string[]; pid: number })
        .filter((e) => e.args.includes("port-forward"));
    const drain = async (s: ReadableStream<Uint8Array>, cb: (t: string) => void) => {
      const dec = new TextDecoder();
      for await (const c of s) cb(dec.decode(c, { stream: true }));
    };
    try {
      await fn({
        dir,
        port,
        forwards,
        out: () => out,
        err: () => err,
        async waitOut(needle) {
          for (const end = Date.now() + 8_000; Date.now() < end; await Bun.sleep(20))
            if (out.includes(needle)) return;
          throw new Error(`Missing ${needle}; out=${out} err=${err}`);
        },
        start(args = ["-n", options.namespace, "-r", options.release]) {
          const env = {
            ...process.env,
            PATH: `${dir}:${process.env["PATH"]}`,
            FAKE_CONFIG: join(dir, "config.json"),
            FAKE_TRACE: join(dir, "trace.jsonl"),
            FAKE_HANG: join(dir, "hang"),
            ...extraEnv,
          };
          child = Bun.spawn(
            [process.execPath, "--no-env-file", resolve(import.meta.dir, "connect.ts"), ...args],
            {
              env,
              stdin: "ignore",
              stdout: "pipe",
              stderr: "pipe",
            },
          );
          exited = Promise.all([
            child.exited,
            drain(child.stdout as ReadableStream<Uint8Array>, (t) => {
              out += t;
            }),
            drain(child.stderr as ReadableStream<Uint8Array>, (t) => {
              err += t;
            }),
          ]).then(([c]) => c);
          return { exited, child };
        },
      });
    } finally {
      if (child?.exitCode === null) child.kill("SIGTERM");
      await exited;
      for (const f of await forwards()) {
        try {
          process.kill(f.pid, "SIGKILL");
        } catch {}
      }
      await rm(dir, { recursive: true, force: true });
    }
  }

  await runCase({ KABIRO_CONNECT_TEST_PROBE_MS: "150" }, async (c) => {
    const cmd = c.start();
    await c.waitOut("Local access connected.");
    await writeFile(join(c.dir, "hang"), String((await c.forwards())[0]?.pid ?? ""));
    await c.waitOut("Local access restored.");
    expect(await c.forwards()).toHaveLength(2);
    cmd.child.kill("SIGINT");
    expect(await cmd.exited).toBe(0);
  });
  await runCase({ FAKE_FAIL: "1" }, async (c) => {
    expect(await c.start().exited).toBe(1);
    expect(c.err()).toContain("Kabiro connection failed");
  });
  await runCase({}, async (c) => {
    const busy = Bun.serve({
      hostname: "127.0.0.1",
      port: c.port,
      fetch: () => new Response("busy"),
    });
    try {
      expect(await c.start().exited).toBe(1);
      expect(c.err()).toContain("already in use");
    } finally {
      await busy.stop(true);
    }
  });
  await runCase({}, async (c) => {
    expect(await c.start(["--help"]).exited).toBe(0);
    expect(c.out()).toContain("Ctrl+C");
  });
}, 20_000);
