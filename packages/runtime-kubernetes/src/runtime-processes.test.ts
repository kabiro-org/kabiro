import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer as createHTTPServer, request as httpRequest } from "node:http";
import { connect, createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import {
  openCodeModelConfiguration,
  runtimeAgentProcess,
  runtimeVerificationProcess,
} from "./agent-process";

type RunnerObs = { argv: string[]; cwd: string; config: string; env: Record<string, string> };

const UNTRUSTED_ENV = {
  BUN_OPTIONS: "--preload=/project/untrusted.mjs",
  BUN_INSPECT: "1",
  BUN_INSPECT_CONNECT_TO: "ws://127.0.0.1:9999",
  BUN_CONFIG_VERBOSE_FETCH: "curl",
  NODE_OPTIONS: "--require=/project/untrusted.cjs",
  LD_PRELOAD: "",
  LD_AUDIT: "",
  LD_LIBRARY_PATH: "/project/untrusted-libraries",
  LD_DEBUG: "libs",
} as const;

const SANITIZED_KEYS = [...Object.keys(UNTRUSTED_ENV), "NODE_PATH", "KABIRO_RUNNER_CONFIG"];

const SOL_METADATA = (name: string) => ({
  name,
  capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
  limit: { context: 1_050_000, input: 922_000, output: 128_000 },
});

async function eventually<T>(read: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + 3000;
  while (true) {
    try {
      return await read();
    } catch (error) {
      if (Date.now() >= deadline) throw error;
      await Bun.sleep(20);
    }
  }
}

async function freePort(): Promise<number> {
  const srv = createNetServer();
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const addr = srv.address();
  if (!addr || typeof addr === "string") throw new Error("Health port missing");
  await new Promise<void>((r, j) => srv.close((e) => (e ? j(e) : r())));
  return addr.port;
}

async function writeFakeLibcBuns(tools: string, activeLibc: string, body: (c: string) => string) {
  for (const c of ["glibc", "musl"]) {
    const dir = join(tools, "opt/kabiro/opencode", c);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "bun"), body(c === activeLibc ? `${c}:0` : `${c}:1`), {
      mode: 0o555,
    });
  }
}

