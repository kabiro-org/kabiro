import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import {
  openCodeModelConfiguration,
  runtimeAgentProcess,
  runtimeVerificationProcess,
} from "./agent-process";

const UNTRUSTED_ENV = {
  BUN_OPTIONS: "--preload=/project/untrusted.mjs",
  BUN_INSPECT: "1",
  NODE_OPTIONS: "--require=/project/untrusted.cjs",
  LD_PRELOAD: "",
  LD_LIBRARY_PATH: "/project/untrusted-libraries",
} as const;
const SOL_METADATA = (name: string) => ({
  name,
  capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
  limit: { context: 1_050_000, input: 922_000, output: 128_000 },
});

async function eventually<T>(read: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + 3000;
  for (;;) {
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
  if (!addr || typeof addr === "string") throw new Error("Port missing");
  await new Promise<void>((r, j) => srv.close((e) => (e ? j(e) : r())));
  return addr.port;
}

async function writeFakeLibcBuns(
  tools: string,
  active: string,
  body: (c: string, ok: boolean) => string,
) {
  for (const c of ["glibc", "musl"]) {
    const dir = join(tools, "opt/kabiro/opencode", c);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "bun"), body(c, c === active), { mode: 0o555 });
  }
}

async function withVerification(
  opts: {
    libc?: "glibc" | "musl" | "unsupported";
    runner?: "success" | "failure" | "missing";
    publication?: boolean;
    handle?: string;
  },
  check: (f: {
    child: ReturnType<typeof Bun.spawn>;
    stderr: Promise<string>;
    root: string;
    workspace: string;
    port: number;
    obs: () => Promise<{
      argv: string[];
      cwd: string;
      config: string;
      env: Record<string, string>;
    }>;
  }) => Promise<void>,
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "kabiro-native-verification-")));
  let child: ReturnType<typeof Bun.spawn> | undefined;
  try {
    const bun = Bun.which("bun");
    if (!bun) throw new Error("Host bun missing");
    const [workspace, tools, home] = [
      join(root, "checkout/project"),
      join(root, "tools"),
      join(root, "home"),
    ];
    for (const d of [workspace, home, join(tools, "usr/local/bin")])
      await mkdir(d, { recursive: true });
    const guard = `test -z "${[...Object.keys(UNTRUSTED_ENV), "NODE_PATH"].map((k) => `\${${k}+x}`).join("")}" || exit 92`;
    await writeFakeLibcBuns(
      tools,
      opts.libc ?? "glibc",
      (c, ok) => `#!/bin/sh
if [ "$1" = --version ]; then ${guard}; exit ${ok ? 0 : 1}; fi
${guard}
export OWNED_NATIVE_RUNTIME=${c}
exec "$OWNED_HOST_BUN" "$@"
`,
    );
    if (opts.runner !== "missing")
      await writeFile(
        join(tools, "usr/local/bin/forgejo-runner"),
        `#!${bun}
const fs = require("node:fs"), argv = process.argv.slice(2);
fs.writeFileSync(process.env.OWNED_RUNNER_OBSERVATION, JSON.stringify({ argv, cwd: process.cwd(), env: process.env, config: fs.readFileSync(argv.at(-1), "utf8") }));
console.log("runner ok");
process.exit(process.env.OWNED_RUNNER_MODE === "failure" ? 17 : 0);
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
          PATH: Bun.env["PATH"],
          HOME: home,
          ...proc.env,
          ...UNTRUSTED_ENV,
          NODE_PATH: root,
          OWNED_HOST_BUN: bun,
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
      obs: () => eventually(() => Bun.file(join(root, "runner.json")).json()),
    });
  } finally {
    child?.kill();
    await child?.exited;
    await rm(root, { recursive: true, force: true });
  }
}

describe("native Verification, Publication, and Agent processes", () => {
  test.each(["glibc", "musl"] as const)(
    "executes mounted %s Bun for publication and holds health endpoint",
    async (libc) => {
      await withVerification({ libc, handle: "job-1", publication: true }, async (f) => {
        const r = await f.obs();
        expect(r.argv.slice(0, 4)).toEqual(["one-job", "--wait", "--handle", "job-1"]);
        expect(r.env["OWNED_NATIVE_RUNTIME"]).toBe(libc);
        for (const k of [...Object.keys(UNTRUSTED_ENV), "NODE_PATH", "KABIRO_RUNNER_CONFIG"])
          expect(r.env).not.toHaveProperty(k);
        const cfg = parse(r.config);
        expect(cfg.runner.envs).toMatchObject({
          KABIRO_RELEASE_ID: "owned-release",
          KABIRO_RELEASE_VERSION: "1.2.3",
          NODE_USE_ENV_PROXY: "1",
        });
        await eventually(async () =>
          expect((await fetch(`http://127.0.0.1:${f.port}/health`)).status).toBe(200),
        );
        expect((await stat(r.argv.at(-1) as string)).mode & 0o777).toBe(0o600);
        f.child.kill();
        await f.child.exited;
      });
    },
  );

  test.each([
    ["unsupported ABI", { libc: "unsupported" as const }, "supported glibc or musl"],
    [
      "runner failure",
      { runner: "failure" as const, handle: "job-2" },
      "Verification runner failed",
    ],
    [
      "missing runner",
      { runner: "missing" as const, handle: "job-3" },
      "Verification runner failed",
    ],
  ])("fails closed on %s", async (_label, opts, msg) => {
    await withVerification(opts, async (f) => {
      expect(await f.child.exited).toBe(1);
      expect(await f.stderr).toContain(msg);
    });
  });

  test("agent process runs from read-only tools mount with sanitized env and Git DB resolution", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "kabiro-native-agent-")));
    try {
      const [ws, tools] = [join(root, "project"), join(root, "tools")];
      await mkdir(ws);
      expect(
        await Bun.spawn(["git", "init", "--quiet", ws], { stdout: "ignore", stderr: "pipe" })
          .exited,
      ).toBe(0);
      await writeFakeLibcBuns(
        tools,
        "musl",
        (_c, ok) => `#!/bin/sh
if [ "$1" = --version ]; then exit ${ok ? 0 : 1}; fi
test -z "\${BUN_OPTIONS-}" && test -z "\${NODE_OPTIONS-}" || exit 9
printf '%s\\n' "$@" "$OPENCODE_DB" "$KABIRO_NATIVE_LIBC"
`,
      );
      const proc = runtimeAgentProcess({
        modelBaseURL: "https://kabiro.test/model",
        modelToken: "tok",
        modelID: "gpt-6.1-sol",
        modelIDs: ["gpt-6.1-sol"],
        reasoningEffort: "high",
        browserURL: "https://kabiro.test/browser",
        browserToken: "btok",
      });
      const cmd = Bun.spawn(
        proc.command.map((p) => p.replaceAll("/opt/kabiro-tools", tools)),
        {
          cwd: ws,
          env: { ...process.env, ...proc.env, ...UNTRUSTED_ENV },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      expect(await cmd.exited).toBe(0);
      expect((await new Response(cmd.stdout).text()).trim().split("\n").slice(-2)).toEqual([
        join(ws, ".git/kabiro-opencode.db"),
        "musl",
      ]);
      const cfg = JSON.parse(proc.env.KABIRO_OPENCODE_CONFIG);
      expect(cfg.providers.kabiro.models["gpt-6.1-sol"]).toEqual(SOL_METADATA("gpt-6.1-sol"));
      expect(cfg.providers.kabiro.package).toBe("@opencode/ai/providers/openai/responses");
      expect(JSON.stringify(proc)).not.toMatch(
        /KABIRO_AUTH_SECRET|KABIRO_MODEL_API_KEY|KABIRO_FORGEJO_TOKEN/,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test.each<[Parameters<typeof openCodeModelConfiguration>[0], string, string | undefined]>([
    [
      { modelID: "gpt-6.1-sol", reasoningEffort: "high" },
      "@opencode/ai/providers/openai/responses",
      "high",
    ],
    [{ modelID: "gpt-5.6-terra" }, "@opencode/ai/providers/openai/chat", "none"],
    [
      { provider: "anthropic", modelID: "native", reasoningEffort: "high" },
      "@opencode/ai/providers/anthropic",
      undefined,
    ],
    [
      { provider: "google", modelID: "native", reasoningEffort: "high" },
      "@opencode/ai/providers/google",
      undefined,
    ],
  ])("openCodeModelConfiguration(%j)", (input, pkg, effort) => {
    const out = openCodeModelConfiguration(input);
    expect(out.package).toBe(pkg);
    expect((out.settings as Record<string, unknown>)["reasoningEffort"]).toBe(effort);
  });
});
