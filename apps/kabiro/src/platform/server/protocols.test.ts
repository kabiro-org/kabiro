import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerWebSocket } from "bun";
import type postgres from "postgres";
import { defineRelations } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import * as dbSchema from "#db/schema";
import type { DesktopVncSocketData } from "../../coding/runtime/desktop-vnc";
import { runtimeSourceCapability } from "../../coding/runtime/git-http";
import { RuntimeHub, type RuntimeSocketData } from "../../coding/runtime/hub";
import { CommandError } from "../../shared/command-error";
import { createApiProtocol } from "./api-protocol";
import {
  createReadInvalidationHub,
  type ReadInvalidationEvent,
  type UserAuthority,
} from "./invalidation-hub";
import {
  createInternalProtocol,
  createKabiroProtocols,
  type KabiroProtocolServices,
} from "./protocols";
import { createRuntimeProtocol } from "./runtime-protocol";
import { startKabiroTransport } from "./transport";

const id = "01994a7d-0000-7000-8000-000000000001";
const hex = id.replaceAll("-", "");
const origin = "https://kabiro.example";

type BunWebSocketCtor = typeof WebSocket & {
  new (url: string, options: Bun.WebSocketOptions & { protocols?: string[] }): WebSocket;
};

async function openAndReadOnce(
  url: string,
  options: Bun.WebSocketOptions & { protocols?: string[] },
  label: string,
) {
  const socket = new (WebSocket as BunWebSocketCtor)(url, options);
  try {
    const raw = await new Promise<string>((resolve, reject) => {
      socket.onmessage = (event) => resolve(String(event.data));
      socket.onerror = () => reject(new Error(`${label} failed`));
      socket.onclose = () => reject(new Error(`${label} closed before message`));
    });
    return JSON.parse(raw);
  } finally {
    socket.close();
  }
}