async function withVerification(
  opts: {
    libc?: "glibc" | "musl" | "unsupported";
    runner?: "success" | "failure" | "signal" | "missing";
    publication?: boolean;
    handle?: string;
  },
  check: (f: {
    child: ReturnType<typeof Bun.spawn>;
    stderr: Promise<string>;
    root: string;
    workspace: string;
    port: number;
    obs: () => Promise<RunnerObs>;
  }) => Promise<void>,
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "kabiro-native-verification-")));
  let child: ReturnType<typeof Bun.spawn> | undefined;
  try {
    const bun = Bun.which("bun");
    if (!bun) throw new Error("Pinned host Bun missing");
    const workspace = join(root, 'Work\'s "selected" checkout', "project");
    const tools = join(root, "tools");
    const home = join(root, "home");
    const projectBin = join(root, "project-bin");
    for (const d of [workspace, home, projectBin, join(tools, "usr/local/bin")])
      await mkdir(d, { recursive: true });
    await writeFile(
      join(projectBin, "bun"),
      '#!/bin/sh\nprintf project-bun > "$OWNED_PROJECT_BUN"\nexit 91\n',
      { mode: 0o555 },
    );
    const guard = `test -z "${[...Object.keys(UNTRUSTED_ENV), "NODE_PATH"].map((k) => `\${${k}+x}`).join("")}" || exit 92`;
    await writeFakeLibcBuns(tools, opts.libc ?? "glibc", (tag) => {
      const [c, exitCode] = tag.split(":");
      return `#!/bin/sh
if [ "$1" = --version ]; then
  printf '%s %s\\n' '${c}' "$1" >> "$OWNED_RUNTIME_CALLS"
  ${guard}
  exit ${exitCode}
fi
printf '%s %s %s %s %s\\n' '${c}' "$1" "$2" "$3" "$4" >> "$OWNED_RUNTIME_CALLS"
${guard}
export OWNED_NATIVE_RUNTIME=${c}
exec "$OWNED_HOST_BUN" "$@"
`;
    });
    if (opts.runner !== "missing")
      await writeFile(
        join(tools, "usr/local/bin/forgejo-runner"),
        `#!${bun}
const fs = require("node:fs"), argv = process.argv.slice(2);
fs.writeFileSync(process.env.OWNED_RUNNER_OBSERVATION, JSON.stringify({ argv, cwd: process.cwd(), env: process.env, config: fs.readFileSync(argv[argv.length - 1], "utf8") }));
console.log("owned runner stdout"); console.error("owned runner stderr");
if (process.env.OWNED_RUNNER_MODE === "signal") process.kill(process.pid, "SIGTERM");
else process.exit(process.env.OWNED_RUNNER_MODE === "failure" ? 17 : 0);
`,
        { mode: 0o555 },
      );
    const port = await freePort();
    const proc = runtimeVerificationProcess({
      forgeURL: "https://forge.example",
      runnerUUID: "owned-runner-uuid",
      runnerToken: "owned-runner-token",
      runnerLabel: opts.publication ? "kabiro-publication" : "kabiro-verification",
      ...(opts.handle === undefined ? {} : { handle: opts.handle }),
      ...(opts.publication
        ? {
            publication: {
              id: "owned-release",
              version: "1.2.3",
              credentialURL: "https://kabiro.example/internal/releases/owned/credentials",
              credentialToken: "owned-publication-token",
              registryURL: "https://registry.example:444",
            },
          }
        : {}),
    });
    const cmd = Bun.spawn(
      proc.command.map((p) =>
        p
          .replaceAll("/opt/kabiro-tools", tools)
          .replace('server.listen(4500, "127.0.0.1")', `server.listen(${port}, "127.0.0.1")`),
      ),
      {
        cwd: workspace,
        env: {
          PATH: `${projectBin}:${Bun.env["PATH"]}`,
          HOME: home,
          ...proc.env,
          ...UNTRUSTED_ENV,
          NODE_PATH: projectBin,
          HTTP_PROXY: "http://owned-proxy.invalid:3128",
          HTTPS_PROXY: "http://owned-proxy.invalid:3128",
          NO_PROXY: "127.0.0.1",
          OWNED_HOST_BUN: bun,
          OWNED_RUNTIME_CALLS: join(root, "runtime-calls"),
          OWNED_PROJECT_BUN: join(root, "project-bun-used"),
          OWNED_RUNNER_OBSERVATION: join(root, "runner.json"),
          OWNED_RUNNER_MODE: opts.runner ?? "success",
        },
        stdout: "ignore",
        stderr: "pipe",
        timeout: 5000,
      },
    );
    child = cmd;
    await check({
      child: cmd,
      stderr: new Response(cmd.stderr).text(),
      root,
      workspace,
      port,
      obs: () => eventually(() => Bun.file(join(root, "runner.json")).json() as Promise<RunnerObs>),
    });
    expect(await Bun.file(join(root, "project-bun-used")).exists()).toBe(false);
  } finally {
    child?.kill();
    await child?.exited;
    await rm(root, { recursive: true, force: true });
  }
}

