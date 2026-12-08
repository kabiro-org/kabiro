import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer as createHTTPServer, request as httpRequest } from "node:http";
import { connect, createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { runtimeAgentProcess } from "./agent-process";
import { openCodeModelConfiguration, openCodeModelMetadata } from "./opencode-model";
import { runtimeVerificationProcess } from "./verification-process";

type RunnerObs = { argv: string[]; cwd: string; config: string; env: Record<string, string> };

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
    const node = Bun.which("node");
    if (!node) throw new Error("Pinned host Node missing");
    const workspace = join(root, 'Work\'s "selected" checkout', "project");
    const tools = join(root, "tools");
    const home = join(root, "home");
    const projectBin = join(root, "project-bin");
    for (const d of [workspace, home, projectBin, join(tools, "usr/local/bin")])
      await mkdir(d, { recursive: true });
    await writeFile(
      join(projectBin, "node"),
      '#!/bin/sh\nprintf project-node > "$OWNED_PROJECT_NODE"\nexit 91\n',
      { mode: 0o555 },
    );
    const libc = opts.libc ?? "glibc";
    for (const c of ["glibc", "musl"]) {
      const dir = join(tools, "opt/kabiro/language-tools", c);
      await mkdir(join(dir, "lib"), { recursive: true });
      await writeFile(
        join(dir, "node"),
        `#!/bin/sh
printf '%s %s\\n' '${c}' "$1" >> "$OWNED_RUNTIME_CALLS"
test -z "\${BUN_OPTIONS+x}\${BUN_INSPECT+x}\${NODE_OPTIONS+x}\${NODE_PATH+x}\${LD_PRELOAD+x}\${LD_AUDIT+x}" || exit 92
test "$LD_LIBRARY_PATH" = "${dir}/lib" || exit 93
if [ "$1" = --version ]; then exit ${c === libc ? 0 : 1}; fi
export OWNED_NATIVE_RUNTIME=${c}
exec "$OWNED_HOST_NODE" "$@"
`,
        { mode: 0o555 },
      );
    }
    if (opts.runner !== "missing")
      await writeFile(
        join(tools, "usr/local/bin/forgejo-runner"),
        `#!${node}
const fs = require("node:fs"), argv = process.argv.slice(2);
fs.writeFileSync(process.env.OWNED_RUNNER_OBSERVATION, JSON.stringify({ argv, cwd: process.cwd(), env: process.env, config: fs.readFileSync(argv[argv.length - 1], "utf8") }));
console.log("owned runner stdout"); console.error("owned runner stderr");
if (process.env.OWNED_RUNNER_MODE === "signal") process.kill(process.pid, "SIGTERM");
else process.exit(process.env.OWNED_RUNNER_MODE === "failure" ? 17 : 0);
`,
        { mode: 0o555 },
      );
    const l = createNetServer();
    await new Promise<void>((r) => l.listen(0, "127.0.0.1", r));
    const addr = l.address();
    if (!addr || typeof addr === "string") throw new Error("Health port missing");
    const port = addr.port;
    await new Promise<void>((r, j) => l.close((e) => (e ? j(e) : r())));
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
          BUN_OPTIONS: "--preload=/project/untrusted.mjs",
          BUN_INSPECT: "1",
          NODE_OPTIONS: "--require=/project/untrusted.cjs",
          NODE_PATH: projectBin,
          LD_PRELOAD: "",
          LD_AUDIT: "",
          LD_LIBRARY_PATH: "/project/untrusted-libraries",
          HTTP_PROXY: "http://owned-proxy.invalid:3128",
          HTTPS_PROXY: "http://owned-proxy.invalid:3128",
          NO_PROXY: "127.0.0.1",
          OWNED_HOST_NODE: node,
          OWNED_RUNTIME_CALLS: join(root, "runtime-calls"),
          OWNED_PROJECT_NODE: join(root, "project-node-used"),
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
    expect(await Bun.file(join(root, "project-node-used")).exists()).toBe(false);
  } finally {
    child?.kill();
    await child?.exited;
    await rm(root, { recursive: true, force: true });
  }
}