describe("runtime-origin routing, API grants, and VNC upgrades", () => {
  test("App grants target isolated origin root and failed Preview navigation renders safe HTML error", async () => {
    const authorized: unknown[] = [];
    const grants: unknown[] = [];
    const api = createApiProtocol({
      kabiroOrigin: origin,
      requireSession: async () => ({ user: { id: "actor" }, session: { id: "session" } }),
      accessController: {
        requireRuntime: async (...args: unknown[]) => void authorized.push(args),
      },
      mcpOAuthCallback: async () => undefined,
      forgeIdentityRoutes: async () => undefined,
      reviewMediaRoutes: async () => undefined,
      sourceProtocol: async () => undefined,
      demandRuntime: async () => true,
      runtimeReady: async () => true,
      runtimeHub: { hasAppChannel: () => true },
      runtimeAccess: {
        issue: async (input: unknown) => {
          grants.push(input);
          return "owned";
        },
      },
    } as unknown as Parameters<typeof createApiProtocol>[0]);

    for (const [route, suffix, channel] of [
      ["app", "/", "app"],
      ["preview/app", "/", "app"],
      ["preview/app-forms", "/drafts/owned?revision=1&route=%2Fforms%2F", "app-forms"],
    ] as const) {
      const path = `/runtime/${id}/${route}${suffix}`;
      const res = await api(
        new Request(`${origin}/api/runtime-access?${new URLSearchParams({ path, embed: "1" })}`),
      );
      expect(res.status).toBe(302);
      const dest = new URL(res.headers.get("location") ?? "");
      expect(dest.hostname).toBe(
        `${hex}${channel === "app-forms" ? "app-forms" : `-${channel}`}.runtime.kabiro.example`,
      );
      expect(dest.pathname).toBe(new URL(suffix, origin).pathname);
      expect(dest.searchParams.get("kabiro-grant")).toBe("owned");
      if (channel === "app-forms") {
        expect(dest.searchParams.get("revision")).toBe("1");
        expect(dest.searchParams.get("route")).toBe("/forms/");
      }
      expect(authorized.at(-1)).toEqual(["actor", id, "app"]);
      expect(grants.at(-1)).toMatchObject({
        attemptID: id,
        userID: "actor",
        sessionID: "session",
        mode: "embedded",
      });
    }
    expect(
      (
        await api(
          new Request(
            `${origin}/api/runtime-access?${new URLSearchParams({ path: `/runtime/${id}/ide/` })}`,
          ),
        )
      ).status,
    ).toBe(400);

    const previewErr = await createRuntimeProtocol({
      kabiroOrigin: origin,
      runtimeReady: async () => true,
      demandRuntime: async () => true,
      runtimeAccess: {
        user: async () => "actor",
        authorize: async () => "owned-access",
        redeem: async () => undefined,
      },
      runtimeHub: {
        hasAppChannel: () => true,
        request: async () => {
          throw new Error("channel request failed");
        },
      },
    } as unknown as Parameters<typeof createRuntimeProtocol>[0])(
      new Request(`${origin}/runtime/${id}/preview/app/`, {
        headers: { "sec-fetch-mode": "navigate" },
      }),
    );
    expect(previewErr.status).toBe(503);
    expect(previewErr.headers.get("content-type")).toContain("text/html");
    expect(previewErr.headers.get("content-security-policy")).toContain("script-src 'sha256-");
    const body = await previewErr.text();
    expect(body).toContain("kabiro-preview-document-failed");
    expect(body).not.toContain("Kabiro command failed");
    expect(body).not.toContain("channel request failed");
  });

  test("isolated App origins serve root pages, assets, APIs and sockets without entering Kabiro", async () => {
    let kabiroCalls = 0;
    const hub = new RuntimeHub(async () => {});
    const child = {
      data: { kind: "connector", role: "child", attemptID: id, generation: 1 },
      close() {},
      send(raw: string) {
        const frame = JSON.parse(String(raw));
        if (frame.type !== "http-request") return 1;
        hub.message(
          child,
          JSON.stringify({
            type: "http-response",
            streamId: frame.streamId,
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
        hub.message(
          child,
          JSON.stringify({
            type: "stream-data",
            streamId: frame.streamId,
            data: Buffer.from(
              JSON.stringify({
                attemptID: id,
                app: frame.channel,
                path: frame.path,
                method: frame.method,
                body: Buffer.from(frame.data, "base64").toString(),
                headers: frame.headers,
              }),
            ).toString("base64"),
          }),
        );
        hub.message(child, JSON.stringify({ type: "stream-end", streamId: frame.streamId }));
        return 1;
      },
    } as unknown as ServerWebSocket<RuntimeSocketData>;
    hub.open(child);
    hub.message(
      child,
      JSON.stringify({
        type: "hello",
        role: "child",
        channels: [
          { name: "app", kind: "app" },
          { name: "app-forms", kind: "app" },
        ],
      }),
    );
    const services = {
      kabiroHost: "127.0.0.1",
      kabiroOrigin: origin,
      developerIDEEdge: { matches: () => false },
      runtimeReady: async () => true,
      demandRuntime: async () => true,
      runtimeAccess: {
        has: () => true,
        user: async () => "actor",
        authorize: async (request: Request, attempt: string, role: string, app = "app") =>
          attempt === id &&
          role === "app" &&
          request.headers
            .get("cookie")
            ?.split(";")
            .some((value) => value.trim() === `kabiro_runtime_access=${app}`)
            ? app
            : undefined,
        redeem: async (url: URL, _attempt: string, _role: string, cookiePath: string) =>
          url.searchParams.get("kabiro-grant") === "owned"
            ? new Response(null, {
                status: 302,
                headers: { "set-cookie": `owned=1; Path=${cookiePath}` },
              })
            : undefined,
      },
      runtimeHub: {
        hasAppChannel: hub.hasAppChannel.bind(hub),
        request: hub.request.bind(hub),
        open: (socket: ServerWebSocket<RuntimeSocketData>) =>
          socket.send(JSON.stringify(socket.data)),
        close: () => {},
        message: () => {},
      },
      staticAssets: () => {
        kabiroCalls++;
        return new Response("Kabiro document", { status: 403 });
      },
      serverFunctionEndpoint: () => {
        kabiroCalls++;
        return new Response("Kabiro command", { status: 403 });
      },
    } as unknown as Parameters<typeof startKabiroTransport>[0];
    const prevPort = process.env["KABIRO_PORT"];
    const prevBase = process.env["KABIRO_BASE_URL"];
    process.env["KABIRO_PORT"] = "0";
    process.env["KABIRO_BASE_URL"] = origin;
    const servers = startKabiroTransport(services);
    if (prevPort === undefined) delete process.env["KABIRO_PORT"];
    else process.env["KABIRO_PORT"] = prevPort;
    try {
      const base = `http://127.0.0.1:${servers[0]?.port}`;
      const wsBase = base.replace("http:", "ws:");
      for (const [app, host] of [
        ["app", `${hex}-app.runtime.kabiro.example`],
        ["app-forms", `${hex}app-forms.runtime.kabiro.example`],
      ] as const) {
        for (const path of [
          "/",
          "/rund-ums-fahrzeug/elektromobilitaet/",
          "/@vite/client",
          "/fonts/app.woff2",
          "/api/session",
          "/_server/data/app",
        ]) {
          const res = await fetch(`${base}${path}?q=one`, {
            headers: {
              host,
              origin: `https://${host}`,
              cookie: `kabiro_runtime_access=${app}; starter.session_token=owned`,
              authorization: "Bearer kabiro-secret",
              forwarded: "host=spoofed.test;proto=http",
              "x-forwarded-host": "spoofed.test",
              "x-forwarded-proto": "http",
              "x-forwarded-prefix": "/spoofed",
            },
          });
          expect(res.status, `${app} ${path}`).toBe(200);
          const forwarded = await res.json();
          expect(forwarded).toMatchObject({
            attemptID: id,
            app,
            path: `${path}?q=one`,
            headers: {
              "x-forwarded-host": host,
              "x-forwarded-proto": "https",
              "x-forwarded-prefix": "",
              origin: `https://${host}`,
              cookie: "starter.session_token=owned",
            },
          });
          for (const stripped of ["authorization", "host", "forwarded"])
            expect(forwarded.headers).not.toHaveProperty(stripped);
        }

        const grant = await fetch(`${base}/runtime/${id}/preview/${app}/?kabiro-grant=owned`, {
          headers: { host },
          redirect: "manual",
        });
        expect(grant.status).toBe(302);
        expect(grant.headers.get("set-cookie")).toContain("Path=/");
        expect(grant.headers.get("set-cookie")).not.toContain("Path=/runtime/");
        expect((await fetch(`${base}/api/private`, { headers: { host } })).status).toBe(401);

        const draftPath = "/forms-preview/drafts/owned?revision=1&route=%2Fforms%2F";
        const nav = await fetch(`${base}${draftPath}`, {
          headers: { host, "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" },
          redirect: "manual",
        });
        expect(nav.status).toBe(302);
        const access = new URL(nav.headers.get("location") ?? "https://missing.invalid");
        expect(access.origin).toBe(origin);
        expect(access.pathname).toBe("/api/runtime-access");
        expect(access.searchParams.get("path")).toBe(`/runtime/${id}/preview/${app}${draftPath}`);
        expect(access.searchParams.has("embed")).toBe(false);
        expect(nav.headers.get("set-cookie")).toBeNull();
        expect(nav.headers.get("cache-control")).toContain("no-store");
        expect(nav.headers.get("referrer-policy")).toBe("no-referrer");

        for (const [mode, dest, method] of [
          ["navigate", "iframe", "GET"],
          ["cors", "document", "GET"],
          ["navigate", "document", "POST"],
        ] as const) {
          const blocked = await fetch(`${base}${draftPath}`, {
            method,
            headers: { host, "sec-fetch-mode": mode, "sec-fetch-dest": dest },
            redirect: "manual",
          });
          expect(blocked.status).toBe(401);
          expect(blocked.headers.get("location")).toBeNull();
        }
        expect(
          (
            await fetch(`${base}/?kabiro-grant=invalid`, {
              headers: { host, "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" },
              redirect: "manual",
            })
          ).status,
        ).toBe(401);
        if (app === "app-forms") {
          expect(
            (
              await fetch(`${base}/api/private`, {
                headers: { host, cookie: "kabiro_runtime_access=app" },
              })
            ).status,
          ).toBe(401);
        }
        const submitted = await fetch(`${base}/api/submit`, {
          method: "POST",
          headers: { host, cookie: `kabiro_runtime_access=${app}` },
          body: "retained App request",
        });
        expect(submitted.status).toBe(200);
        expect(await submitted.json()).toMatchObject({
          attemptID: id,
          app,
          path: "/api/submit",
          method: "POST",
          body: "retained App request",
        });
      }

      for (const host of [
        "kabiro.example",
        "foreign.example",
        `${hex}-app.runtime.kabiro.example.evil.test`,
      ]) {
        const prefix = `/runtime/${id}/preview/app`;
        const res = await fetch(`${base}${prefix}/@vite/client?route=%2Fforms%2F`, {
          headers: {
            host,
            cookie: "kabiro_runtime_access=app",
            "x-forwarded-host": `${hex}-app.runtime.kabiro.example`,
            "x-forwarded-proto": "https",
            "x-forwarded-prefix": "",
          },
        });
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({
          attemptID: id,
          app: "app",
          path: "/@vite/client?route=%2Fforms%2F",
          headers: {
            "x-forwarded-host": host,
            "x-forwarded-proto": host === "kabiro.example" ? "https" : "http",
            "x-forwarded-prefix": prefix,
          },
        });
      }

      expect(
        (
          await fetch(`${base}/?q=original`, {
            headers: {
              host: "01994a7d000070008000000000000002-app.runtime.kabiro.example",
              cookie: "kabiro_runtime_access=app",
              "x-forwarded-host": `${hex}-app.runtime.kabiro.example`,
            },
          })
        ).status,
      ).toBe(401);

      const ide = await fetch(`${base}/runtime/${id}/ide/`, {
        headers: {
          host: "kabiro.example",
          "sec-fetch-mode": "navigate",
          "sec-fetch-dest": "document",
        },
        redirect: "manual",
      });
      expect(ide.status).toBe(404);
      expect(ide.headers.get("location")).toBeNull();

      const formsHost = `${hex}app-forms.runtime.kabiro.example`;
      expect(
        await openAndReadOnce(
          `${wsBase}/?token=hmr`,
          {
            protocols: ["vite-hmr"],
            headers: {
              host: formsHost,
              cookie: "kabiro_runtime_access=app-forms",
              origin: `https://${formsHost}`,
            },
          },
          "Root App socket",
        ),
      ).toMatchObject({
        attemptID: id,
        channel: "app-forms",
        path: "/?token=hmr",
        protocol: "vite-hmr",
        headers: {
          "x-forwarded-host": formsHost,
          "x-forwarded-proto": "https",
          "x-forwarded-prefix": "",
          origin: `https://${formsHost}`,
        },
      });

      for (const [host, channel, mount, expectedPrefix, proto] of [
        [`${hex}-app.runtime.kabiro.example`, "app", `/runtime/${id}/app`, "", "https"],
        [formsHost, "app-forms", `/runtime/${id}/preview/app-forms`, "", "https"],
        ["kabiro.example", "app", `/runtime/${id}/app`, `/runtime/${id}/app`, "https"],
        [
          "foreign.example",
          "app",
          `/runtime/${id}/preview/app`,
          `/runtime/${id}/preview/app`,
          "http",
        ],
      ] as const) {
        const path = "/@vite/client?token=hmr&route=%2Fforms%2F";
        const forwarded = await openAndReadOnce(
          `${wsBase}${mount}${path}`,
          {
            protocols: ["vite-hmr"],
            headers: {
              host,
              cookie: `kabiro_runtime_access=${channel}; starter.session_token=app`,
              origin: `https://${host}`,
              authorization: "Bearer kabiro-secret",
              forwarded: "host=spoofed.test;proto=https",
              "x-forwarded-host": `${hex}-app.runtime.kabiro.example`,
              "x-forwarded-proto": "https",
              "x-forwarded-prefix": "/spoofed",
            },
          },
          "Mounted App socket",
        );
        expect(forwarded).toMatchObject({
          attemptID: id,
          channel,
          path,
          protocol: "vite-hmr",
          headers: {
            "x-forwarded-host": host,
            "x-forwarded-proto": proto,
            "x-forwarded-prefix": expectedPrefix,
            cookie: "starter.session_token=app",
          },
        });
        expect(forwarded.headers.origin).toBe(proto === "https" ? `https://${host}` : undefined);
        for (const stripped of ["authorization", "host", "forwarded", "sec-websocket-key"])
          expect(forwarded.headers).not.toHaveProperty(stripped);
      }

      expect(kabiroCalls).toBe(0);
      expect((await fetch(`${base}/`, { headers: { host: "kabiro.example" } })).status).toBe(403);
      expect(kabiroCalls).toBe(1);
    } finally {
      hub.revoke(id);
      for (const server of servers) await server.stop(true);
      if (prevBase === undefined) delete process.env["KABIRO_BASE_URL"];
      else process.env["KABIRO_BASE_URL"] = prevBase;
    }
  }, 10_000);

  test("VNC WebSocket upgrades enforce requireRuntime on preview VNC", async () => {
    const attemptID = "01994a7d-0000-7000-8000-000000000010";
    let allowRuntime = false;
    const runtimeChecks: Array<[string, string, string | undefined]> = [];
    const openedSockets: DesktopVncSocketData[] = [];

    const servers = startKabiroTransport({
      kabiroHost: "127.0.0.1",
      kabiroPort: "0",
      kabiroOrigin: origin,
      developerIDEEdge: { matches: () => false },
      requireSession: async () => ({ user: { id: "user-1" }, session: { id: "sess-1" } }),
      accessController: {
        requireRuntime: async (userID: string, attempt: string, channel?: string) => {
          runtimeChecks.push([userID, attempt, channel]);
          if (!allowRuntime) throw new CommandError("forbidden", "Runtime access denied");
        },
      },
      desktopVncHandler: {
        open: (socket: ServerWebSocket<DesktopVncSocketData>) => {
          openedSockets.push(socket.data);
          socket.send(JSON.stringify(socket.data));
          socket.close(1000, "done");
        },
        message: () => {},
        close: () => {},
      },
      runtimeReady: async () => true,
      runtimeHub: { open: () => {}, close: () => {}, message: () => {} },
      staticAssets: () => new Response("nope", { status: 404 }),
      serverFunctionEndpoint: () => new Response("nope", { status: 404 }),
    } as unknown as Parameters<typeof startKabiroTransport>[0]);

    try {
      const base = `http://127.0.0.1:${servers[0]?.port}`;
      const wsBase = base.replace("http:", "ws:");
      const upgradeHeaders = (reqOrigin = origin) => ({
        host: "kabiro.example",
        origin: reqOrigin,
        upgrade: "websocket",
        connection: "Upgrade",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
        "sec-websocket-version": "13",
      });

      expect(
        (await fetch(`${base}/runtime/${attemptID}/desktop/vnc`, { headers: upgradeHeaders() }))
          .status,
      ).toBe(403);
      expect(runtimeChecks).toEqual([["user-1", attemptID, "app"]]);
      expect(openedSockets).toHaveLength(0);

      expect(
        (
          await fetch(`${base}/runtime/${attemptID}/desktop/vnc`, {
            headers: upgradeHeaders("https://evil.example"),
          })
        ).status,
      ).toBe(403);

      allowRuntime = true;
      expect(
        await openAndReadOnce(
          `${wsBase}/runtime/${attemptID}/desktop/vnc`,
          { headers: { host: "kabiro.example", origin } },
          "Preview VNC",
        ),
      ).toEqual({
        kind: "desktop-vnc",
        userID: "user-1",
        sessionID: "sess-1",
        attemptID,
      });
      expect(runtimeChecks).toEqual([
        ["user-1", attemptID, "app"],
        ["user-1", attemptID, "app"],
      ]);
    } finally {
      for (const server of servers) await server.stop(true);
    }
  }, 10_000);
});

describe("internal and health protocols", () => {
  test("internal protocol maps CommandError responses and rejects retired endpoints", async () => {
    const attemptID = "e32ad434-607d-4aae-a5ad-e93c914125a3";
    const failing = createInternalProtocol({
      kabiroOrigin: "https://kabiro.test",
      runtimeEnvironmentByActorEndpoint: async () => {
        throw new CommandError("unavailable", "Owned runtime environment unavailable");
      },
    } as unknown as Parameters<typeof createInternalProtocol>[0]);
    const errRes = await failing(
      new Request("https://kabiro.test/internal/runtime-environment/by-actor"),
    );
    expect(errRes.status).toBe(503);
    expect(await errRes.json()).toMatchObject({ code: "unavailable" });
    expect(
      (await failing(new Request(`https://kabiro.test/internal/runtime-environment/${attemptID}`)))
        .status,
    ).toBe(404);

    let imageCalled = false;
    const protocol = createInternalProtocol({
      kabiroOrigin: "https://kabiro.test",
      projectPreparation: {
        endpoint: async () => {
          imageCalled = true;
          return new Response(null, { status: 204 });
        },
      },
    } as unknown as Parameters<typeof createInternalProtocol>[0]);

    for (const method of ["POST", "GET"]) {
      expect(
        (
          await protocol(
            new Request(`https://kabiro.test/internal/project-image/${attemptID}`, { method }),
          )
        ).status,
      ).toBe(404);
    }
    expect(imageCalled).toBe(false);
  });

  test("runtime Source grant routing validates capability and delegates to unified authorizeRuntimeSourceIn", async () => {
    const attemptID = crypto.randomUUID();
    const grants: Array<{ text: string; parameters: unknown[] }> = [];
    let transactions = 0;
    const transaction = Object.assign(
      (strings: TemplateStringsArray, ...parameters: unknown[]) => {
        grants.push({ text: strings.join("?"), parameters });
        return Promise.resolve([]);
      },
      {
        unsafe(text: string, parameters: unknown[]) {
          grants.push({ text, parameters });
          return Promise.resolve([]);
        },
      },
    ) as unknown as postgres.TransactionSql;
    const client = {
      options: { parsers: {}, serializers: {} },
      async begin<T>(callback: (sql: postgres.TransactionSql) => Promise<T>) {
        transactions++;
        return callback(transaction);
      },
    } as unknown as postgres.Sql;
    const protocol = createInternalProtocol({
      kabiroOrigin: "https://kabiro.test",
      database: { client, db: drizzle({ client, relations: defineRelations(dbSchema) }) },
    } as unknown as Parameters<typeof createInternalProtocol>[0]);
    const req = (cap = runtimeSourceCapability(attemptID)) =>
      new Request(`https://kabiro.test/internal/runtime-source/${attemptID}/${cap}/info/refs`);
    const badChar = runtimeSourceCapability(attemptID).startsWith("0") ? "1" : "0";
    expect((await protocol(req(badChar.repeat(64)))).status).toBe(404);
    expect(transactions).toBe(0);
    expect(grants).toHaveLength(0);
    expect((await protocol(req())).status).toBe(404);
    expect(transactions).toBe(1);
    expect(grants).toHaveLength(1);
    expect(grants[0]?.text).toContain("provision_intent");
    expect(grants[0]?.text).toMatch(/kabiro"?\."?runtime_attempt/);
    expect(grants[0]?.text).toMatch(/kabiro"?\."?project/);
    expect(grants[0]?.parameters).toContain(attemptID);
  });

  test("health protocol requires current startup bootstrap marker for installation=complete", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kabiro-readiness-"));
    const marker = join(dir, "kubernetes-ready.json");
    const prevStateDir = process.env["KABIRO_STATE_DIRECTORY"];
    process.env["KABIRO_STATE_DIRECTORY"] = dir;
    const health = createKabiroProtocols({
      kabiroOrigin: "http://127.0.0.1:3000",
      startupID: "current-startup",
    } as unknown as KabiroProtocolServices).health;
    const checkComplete = () =>
      health(new Request("http://127.0.0.1:3000/health/ready?installation=complete"));
    try {
      expect((await health(new Request("http://127.0.0.1:3000/health/ready"))).status).toBe(200);
      expect((await checkComplete()).status).toBe(503);
      for (const invalid of [JSON.stringify({ startupID: "old" }), "incomplete"]) {
        await writeFile(marker, invalid);
        expect((await checkComplete()).status).toBe(503);
      }
      await writeFile(marker, JSON.stringify({ startupID: "current-startup" }));
      const ready = await checkComplete();
      expect(ready.status).toBe(200);
      expect(ready.headers.get("x-open-kabiro-startup")).toBe("current-startup");
      await rm(marker);
      expect((await checkComplete()).status).toBe(503);
    } finally {
      if (prevStateDir === undefined) delete process.env["KABIRO_STATE_DIRECTORY"];
      else process.env["KABIRO_STATE_DIRECTORY"] = prevStateDir;
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("ReadInvalidationHub caches UserAuthority, fans out via project index with zero steady-state loads, refreshes on auth/reconnect, and dispatches setting listeners", async () => {
    const projectA = crypto.randomUUID();
    const projectB = crypto.randomUUID();
    const alice = crypto.randomUUID();
    const bob = crypto.randomUUID();
    const admin = crypto.randomUUID();
    let onNotify: ((payload: string) => void) | undefined;
    let onListen: (() => void) | undefined;
    let authorityLoads = 0;

    const authorities = new Map<string, UserAuthority>([
      [alice, { active: true, systemManager: false, projects: new Map([[projectA, "developer"]]) }],
      [bob, { active: true, systemManager: false, projects: new Map([[projectB, "developer"]]) }],
      [admin, { active: true, systemManager: true, projects: new Map() }],
    ]);
    const hub = createReadInvalidationHub(
      {
        client: {
          async listen(_channel, notify, listen) {
            onNotify = notify;
            onListen = listen;
            listen?.();
            return { async unlisten() {} };
          },
        },
      },
      {
        coalesceMs: 0,
        loadAuthority: async (userID) => {
          authorityLoads++;
          return (
            authorities.get(userID) ?? { active: false, systemManager: false, projects: new Map() }
          );
        },
      },
    );

    const openStream = async (userID: string) => {
      const controller = new AbortController();
      const events: ReadInvalidationEvent[] = [];
      let closed = false;
      const res = await hub.handleRoute(
        new Request("http://localhost/api/events/invalidation", { signal: controller.signal }),
        userID,
      );
      expect(res?.status).toBe(200);
      const reader = res?.body?.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      void (async () => {
        if (!reader) return;
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            for (let sep = buf.indexOf("\n\n"); sep >= 0; sep = buf.indexOf("\n\n")) {
              const frame = buf.slice(0, sep);
              buf = buf.slice(sep + 2);
              let evName = "";
              let data = "";
              for (const line of frame.split("\n")) {
                if (line.startsWith("event: ")) evName = line.slice(7);
                else if (line.startsWith("data: ")) data = line.slice(6);
              }
              if (evName === "invalidate" && data) events.push(JSON.parse(data));
            }
          }
        } finally {
          closed = true;
        }
      })();
      return {
        events,
        isClosed: () => closed,
        stop: () => {
          controller.abort();
          void reader?.cancel().catch(() => {});
        },
      };
    };

    const settingEvents: string[] = [];
    let reconnects = 0;
    const offMaint = hub.onSettingChange("maintenance", () => settingEvents.push("maintenance"));
    const offIdentity = hub.onSettingChange("identity_configuration", () =>
      settingEvents.push("identity"),
    );
    const offReconnect = hub.onListenReconnect(() => reconnects++);

    await hub.start();
    const sAlice = await openStream(alice);
    const sBob = await openStream(bob);
    const sAdmin = await openStream(admin);
    try {
      expect(authorityLoads).toBe(3);

      // 5 shared projectA events: delivered to alice + admin, NOT bob, with ZERO authority reloads.
      for (let i = 0; i < 5; i++) {
        onNotify?.(
          JSON.stringify({
            projectId: projectA,
            scope: "planning",
            resourceId: projectA,
            audience: "shared",
          }),
        );
      }
      await Bun.sleep(15);
      expect(sAlice.events).toHaveLength(5);
      expect(sAdmin.events).toHaveLength(5);
      expect(sBob.events).toHaveLength(0);
      expect(authorityLoads).toBe(3);

      // Membership change: { kind: "auth" } closes alice's stream immediately so no projectA event leaks.
      authorities.set(alice, { active: true, systemManager: false, projects: new Map() });
      onNotify?.(JSON.stringify({ kind: "auth", userId: alice }));
      onNotify?.(
        JSON.stringify({
          projectId: projectA,
          scope: "planning",
          resourceId: projectA,
          audience: "shared",
        }),
      );
      await Bun.sleep(15);
      expect(sAlice.isClosed()).toBe(true);
      expect(sAlice.events).toHaveLength(5);
      expect(sAdmin.events).toHaveLength(6);

      // Account disablement via { kind: "auth" } closes bob's stream immediately.
      authorities.set(bob, { active: false, systemManager: false, projects: new Map() });
      onNotify?.(JSON.stringify({ kind: "auth", userId: bob }));
      await Bun.sleep(15);
      expect(sBob.isClosed()).toBe(true);

      // Setting notifications dispatch only to matching key listeners.
      onNotify?.(JSON.stringify({ kind: "setting", key: "maintenance" }));
      expect(settingEvents).toEqual(["maintenance"]);

      // LISTEN reconnect triggers onListenReconnect and closes remaining streams for clean reconnect.
      const beforeReconnect = reconnects;
      onListen?.();
      await Bun.sleep(15);
      expect(reconnects).toBe(beforeReconnect + 1);
      expect(sAdmin.isClosed()).toBe(true);
    } finally {
      offMaint();
      offIdentity();
      offReconnect();
      sAlice.stop();
      sBob.stop();
      sAdmin.stop();
      await hub.close();
    }
  });
});