describe("native Verification and Publication processes", () => {
  test.each(["glibc", "musl"] as const)(
    "executes mounted %s Bun and one exact job, retaining completed channel",
    async (libc) => {
      const handle = 'owned exact job "attempt"; not-a-shell-command';
      await withVerification({ libc, handle, publication: true }, async (f) => {
        const r = await f.obs();
        expect(r.argv).toEqual([
          "one-job",
          "--wait",
          "--handle",
          handle,
          "--config",
          join(f.root, "home/.kabiro-runner/config.yml"),
        ]);
        expect(r.cwd).toBe(f.workspace);
        expect(r.env).toMatchObject({
          OWNED_NATIVE_RUNTIME: libc,
          HTTP_PROXY: "http://owned-proxy.invalid:3128",
          HTTPS_PROXY: "http://owned-proxy.invalid:3128",
          NODE_USE_ENV_PROXY: "1",
          KABIRO_CHECKOUT_ROOT: f.workspace,
          KABIRO_RELEASE_SOURCE: f.workspace,
        });
        for (const k of SANITIZED_KEYS) expect(r.env).not.toHaveProperty(k);
        const cfg = parse(r.config);
        expect(cfg.runner).toMatchObject({
          capacity: 1,
          timeout: "30m",
          shutdown_timeout: "1m",
          envs: {
            NODE_USE_ENV_PROXY: "1",
            KABIRO_CHECKOUT_ROOT: f.workspace,
            KABIRO_RELEASE_SOURCE: f.workspace,
            KABIRO_RELEASE_ID: "owned-release",
            KABIRO_RELEASE_VERSION: "1.2.3",
            KABIRO_RELEASE_CREDENTIAL_TOKEN: "owned-publication-token",
            KABIRO_RELEASE_CREDENTIAL_URL:
              "https://kabiro.example/internal/releases/owned/credentials",
            KABIRO_RELEASE_REGISTRY: "registry.example:444",
            KABIRO_RELEASE_REGISTRY_URL: "https://registry.example:444",
          },
        });
        expect(cfg.server.connections.kabiro).toEqual({
          url: "https://forge.example",
          uuid: "owned-runner-uuid",
          token: "owned-runner-token",
          fetch_interval: "1s",
          labels: ["kabiro-publication:host", "kabiro-release-owned-release:host"],
        });
        expect([cfg.cache.enabled, cfg.host.workdir_parent]).toEqual([
          false,
          "/tmp/kabiro-actions",
        ]);
        expect(await readFile(join(f.root, "runtime-calls"), "utf8")).toBe(
          `${libc === "musl" ? "glibc --version\n" : ""}${libc} --version\n${libc} --config=/dev/null --no-env-file --no-install -e\n`,
        );
        await eventually(async () => {
          const log = join(f.root, "home/.kabiro-runner/runner.log");
          expect(await readFile(log, "utf8")).toBe("owned runner stdout\nowned runner stderr\n");
          expect((await stat(log)).mode & 0o777).toBe(0o600);
        });
        const health = `http://127.0.0.1:${f.port}`;
        await eventually(async () => expect((await fetch(`${health}/health`)).status).toBe(200));
        expect((await fetch(`${health}/not-health`)).status).toBe(404);
        await Bun.sleep(50);
        expect(f.child.exitCode).toBeNull();
        expect((await stat(r.argv.at(-1) as string)).mode & 0o777).toBe(0o600);
        f.child.kill();
        await f.child.exited;
        expect(await f.stderr).toBe("");
      });
    },
  );

  test("handles plain verification cwd and refuses unsupported ABI", async () => {
    await withVerification({}, async (f) => {
      const r = await f.obs();
      expect(r.argv).toEqual([
        "one-job",
        "--wait",
        "--config",
        join(f.root, "home/.kabiro-runner/config.yml"),
      ]);
      expect([r.cwd, r.env["KABIRO_CHECKOUT_ROOT"]]).toEqual([f.workspace, f.workspace]);
      const cfg = parse(r.config);
      expect(cfg.runner.envs).toEqual({ KABIRO_CHECKOUT_ROOT: f.workspace });
      expect(cfg.host.workdir_parent).toBe("/tmp/kabiro-actions");
      expect(Object.keys(r.env).filter((k) => k.startsWith("KABIRO_RELEASE_"))).toEqual([]);
    });

    await withVerification({ libc: "unsupported" }, async (f) => {
      expect(await f.child.exited).toBe(1);
      expect(await f.stderr).toContain(
        "Kabiro bun requires the read-only tools image and a supported glibc or musl Project runtime.",
      );
      expect(await readFile(join(f.root, "runtime-calls"), "utf8")).toBe(
        "glibc --version\nmusl --version\n",
      );
      expect(await Bun.file(join(f.root, "runner.json")).exists()).toBe(false);
    });
  });

  test.each(["failure", "signal", "missing"] as const)(
    "fails closed on runner %s",
    async (runner) => {
      await withVerification({ runner, handle: "owned-exact-job" }, async (f) => {
        expect(await f.child.exited).toBe(1);
        expect(await f.stderr).toContain("Verification runner failed; inspect its runtime log");
        if (runner === "missing")
          expect(await Bun.file(join(f.root, "runner.json")).exists()).toBe(false);
        else
          expect((await f.obs()).argv.slice(0, 4)).toEqual([
            "one-job",
            "--wait",
            "--handle",
            "owned-exact-job",
          ]);
        await expect(
          fetch(`http://127.0.0.1:${f.port}/health`, { signal: AbortSignal.timeout(500) }),
        ).rejects.toThrow();
      });
    },
  );

  test("publication uses admitted egress proxy and scopes release capabilities", async () => {
    const pub = runtimeVerificationProcess({
      forgeURL: "https://forge.example",
      runnerUUID: crypto.randomUUID(),
      runnerToken: "owned-runner-token",
      runnerLabel: "kabiro-publication",
      handle: "specific-job-attempt",
      publication: {
        id: crypto.randomUUID(),
        version: "1.2.3",
        credentialURL: "https://kabiro.example/internal/releases/owned/credentials",
        credentialToken: "owned-task-attestation-token",
      },
    });
    expect([pub.name, pub.env.KABIRO_RUNNER_HANDLE, pub.env.KABIRO_RELEASE_REGISTRY]).toEqual([
      "verification",
      "specific-job-attempt",
      "forge.example",
    ]);
    const pubCfg = parse(pub.env.KABIRO_RUNNER_CONFIG);
    expect(pubCfg.runner.capacity).toBe(1);
    expect(pubCfg.runner.envs).toMatchObject({
      NODE_USE_ENV_PROXY: "1",
      KABIRO_RELEASE_VERSION: "1.2.3",
      KABIRO_RELEASE_CREDENTIAL_TOKEN: "owned-task-attestation-token",
    });
    expect(pubCfg.runner.envs).not.toHaveProperty("KABIRO_RELEASE_SOURCE");
    expect(pubCfg.runner.envs).not.toHaveProperty("KABIRO_RUNNER_CONFIG");
    expect(pubCfg.server.connections.kabiro.token).toBe("owned-runner-token");
    expect(pub.command.join(" ")).toContain('"one-job", "--wait"');
    expect(pub.command.join(" ")).toContain("--handle");
    expect(JSON.stringify(pub)).not.toMatch(
      /\/workspace\/project|KABIRO_AUTH_SECRET|PROJECT_ENVIRONMENT_SECRET|forgejo-runner daemon|theia/,
    );

    const ver = runtimeVerificationProcess({
      forgeURL: "https://forge.example",
      runnerUUID: crypto.randomUUID(),
      runnerToken: "owned-runner-token",
      runnerLabel: "kabiro-verification",
      handle: "owned-exact-job",
    });
    expect(ver.env.KABIRO_RUNNER_HANDLE).toBe("owned-exact-job");
    expect(parse(ver.env.KABIRO_RUNNER_CONFIG).server.connections.kabiro.labels).toEqual([
      "kabiro-verification:host",
    ]);
    expect(JSON.stringify(ver.env)).not.toContain("KABIRO_RELEASE_");

    const requests: string[] = [];
    const sockets = new Set<{ destroy(): unknown }>();
    const origin = createHTTPServer((req, res) => {
      res.writeHead(req.url === "/owned" ? 200 : 403).end("owned-publication-proxy");
    });
    await new Promise<void>((r) => origin.listen(0, "127.0.0.1", r));
    const oAddr = origin.address();
    if (!oAddr || typeof oAddr === "string") throw Error("Origin listener missing");
    const proxy = createHTTPServer((req, res) => {
      const target = req.url ? new URL(req.url) : null;
      if (target?.host !== "publication.invalid") return void res.writeHead(403).end();
      requests.push(`${target.hostname}:${target.port || "80"}`);
      const up = httpRequest(
        {
          host: "127.0.0.1",
          port: oAddr.port,
          method: req.method,
          path: `${target.pathname}${target.search}`,
        },
        (upRes) => {
          res.writeHead(upRes.statusCode ?? 502, upRes.headers);
          upRes.pipe(res);
        },
      );
      up.once("error", () => res.writeHead(502).end());
      req.pipe(up);
    });
    proxy.on("connect", (req, sock, head) => {
      requests.push(req.url ?? "");
      if (req.url !== "publication.invalid:80")
        return void sock.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      const up = connect(oAddr.port, "127.0.0.1", () => {
        sock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) up.write(head);
        sock.pipe(up);
        up.pipe(sock);
      });
      sockets.add(sock);
      sockets.add(up);
      sock.once("error", () => up.destroy());
      up.once("error", () => sock.destroy());
    });
    await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
    try {
      const addr = proxy.address();
      if (!addr || typeof addr === "string") throw Error("Proxy listener missing");
      const ch = Bun.spawn(
        [
          "node",
          "--input-type=module",
          "-e",
          'const r = await fetch("http://publication.invalid/owned"); if (!r.ok) process.exit(2); console.log(await r.text());',
        ],
        {
          env: {
            PATH: Bun.env["PATH"],
            ...pubCfg.runner.envs,
            HTTP_PROXY: `http://127.0.0.1:${addr.port}`,
            NO_PROXY: "",
          },
          stdout: "pipe",
          stderr: "pipe",
          timeout: 5000,
        },
      );
      const [exit, stdout] = await Promise.all([ch.exited, new Response(ch.stdout).text()]);
      await new Response(ch.stderr).text();
      expect([exit, stdout.trim(), requests]).toEqual([
        0,
        "owned-publication-proxy",
        ["publication.invalid:80"],
      ]);
    } finally {
      for (const s of sockets) s.destroy();
      origin.closeAllConnections();
      await new Promise<void>((r, j) => proxy.close((e) => (e ? j(e) : r())));
      await new Promise<void>((r, j) => origin.close((e) => (e ? j(e) : r())));
    }
  });
});