describe("native Verification and Publication processes", () => {
  test.each(["glibc", "musl"] as const)(
    "executes mounted %s Node and one exact job, retaining completed channel",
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
          LD_LIBRARY_PATH: join(f.root, `tools/opt/kabiro/language-tools/${libc}/lib`),
          HTTP_PROXY: "http://owned-proxy.invalid:3128",
          HTTPS_PROXY: "http://owned-proxy.invalid:3128",
          NODE_USE_ENV_PROXY: "1",
          KABIRO_CHECKOUT_ROOT: f.workspace,
          KABIRO_RELEASE_SOURCE: f.workspace,
        });
        for (const k of "NODE_OPTIONS NODE_PATH BUN_OPTIONS LD_PRELOAD LD_AUDIT".split(" "))
          expect(r.env).not.toHaveProperty(k);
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
        expect(cfg.cache.enabled).toBe(false);
        expect(cfg.host.workdir_parent).toBe("/tmp/kabiro-actions");
        expect(await readFile(join(f.root, "runtime-calls"), "utf8")).toBe(
          `${libc === "musl" ? "glibc --version\n" : ""}${libc} --version\n${libc} -e\n`,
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

  test("handles plain verification cwd, refuses unsupported ABI, and fails closed on runner errors", async () => {
    await withVerification({}, async (f) => {
      const r = await f.obs();
      expect(r.argv).toEqual([
        "one-job",
        "--wait",
        "--config",
        join(f.root, "home/.kabiro-runner/config.yml"),
      ]);
      expect(r.cwd).toBe(f.workspace);
      expect(r.env["KABIRO_CHECKOUT_ROOT"]).toBe(f.workspace);
      const cfg = parse(r.config);
      expect(cfg.runner.envs).toEqual({ KABIRO_CHECKOUT_ROOT: f.workspace });
      expect(cfg.host.workdir_parent).toBe("/tmp/kabiro-actions");
      expect(Object.keys(r.env).filter((k) => k.startsWith("KABIRO_RELEASE_"))).toEqual([]);
    });

    await withVerification({ libc: "unsupported" }, async (f) => {
      expect(await f.child.exited).toBe(1);
      expect(await f.stderr).toContain(
        "Kabiro node requires the read-only tools image and a supported glibc or musl Project runtime.",
      );
      expect(await readFile(join(f.root, "runtime-calls"), "utf8")).toBe(
        "glibc --version\nmusl --version\n",
      );
      expect(await Bun.file(join(f.root, "runner.json")).exists()).toBe(false);
    });

    for (const runner of ["failure", "signal", "missing"] as const) {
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
    }
  });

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
    expect(pub.name).toBe("verification");
    expect(pub.env.KABIRO_RUNNER_HANDLE).toBe("specific-job-attempt");
    expect(pub.env.KABIRO_RELEASE_REGISTRY).toBe("forge.example");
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
      res.writeHead(req.url === "/owned" ? 200 : 403);
      res.end("owned-publication-proxy");
    });
    await new Promise<void>((r) => origin.listen(0, "127.0.0.1", r));
    const oAddr = origin.address();
    if (!oAddr || typeof oAddr === "string") throw Error("Origin listener missing");
    const proxy = createHTTPServer((req, res) => {
      const target = req.url ? new URL(req.url) : null;
      if (target?.host !== "publication.invalid") {
        res.writeHead(403).end();
        return;
      }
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
      if (req.url !== "publication.invalid:80") {
        sock.end("HTTP/1.1 403 Forbidden\r\n\r\n");
        return;
      }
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
      expect(exit).toBe(0);
      expect(stdout.trim()).toBe("owned-publication-proxy");
      expect(requests).toEqual(["publication.invalid:80"]);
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
    browserToolsImage: `registry.test/browser@sha256:${"a".repeat(64)}`,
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
      for (const libc of ["glibc", "musl"]) {
        const dir = join(tools, "opt/kabiro/opencode", libc);
        await mkdir(dir, { recursive: true });
        await writeFile(
          join(dir, "bun"),
          `#!/bin/sh\nif [ "$1" = --version ]; then exit ${libc === "glibc" ? 1 : 0}; fi\ntest -z "\${BUN_OPTIONS-}" && test -z "\${NODE_OPTIONS-}" && test -z "\${LD_PRELOAD-}" || exit 9\nprintf '%s\\n' "$1" "$OPENCODE_DB"\n`,
          { mode: 0o555 },
        );
      }
      const proc = runtimeAgentProcess(baseAgent);
      const cmd = Bun.spawn(
        proc.command.map((p) => p.replaceAll("/opt/kabiro-tools", tools)),
        {
          cwd: ws,
          env: {
            ...globalThis.process.env,
            ...proc.env,
            BUN_OPTIONS: "--preload=/project/untrusted.mjs",
            NODE_OPTIONS: "--require=/project/untrusted.cjs",
          },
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
        join(tools, "opt/kabiro/opencode/server/server.mjs"),
        join(ws, ".git/kabiro-opencode.db"),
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

  test("retains admitted configuration, scoped capabilities, and OpenCode model metadata", () => {
    for (const effort of [undefined, "medium", "high"] as const) {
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
      expect(proc.name).toBe("agent");
      expect(proc.command.slice(0, 2)).toEqual(["sh", "-c"]);
      const cmd = proc.command[2];
      expect(cmd).toContain("/opt/kabiro-tools/opt/kabiro/opencode/$kabiro_libc/bun");
      expect(cmd).toContain(
        'exec "$kabiro_runtime" /opt/kabiro-tools/opt/kabiro/opencode/server/server.mjs',
      );
      expect(cmd).toContain("git_dir=$(git rev-parse --absolute-git-dir)");
      expect(cmd).toContain('OPENCODE_DB="$git_dir/kabiro-opencode.db"');
      expect(cmd).not.toMatch(/\/workspace\/project|opencode web|\.config\/opencode/);
      expect(proc.env.OPENCODE_PASSWORD).toBe(agent.modelToken);
      expect(proc.env).not.toHaveProperty("KABIRO_BUILD_BROWSER_COMMAND");
      expect(proc.env.KABIRO_BUILD_BROWSER_URL).toBe(agent.browserURL);
      expect(proc.env.KABIRO_BUILD_BROWSER_TOKEN).toBe(agent.browserToken);
      const cfg = JSON.parse(proc.env.KABIRO_OPENCODE_CONFIG);
      const prov = cfg.providers.kabiro;
      expect(cfg.skills).toEqual(["/run/kabiro-skills/admitted"]);
      expect(prov.env).toEqual(["KABIRO_OPENCODE_TOKEN"]);
      expect(prov.settings).toMatchObject({
        transport: "http",
        compaction: { type: "summary" },
        baseURL: agent.modelBaseURL,
        apiKey: agent.modelToken,
        reasoningEffort: effort ?? "none",
      });
      expect(prov.websocket).toBeUndefined();
      expect(prov.package).toBe(
        effort ? "@opencode/ai/providers/openai/responses" : "@opencode/ai/providers/openai/chat",
      );
      expect(prov.models).toEqual({
        "gpt-5.6-terra": { name: "gpt-5.6-terra" },
        "approved-alternative": { name: "approved-alternative" },
        "gpt-6.1-sol": {
          name: "gpt-6.1-sol",
          capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
          limit: { context: 1_050_000, input: 922_000, output: 128_000 },
        },
      });
      expect(JSON.stringify(proc)).not.toMatch(
        /KABIRO_AUTH_SECRET|KABIRO_MODEL_API_KEY|KABIRO_FORGEJO_TOKEN/,
      );
    }

    for (const id of ["gpt-6.1-sol", "gpt-6.1-sol-2026-09-29"])
      expect(openCodeModelMetadata("openai", id)).toEqual({
        name: id,
        capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
        limit: { context: 1_050_000, input: 922_000, output: 128_000 },
      });
    expect(openCodeModelMetadata("openai", "custom-sol-deployment")).toEqual({
      name: "custom-sol-deployment",
    });
    expect(openCodeModelMetadata("anthropic", "gpt-6.1-sol")).toEqual({ name: "gpt-6.1-sol" });
    for (const reasoningEffort of ["medium", "high", "xhigh", "max"] as const)
      expect(openCodeModelConfiguration({ modelID: "gpt-6.1-sol", reasoningEffort })).toEqual({
        package: "@opencode/ai/providers/openai/responses",
        settings: { reasoningEffort, store: false, include: ["reasoning.encrypted_content"] },
      });
    expect(openCodeModelConfiguration({ modelID: "gpt-5.6-terra" })).toEqual({
      package: "@opencode/ai/providers/openai/chat",
      settings: { reasoningEffort: "none" },
    });
    expect(openCodeModelConfiguration({ modelID: "historical-model" }).settings).toEqual({});
    for (const provider of ["anthropic", "deepseek"] as const)
      expect(
        openCodeModelConfiguration({ provider, modelID: "native", reasoningEffort: "high" }),
      ).toEqual({ package: `@opencode/ai/providers/${provider}`, settings: {} });
  });
});
