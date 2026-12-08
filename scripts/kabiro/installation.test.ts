import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer } from "vite";
import { SubstrateRPCError } from "#runtime-kubernetes/substrate-control";
import { nativeInstallationFixture } from "../../test/fixtures/native-installation";
import {
  type ResetResources,
  requireResetResourcesAbsent,
} from "../../test/fixtures/reset-resources";
import { fixtureValue } from "../../test/fixtures/value";
import upstream from "../../upstream.json";
import { run } from "../owned-client-process";
import { runtimeArtifactNames, runtimeArtifactsSchema } from "./artifacts";
import {
  requireNativeBrowserImage,
  requireNativeForgeOrigin,
  requireNativeInstallation,
  requireNativeRuntimeArtifact,
  requireNativeStarterImages,
} from "./native-installation";
import { waitForKabiro } from "./readiness";

describe("native installation validation", () => {
  test("browser worker/image MCP pin, ARM/amd64 config, starter images, artifacts, browser image, and Forge origins", async () => {
    const [worker, runtime, recipe] = await Promise.all([
      Bun.file("services/runtime-connector/internal/browser/browser_worker.go").text(),
      Bun.file("services/runtime-connector/internal/browser/native_browser_worker.go").text(),
      Bun.file("deploy/browser-tools/Dockerfile").text(),
    ]);
    const ver = upstream.chromeDevToolsMcp.version;
    expect(worker).toContain(`const browserMCPVersion = "${ver}"`);
    expect(runtime).toContain("identity.ServerInfo.Version != browserMCPVersion");
    expect(worker).toContain('"/opt/kabiro/browser-mcp/entrypoint.js"');
    expect(recipe).toContain("p.bin['chrome-devtools-mcp'],'entrypoint.js'");
    expect(recipe).toContain(`test "$(node entrypoint.js --version)" = "${ver}"`);

    const dir = await mkdtemp(join(tmpdir(), "kabiro-native-installation-"));
    const file = join(dir, "configuration.json");
    const reqInst = requireNativeInstallation;
    const reqStarter = requireNativeStarterImages;
    const reqArt = requireNativeRuntimeArtifact;
    const reqBrowser = requireNativeBrowserImage;
    const reqForge = requireNativeForgeOrigin;
    try {
      const armCfg = nativeInstallationFixture();
      for (const a of armCfg.runtime.version.attributes)
        if (a.key === "architecture") a.value = "arm64";
      await writeFile(file, JSON.stringify(armCfg));
      const armEnv = { KABIRO_SUBSTRATE_WORKSPACES_CONFIGURATION: file };
      expect(reqInst(armEnv)).toEqual(armCfg);

      const imgs = {
        platform: "linux/arm64" as const,
        development: `registry.example/starter-work@sha256:${"a".repeat(64)}`,
        postgres: `registry.example/starter-postgres@sha256:${"b".repeat(64)}`,
      };
      expect(() => reqStarter(armEnv)).toThrow("Publish the native Starter");
      expect(reqStarter({ ...armEnv, KABIRO_STARTER_IMAGES: JSON.stringify(imgs) })).toEqual(imgs);
      expect(() =>
        reqStarter({
          ...armEnv,
          KABIRO_STARTER_IMAGES: JSON.stringify({ ...imgs, platform: "linux/amd64" }),
        }),
      ).toThrow("selected native runtime");
      expect(() =>
        reqStarter({ ...armEnv, KABIRO_STARTER_IMAGES: "not-json-private-sentinel" }),
      ).toThrow("must contain the published native image catalog");

      const cfg = nativeInstallationFixture();
      const arts = runtimeArtifactsSchema.parse(
        Object.fromEntries(
          runtimeArtifactNames.map((n) => [n, `registry.example/${n}@sha256:${"b".repeat(64)}`]),
        ),
      );
      expect(() => reqArt(cfg, arts)).toThrow("Actor image");
      arts["runtime-host"] = cfg.workloadImage;
      expect(() => reqArt(cfg, arts)).not.toThrow();
      expect(() => reqArt({ ...cfg, workloadImage: arts["developer-ide"] }, arts)).toThrow(
        "Actor image",
      );

      const bImg = `registry.example/browser-tools@sha256:${"a".repeat(64)}`;
      expect(reqBrowser({ KABIRO_BROWSER_TOOLS_IMAGE: bImg })).toBe(bImg);
      expect(() => reqBrowser({})).toThrow("released");
      for (const h of ["registry.example:5000", "127.0.0.1", "localhost"])
        expect(() =>
          reqBrowser({ KABIRO_BROWSER_TOOLS_IMAGE: `${h}/browser-tools@sha256:${"a".repeat(64)}` }),
        ).toThrow();

      const env = {
        KABIRO_SUBSTRATE_WORKSPACES_CONFIGURATION: file,
        DATABASE_URL: "postgresql://kabiro:fixture@postgres/kabiro",
        KABIRO_FORGEJO_PUBLIC_URL: "https://git.example",
        KABIRO_FORGEJO_API_URL: "http://forgejo.kabiro.svc:3000/api/v1/",
      };
      expect(() => reqInst({})).toThrow("KABIRO_SUBSTRATE");
      await writeFile(file, JSON.stringify(cfg));
      expect(reqInst(env, { editorPrincipal: cfg.editorPrincipal })).toEqual(cfg);
      expect(reqForge(env, cfg)).toBe("https://git.example");
      expect(() => reqInst(env, { database: "other" })).toThrow("different Kabiro database");
      expect(() =>
        reqInst(env, { editorPrincipal: "user:system:serviceaccount:other:kabiro" }),
      ).toThrow("ServiceAccount");
      for (const bad of [
        { ...cfg, deployment: "owned-test" },
        {
          ...cfg,
          runtime: {
            ...cfg.runtime,
            version: {
              ...cfg.runtime.version,
              attributes: [{ key: "architecture", value: "riscv64" }],
            },
          },
        },
        { ...cfg, projectID: crypto.randomUUID() },
      ]) {
        await writeFile(file, JSON.stringify(bad));
        expect(() => reqInst(env)).toThrow();
      }
      for (const o of "http://git.example https://not-admitted.example https://git.example:8443 https://user:secret@git.example https://git.example/path".split(
        " ",
      ))
        expect(() => reqForge({ ...env, KABIRO_FORGEJO_PUBLIC_URL: o }, cfg)).toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("reset-resources absence checks", () => {
  const connection = nativeInstallationFixture().connection;
  const resources: ResetResources = {
    nativeScopes: [{ name: `fa-${"a".repeat(32)}`, connection }],
    editorNamespaces: [`kabiro-editor-${"b".repeat(32)}`],
    capacityPools: [{ namespace: "ate-system", name: "kabiro-capacity-owned" }],
  };
  const absent = () => async () => {
    throw new SubstrateRPCError("NotFound", "absent");
  };
  const checkReset = requireResetResourcesAbsent;

  test("reads exact resources and refuses existing scopes, errors, remaining K8s resources, and invalid identities", async () => {
    const calls: unknown[] = [];
    await checkReset(
      resources,
      async (...args) => {
        calls.push(args);
        return false;
      },
      (sel) => {
        expect(sel).toEqual(connection);
        return async (m, r) => {
          calls.push([m, r]);
          throw new SubstrateRPCError("NotFound", "absent");
        };
      },
    );
    expect(calls).toEqual([
      ["GetAtespace", { atespace: { name: resources.nativeScopes[0]?.name } }],
      ["namespace", resources.editorNamespaces[0]],
      ["workerpool", "kabiro-capacity-owned", "ate-system"],
    ]);

    const scopeCalls: string[] = [];
    for (const res of [{ metadata: { uid: crypto.randomUUID() } }, null, {}])
      await expect(
        checkReset(
          resources,
          async () => {
            throw new Error("K8s forbidden");
          },
          () => async (m) => {
            scopeCalls.push(m);
            return res;
          },
        ),
      ).rejects.toThrow("native scope");
    expect(scopeCalls).toEqual(["GetAtespace", "GetAtespace", "GetAtespace"]);

    for (const err of [
      new Error("Owned transport unavailable"),
      new SubstrateRPCError("PermissionDenied", "denied"),
      new SubstrateRPCError("Unavailable", "unavailable"),
    ])
      await expect(
        checkReset(
          resources,
          async () => false,
          () => async () => {
            throw err;
          },
        ),
      ).rejects.toBe(err);

    await expect(checkReset(resources, async () => true, absent)).rejects.toThrow(
      "Developer IDE Namespace",
    );
    await expect(checkReset(resources, async (k) => k === "workerpool", absent)).rejects.toThrow(
      "capacity WorkerPool",
    );
    await expect(
      checkReset(
        resources,
        async () => {
          throw new Error("Kubernetes read failed");
        },
        absent,
      ),
    ).rejects.toThrow("Kubernetes read failed");

    for (const bad of [
      { ...resources, nativeScopes: [{ ...resources.nativeScopes[0], name: "foreign" }] },
      { ...resources, editorNamespaces: ["kabiro-workspace-123456abcdef"] },
      { ...resources, capacityPools: [{ namespace: "../other", name: "pool" }] },
    ]) {
      let io = 0;
      await expect(
        checkReset(
          bad as ResetResources,
          async () => {
            io++;
            return false;
          },
          () => async () => {
            io++;
            return null;
          },
        ),
      ).rejects.toThrow();
      expect(io).toBe(0);
    }
  });
});

describe("Kabiro readiness, Forge logout, and dev proxy", () => {
  const spawnIdle = () =>
    Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], {
      stdout: "ignore",
      stderr: "ignore",
    });

  test("managed bootstrap scripts, waitForKabiro markers/timeouts/interruption, and Forge logout umask", async () => {
    const { scripts } = await Bun.file(new URL("../../package.json", import.meta.url)).json();
    expect(scripts["kabiro:connect"]).toBe("bun scripts/kubernetes/connect.ts");
    for (const [n, c] of Object.entries(scripts))
      if (n.startsWith("kabiro:")) expect(String(c)).not.toContain("apps/kabiro/src/server.ts");

    for (const [marker, killFirst, err, timeoutMS] of [
      ["expected", false, null, 2_000],
      ["other", false, "Kabiro server did not become ready", 100],
      ["expected", true, "Kabiro server exited before readiness", 200],
    ] as const) {
      const srv = Bun.serve({
        port: 0,
        fetch: () =>
          new Response(null, {
            headers: { "x-open-kabiro": "ready", "x-open-kabiro-startup": marker },
          }),
      });
      const ch = spawnIdle();
      try {
        if (killFirst) {
          ch.kill("SIGKILL");
          await ch.exited;
        }
        const p = waitForKabiro({
          server: ch,
          baseURL: srv.url.origin,
          startupID: "expected",
          timeoutMS,
          intervalMS: 10,
        });
        if (err) await expect(p).rejects.toThrow(err);
        else await p;
      } finally {
        if (ch.exitCode === null) ch.kill("SIGKILL");
        await ch.exited;
        await srv.stop(true);
      }
    }

    const hung = Bun.serve({ port: 0, fetch: () => new Promise<Response>(() => {}) });
    const stalled = spawnIdle(),
      killed = spawnIdle();
    try {
      const out = waitForKabiro({
        server: stalled,
        baseURL: hung.url.origin,
        startupID: "expected",
        timeoutMS: 150,
        requestTimeoutMS: 30,
        intervalMS: 10,
      }).then(
        () => "ready",
        () => "rejected",
      );
      expect(await Promise.race([out, Bun.sleep(400).then(() => "hung")])).toBe("rejected");
      const obs = waitForKabiro({
        server: killed,
        baseURL: hung.url.origin,
        startupID: "expected",
        timeoutMS: 2_000,
        requestTimeoutMS: 1_000,
      }).then(
        () => "ready",
        () => "exited",
      );
      await Bun.sleep(20);
      killed.kill("SIGKILL");
      expect(await Promise.race([obs, Bun.sleep(100).then(() => "still-waiting")])).toBe("exited");
    } finally {
      for (const s of [stalled, killed]) {
        if (s.exitCode === null) s.kill("SIGKILL");
        await s.exited;
      }
      await hung.stop(true);
    }

    const res = await run([
      process.execPath,
      "--no-env-file",
      "-e",
      `import { stat, lstat } from "node:fs/promises";
const { installForgeBrowserLogout } = await import(process.argv[1]);
process.umask(0o077); let copied; const commands = [];
await installForgeBrowserLogout({ kabiroURL: "https://kabiro.invalid", execute: async (a) => { commands.push(a); }, copy: async (s, d) => { copied = { source: s, destination: d, mode: (await stat(s)).mode & 0o777 }; } });
let removed = false;
try { await lstat(copied.source); } catch (e) { if (e.code === "ENOENT") removed = true; else throw e; }
console.log(JSON.stringify({ mode: copied.mode, destination: copied.destination, umask: process.umask(), removed, commands }));`,
      resolve(import.meta.dir, "forge-logout.ts"),
    ]);
    expect(res.code).toBe(0);
    expect(JSON.parse(res.stdout)).toEqual({
      mode: 0o644,
      destination: "/var/lib/gitea/custom/public/assets/kabiro-sign-out.html",
      umask: 0o077,
      removed: true,
      commands: [["mkdir", "-p", "/var/lib/gitea/custom/public/assets"]],
    });
  });

  const ClientWS = WebSocket as typeof WebSocket & {
    new (url: string, options: Bun.WebSocketOptions): WebSocket;
  };

  test("dev config strips TS, proxies authenticated commands and enforces origin fences for API and Zero", async () => {
    const cache = await mkdtemp(resolve(tmpdir(), "kabiro-dev-proxy-"));
    const prevBackend = process.env["KABIRO_DEV_BACKEND_URL"];
    const prevBuild = process.env["KABIRO_BUILD_DIRECTORY"];
    await mkdir(resolve(cache, "server"));
    await Bun.write(
      resolve(cache, "server/entry.js"),
      `const getBootstrap = Object.assign(() => {}, { serverFnMeta: { id: "owned-fixture" } });
export const kabiroFunctions = { getBootstrap };
export const compiledFunctionID = (fn) => fn.serverFnMeta.id;`,
    );
    process.env["KABIRO_BUILD_DIRECTORY"] = cache;
    let planOrigin = "",
      backOrigin = "",
      fnPath = "";
    const zero = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req, srv) {
        planOrigin = req.headers.get("origin") ?? "";
        if (planOrigin !== backOrigin) return new Response(null, { status: 403 });
        return srv.upgrade(req) ? undefined : new Response(null, { status: 400 });
      },
      websocket: {
        message(s, m) {
          s.send(m);
        },
      },
    });
    const backend = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/health/ready")
          return Response.json({ ready: true, planningCacheURL: zero.url.origin });
        if (req.headers.get("origin") !== backOrigin) return new Response(null, { status: 403 });
        fnPath = p;
        return Response.json({ cookie: req.headers.get("cookie") });
      },
    });
    backOrigin = backend.url.origin;
    process.env["KABIRO_DEV_BACKEND_URL"] = backOrigin;
    let server: Awaited<ReturnType<typeof createServer>> | undefined;
    let socket: WebSocket | undefined;
    try {
      server = await createServer({
        configFile: resolve("apps/kabiro/vite.config.ts"),
        cacheDir: cache,
        server: { host: "127.0.0.1", port: 0 },
        logLevel: "silent",
      });
      await server.listen();
      const addr = fixtureValue(server.httpServer, "server.httpServer").address();
      if (!addr || typeof addr === "string") throw new Error("Missing dev listener");
      const base = `http://127.0.0.1:${addr.port}`;
      const rdy = await fetch(`${base}/health/ready`);
      expect(rdy.headers.get("content-type")).toContain("application/json");
      expect(await rdy.json()).toEqual({ ready: true, planningCacheURL: zero.url.origin });
      expect(await (await fetch(`${base}/src/kabiro-entry.tsx`)).text()).not.toContain(
        "createSignal<Bootstrap>",
      );
      const devID = Buffer.from(
        JSON.stringify({
          file: "/src/server-functions/bootstrap.ts?tss-serverfn-split",
          export: "getBootstrap_createServerFn_handler",
        }),
      ).toString("base64url");
      for (const p of [
        "/api/echo",
        "/_server/data/owned-fixture",
        `/_server/data/${devID}?owned=1`,
      ]) {
        const r = await fetch(`${base}${p}`, {
          method: "POST",
          headers: { origin: base, cookie: "owned-dev-session=fixture" },
        });
        expect(r.status, p).toBe(200);
        expect(await r.json()).toEqual({ cookie: "owned-dev-session=fixture" });
      }
      expect(fnPath).toBe("/_server/data/owned-fixture");
      for (const p of ["/_server/data/owned-fixture", "/api/echo"])
        expect(
          (
            await fetch(`${base}${p}`, {
              method: "POST",
              headers: { origin: "https://foreign.invalid" },
            })
          ).status,
        ).toBe(403);

      const echoed = Promise.withResolvers<string>();
      socket = new ClientWS(`${base.replace("http:", "ws:")}/__kabiro_zero/zero`, {
        headers: { origin: base },
      });
      socket.onopen = () => fixtureValue(socket, "socket").send("owned-planning-mutation");
      socket.onmessage = (e) => echoed.resolve(String(e.data));
      socket.onerror = () => echoed.reject(new Error("Planning proxy failed"));
      expect([await echoed.promise, planOrigin]).toEqual(["owned-planning-mutation", backOrigin]);
      socket.close();

      const denied = Promise.withResolvers<void>();
      socket = new ClientWS(`${base.replace("http:", "ws:")}/__kabiro_zero/zero`, {
        headers: { origin: "https://foreign.invalid" },
      });
      socket.onopen = () => denied.reject(new Error("Foreign WS admitted"));
      socket.onerror = () => denied.resolve();
      socket.onclose = () => denied.resolve();
      await denied.promise;
    } finally {
      socket?.close();
      await Promise.all(
        Object.values(server?.environments ?? {}).map(async (env) => {
          await env.waitForRequestsIdle();
          await env.depsOptimizer?.scanProcessing;
          const m = env.depsOptimizer?.metadata;
          await Promise.all(
            [...Object.values(m?.optimized ?? {}), ...Object.values(m?.discovered ?? {})].map(
              (d) => d.processing,
            ),
          );
        }),
      );
      await server?.close();
      await backend.stop(true);
      await zero.stop(true);
      await rm(cache, { recursive: true, force: true });
      if (prevBackend === undefined) delete process.env["KABIRO_DEV_BACKEND_URL"];
      else process.env["KABIRO_DEV_BACKEND_URL"] = prevBackend;
      if (prevBuild === undefined) delete process.env["KABIRO_BUILD_DIRECTORY"];
      else process.env["KABIRO_BUILD_DIRECTORY"] = prevBuild;
    }
  }, 20_000);
});