describe("native Agent process and OpenCode model configuration", () => {
  const baseAgent = {
    modelBaseURL: "https://kabiro.test/model",
    modelToken: "owned",
    modelID: "owned",
    modelIDs: ["owned"],
    browserURL: "https://kabiro.test/browser",
    browserToken: "owned",
  };

  test("starts from read-only tools mount with sanitized env and resolves Git DB across subdirs", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "kabiro-native-agent-")));
    try {
      const ws = join(root, "project");
      const tools = join(root, "tools");
      await mkdir(ws);
      expect(
        await Bun.spawn(["git", "init", "--quiet", ws], { stdout: "ignore", stderr: "pipe" })
          .exited,
      ).toBe(0);
      await writeFakeLibcBuns(tools, "musl", (tag) => {
        const [, exitCode] = tag.split(":");
        return `#!/bin/sh\nif [ "$1" = --version ]; then exit ${exitCode}; fi\ntest -z "\${BUN_OPTIONS-}" && test -z "\${BUN_INSPECT_CONNECT_TO-}" && test -z "\${BUN_CONFIG_VERBOSE_FETCH-}" && test -z "\${NODE_OPTIONS-}" && test -z "\${LD_PRELOAD-}" && test -z "\${LD_DEBUG-}" || exit 9\nprintf '%s\\n' "$@" "$OPENCODE_DB" "$KABIRO_NATIVE_LIBC"\n`;
      });
      const proc = runtimeAgentProcess(baseAgent);
      const cmd = Bun.spawn(
        proc.command.map((p) => p.replaceAll("/opt/kabiro-tools", tools)),
        {
          cwd: ws,
          env: { ...globalThis.process.env, ...proc.env, ...UNTRUSTED_ENV },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [exit, out, err] = await Promise.all([
        cmd.exited,
        new Response(cmd.stdout).text(),
        new Response(cmd.stderr).text(),
      ]);
      expect({ exit, err }).toEqual({ exit: 0, err: "" });
      expect(out.trim().split("\n")).toEqual([
        "--config=/dev/null",
        "--no-env-file",
        "--no-install",
        join(tools, "opt/kabiro/opencode/server/server.mjs"),
        join(ws, ".git/kabiro-opencode.db"),
        "musl",
      ]);

      const startup = proc.command[2]?.split("\n")[0];
      if (!startup) throw new Error("Missing startup command");
      for (const folder of ["", "services/python", "folder with spaces/backend"]) {
        const cwd = join(ws, folder);
        await mkdir(cwd, { recursive: true });
        const sub = Bun.spawn(["sh", "-c", `${startup}; printf %s "$OPENCODE_DB"`], {
          cwd,
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(await sub.exited).toBe(0);
        expect(await new Response(sub.stdout).text()).toBe(join(ws, ".git/kabiro-opencode.db"));
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test.each([undefined, "medium", "high"] as const)(
    "retains admitted configuration and scoped capabilities (effort=%p)",
    (effort) => {
      const agent = {
        ...baseAgent,
        modelBaseURL: "https://kabiro.test/internal/model/owned/v1",
        modelToken: "owned-generation-model-token",
        modelID: "gpt-5.6-terra",
        modelIDs: ["gpt-5.6-terra", "approved-alternative", "gpt-6.1-sol"],
        ...(effort ? { reasoningEffort: effort } : {}),
        browserURL: "https://kabiro.test/internal/build-browser/owned",
        browserToken: "owned-generation-browser-token",
      };
      const proc = runtimeAgentProcess(agent);
      expect([proc.name, ...proc.command.slice(0, 2)]).toEqual(["agent", "sh", "-c"]);
      const cmd = proc.command[2];
      for (const snippet of [
        "/opt/kabiro-tools/opt/kabiro/opencode/$kabiro_libc/bun",
        'export KABIRO_NATIVE_LIBC="$kabiro_libc"',
        'exec "$kabiro_runtime" --config=/dev/null --no-env-file --no-install /opt/kabiro-tools/opt/kabiro/opencode/server/server.mjs',
        "git_dir=$(git rev-parse --absolute-git-dir)",
        'OPENCODE_DB="$git_dir/kabiro-opencode.db"',
      ])
        expect(cmd).toContain(snippet);
      expect(cmd).not.toMatch(/\/workspace\/project|opencode web|\.config\/opencode/);
      expect([
        proc.env.OPENCODE_PASSWORD,
        proc.env.KABIRO_BUILD_BROWSER_URL,
        proc.env.KABIRO_BUILD_BROWSER_TOKEN,
      ]).toEqual([agent.modelToken, agent.browserURL, agent.browserToken]);
      expect(proc.env).not.toHaveProperty("KABIRO_BUILD_BROWSER_COMMAND");
      const cfg = JSON.parse(proc.env.KABIRO_OPENCODE_CONFIG);
      const prov = cfg.providers.kabiro;
      expect([cfg.skills, prov.env, prov.websocket, prov.package]).toEqual([
        ["/run/kabiro-skills/admitted"],
        ["KABIRO_OPENCODE_TOKEN"],
        undefined,
        effort ? "@opencode/ai/providers/openai/responses" : "@opencode/ai/providers/openai/chat",
      ]);
      expect(prov.settings).toMatchObject({
        transport: "http",
        compaction: { type: "summary" },
        baseURL: agent.modelBaseURL,
        apiKey: agent.modelToken,
        reasoningEffort: effort ?? "none",
      });
      expect(prov.models).toEqual({
        "gpt-5.6-terra": { name: "gpt-5.6-terra" },
        "approved-alternative": { name: "approved-alternative" },
        "gpt-6.1-sol": SOL_METADATA("gpt-6.1-sol"),
      });
      expect(JSON.stringify(proc)).not.toMatch(
        /KABIRO_AUTH_SECRET|KABIRO_MODEL_API_KEY|KABIRO_FORGEJO_TOKEN/,
      );
    },
  );

  test.each([
    ["openai", "gpt-6.1-sol", SOL_METADATA("gpt-6.1-sol")],
    ["openai", "gpt-6.1-sol-2026-09-29", SOL_METADATA("gpt-6.1-sol-2026-09-29")],
    ["openai", "custom-sol-deployment", { name: "custom-sol-deployment" }],
    ["anthropic", "gpt-6.1-sol", { name: "gpt-6.1-sol" }],
  ] as const)("runtimeAgentProcess model metadata(%s, %s)", (provider, id, expected) => {
    const proc = runtimeAgentProcess({
      modelBaseURL: "https://kabiro.test/internal/model/owned",
      modelToken: "tok",
      provider,
      modelID: id,
      modelIDs: [id],
      browserURL: "https://kabiro.test/internal/build-browser/owned",
      browserToken: "btok",
    });
    const cfg = JSON.parse(proc.env.KABIRO_OPENCODE_CONFIG);
    expect(cfg.providers.kabiro.models[id]).toEqual(expected);
  });

  const responses = (reasoningEffort: "medium" | "high" | "xhigh" | "max") => ({
    package: "@opencode/ai/providers/openai/responses",
    settings: { reasoningEffort, store: false, include: ["reasoning.encrypted_content"] },
  });
  test.each<
    [
      Parameters<typeof openCodeModelConfiguration>[0],
      ReturnType<typeof openCodeModelConfiguration>,
    ]
  >([
    [{ modelID: "gpt-6.1-sol", reasoningEffort: "medium" }, responses("medium")],
    [{ modelID: "gpt-6.1-sol", reasoningEffort: "high" }, responses("high")],
    [{ modelID: "gpt-6.1-sol", reasoningEffort: "xhigh" }, responses("xhigh")],
    [{ modelID: "gpt-6.1-sol", reasoningEffort: "max" }, responses("max")],
    [
      { modelID: "gpt-5.6-terra" },
      { package: "@opencode/ai/providers/openai/chat", settings: { reasoningEffort: "none" } },
    ],
    [
      { modelID: "historical-model" },
      { package: "@opencode/ai/providers/openai/chat", settings: {} },
    ],
    [
      { provider: "anthropic", modelID: "native", reasoningEffort: "high" },
      { package: "@opencode/ai/providers/anthropic", settings: {} },
    ],
    [
      { provider: "deepseek", modelID: "native", reasoningEffort: "high" },
      { package: "@opencode/ai/providers/deepseek", settings: {} },
    ],
    [
      { provider: "google", modelID: "native", reasoningEffort: "high" },
      { package: "@opencode/ai/providers/google", settings: {} },
    ],
  ])("openCodeModelConfiguration(%j)", (input, expected) => {
    expect(openCodeModelConfiguration(input)).toEqual(expected);
  });
});
