import { describe, expect, test } from "bun:test";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ServerWebSocket } from "bun";
import { defineRelations } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import type postgres from "postgres";
import * as dbSchema from "#db/schema";
import { encodeBinaryStreamFrame } from "#runtime-kubernetes/frame-transport";
import { withEnv, withTempDir } from "../../../../../test/fixtures/integration-helpers";
import { runtimeSourceCapability } from "../../coding/runtime/git-http";
import { RuntimeHub, type RuntimeSocketData } from "../../coding/runtime/hub";
import { CommandError } from "../../shared/command-error";
import {
  createApiProtocol,
  createInternalProtocol,
  createKabiroProtocols,
  createRuntimeProtocol,
  type KabiroProtocolServices,
} from "./protocols";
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
    return JSON.parse(
      await new Promise<string>((resolve, reject) => {
        socket.onmessage = (event) => resolve(String(event.data));
        socket.onerror = () => reject(new Error(`${label} failed`));
        socket.onclose = () => reject(new Error(`${label} closed before message`));
      }),
    );
  } finally {
    socket.close();
  }
}

const spoofHeaders = (host: string, cookie: string, xHost = "spoofed.test", xProto = "http") => ({
  host,
  origin: `https://${host}`,
  cookie,
  authorization: "Bearer kabiro-secret",
  forwarded: `host=spoofed.test;proto=${xProto}`,
  "x-forwarded-host": xHost,
  "x-forwarded-proto": xProto,
  "x-forwarded-prefix": "/spoofed",
});

function createHubServices(onKabiroCall: () => void) {
  const hub = new RuntimeHub(async () => {});
  const sendFrame = (obj: unknown) => hub.message(child, JSON.stringify(obj));
  const child = {
    data: { kind: "connector", role: "child", attemptID: id, generation: 1 },
    close() {},
    send(raw: string) {
      const frame = JSON.parse(String(raw));
      if (frame.type !== "http-request") return 1;
      sendFrame({
        type: "http-response",
        streamId: frame.streamId,
        status: 200,
        headers: { "content-type": "application/json" },
      });
      hub.message(
        child,
        Buffer.from(
          encodeBinaryStreamFrame(
            0x01,
            frame.streamId,
            Buffer.from(
              JSON.stringify({
                attemptID: id,
                app: frame.channel,
                path: frame.path,
                method: frame.method,
                body: Buffer.from(frame.data, "base64").toString(),
                headers: frame.headers,
              }),
            ),
          ),
        ),
      );
      sendFrame({ type: "stream-end", streamId: frame.streamId });
      return 1;
    },
  } as unknown as ServerWebSocket<RuntimeSocketData>;
  hub.open(child);
  sendFrame({
    type: "hello",
    role: "child",
    channels: [
      { name: "app", kind: "app" },
      { name: "app-forms", kind: "app" },
    ],
  });
  const kabiroDeny = (label: string) => () => {
    onKabiroCall();
    return new Response(label, { status: 403 });
  };
  return {
    hub,
    services: {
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
            .some((v) => v.trim() === `kabiro_runtime_access=${app}`)
            ? app
            : undefined,
        redeem: async (url: URL, _a: string, _r: string, cookiePath: string) =>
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
      staticAssets: kabiroDeny("Kabiro document"),
      serverFunctionEndpoint: kabiroDeny("Kabiro command"),
    } as unknown as Parameters<typeof startKabiroTransport>[0],
  };
}

describe("runtime-origin routing and API grants", () => {
  test("App grants target isolated origin root and failed Preview navigation renders safe HTML error", async () => {
    const [authorized, grants]: [unknown[], unknown[]] = [[], []];
    const api = createApiProtocol({
      kabiroOrigin: origin,
      requireSession: async () => ({ user: { id: "actor" }, session: { id: "session" } }),
      requireRuntime: async (...args: unknown[]) => {
        authorized.push(args);
        return "project-1";
      },
      mcpOAuthCallback: async () => undefined,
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
      expect([dest.hostname, dest.pathname, dest.searchParams.get("kabiro-grant")]).toEqual([
        `${hex}${channel === "app-forms" ? "app-forms" : `-${channel}`}.runtime.kabiro.example`,
        new URL(suffix, origin).pathname,
        "owned",
      ]);
      if (channel === "app-forms")
        expect([dest.searchParams.get("revision"), dest.searchParams.get("route")]).toEqual([
          "1",
          "/forms/",
        ]);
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
    const { hub, services } = createHubServices(() => kabiroCalls++);
    await withEnv({ KABIRO_PORT: "0", KABIRO_BASE_URL: origin }, async () => {
      const servers = startKabiroTransport(services);
      try {
        const base = `http://127.0.0.1:${servers[0]?.port}`;
        const wsBase = base.replace("http:", "ws:");
        const hit = (path: string, headers: Record<string, string>, init?: RequestInit) =>
          fetch(`${base}${path}`, { ...init, headers });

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
            const res = await hit(
              `${path}?q=one`,
              spoofHeaders(host, `kabiro_runtime_access=${app}; starter.session_token=owned`),
            );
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
            for (const s of ["authorization", "host", "forwarded"])
              expect(forwarded.headers).not.toHaveProperty(s);
          }

          const grant = await hit(
            `/runtime/${id}/preview/${app}/?kabiro-grant=owned`,
            { host },
            { redirect: "manual" },
          );
          expect(grant.status).toBe(302);
          expect(grant.headers.get("set-cookie")).toContain("Path=/");
          expect(grant.headers.get("set-cookie")).not.toContain("Path=/runtime/");
          expect((await hit("/api/private", { host })).status).toBe(401);

          const draftPath = "/forms-preview/drafts/owned?revision=1&route=%2Fforms%2F";
          const nav = await hit(
            draftPath,
            { host, "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" },
            { redirect: "manual" },
          );
          expect(nav.status).toBe(302);
          const access = new URL(nav.headers.get("location") ?? "https://missing.invalid");
          expect([
            access.origin,
            access.pathname,
            access.searchParams.get("path"),
            access.searchParams.has("embed"),
          ]).toEqual([
            origin,
            "/api/runtime-access",
            `/runtime/${id}/preview/${app}${draftPath}`,
            false,
          ]);
          expect([nav.headers.get("set-cookie"), nav.headers.get("referrer-policy")]).toEqual([
            null,
            "no-referrer",
          ]);
          expect(nav.headers.get("cache-control")).toContain("no-store");

          for (const [mode, dest, method] of [
            ["navigate", "iframe", "GET"],
            ["cors", "document", "GET"],
            ["navigate", "document", "POST"],
          ] as const) {
            const blocked = await hit(
              draftPath,
              { host, "sec-fetch-mode": mode, "sec-fetch-dest": dest },
              { method, redirect: "manual" },
            );
            expect([blocked.status, blocked.headers.get("location")]).toEqual([401, null]);
          }
          expect(
            (
              await hit(
                "/?kabiro-grant=invalid",
                { host, "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" },
                { redirect: "manual" },
              )
            ).status,
          ).toBe(401);
          if (app === "app-forms")
            expect(
              (await hit("/api/private", { host, cookie: "kabiro_runtime_access=app" })).status,
            ).toBe(401);

          const submitted = await hit(
            "/api/submit",
            { host, cookie: `kabiro_runtime_access=${app}` },
            { method: "POST", body: "retained App request" },
          );
          expect(submitted.status).toBe(200);
          expect(await submitted.json()).toMatchObject({
            attemptID: id,
            app,
            path: "/api/submit",
            method: "POST",
            body: "retained App request",
          });
        }

        const appHost = `${hex}-app.runtime.kabiro.example`;
        for (const host of ["kabiro.example", "foreign.example", `${appHost}.evil.test`]) {
          const prefix = `/runtime/${id}/preview/app`;
          const res = await hit(`${prefix}/@vite/client?route=%2Fforms%2F`, {
            host,
            cookie: "kabiro_runtime_access=app",
            "x-forwarded-host": appHost,
            "x-forwarded-proto": "https",
            "x-forwarded-prefix": "",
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
            await hit("/?q=original", {
              host: "01994a7d000070008000000000000002-app.runtime.kabiro.example",
              cookie: "kabiro_runtime_access=app",
              "x-forwarded-host": appHost,
            })
          ).status,
        ).toBe(401);
        const ide = await hit(
          `/runtime/${id}/ide/`,
          { host: "kabiro.example", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" },
          { redirect: "manual" },
        );
        expect([ide.status, ide.headers.get("location")]).toEqual([404, null]);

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
          [appHost, "app", `/runtime/${id}/app`, "", "https"],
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
              headers: spoofHeaders(
                host,
                `kabiro_runtime_access=${channel}; starter.session_token=app`,
                appHost,
                "https",
              ),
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
          for (const s of ["authorization", "host", "forwarded", "sec-websocket-key"])
            expect(forwarded.headers).not.toHaveProperty(s);
        }

        expect(kabiroCalls).toBe(0);
        expect((await hit("/", { host: "kabiro.example" })).status).toBe(403);
        expect(kabiroCalls).toBe(1);
      } finally {
        hub.revoke(id);
        for (const server of servers) await server.stop(true);
      }
    });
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
  });

  test("runtime Source grant routing validates capability and delegates to unified authorizeRuntimeSourceIn", async () => {
    const attemptID = crypto.randomUUID();
    const grants: Array<{ text: string; parameters: unknown[] }> = [];
    let transactions = 0;
    const record = (text: string, parameters: unknown[]) => {
      grants.push({ text, parameters });
      return Promise.resolve([]);
    };
    const transaction = Object.assign(
      (strings: TemplateStringsArray, ...parameters: unknown[]) =>
        record(strings.join("?"), parameters),
      { unsafe: record },
    ) as unknown as postgres.TransactionSql;
    const client = {
      options: { parsers: {}, serializers: {} },
      async begin<T>(cb: (sql: postgres.TransactionSql) => Promise<T>) {
        transactions++;
        return cb(transaction);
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
    expect([transactions, grants.length]).toEqual([0, 0]);
    expect((await protocol(req())).status).toBe(404);
    expect([transactions, grants.length]).toEqual([1, 1]);
    expect(grants[0]?.text).toContain("a.spec IS NOT NULL");
    expect(grants[0]?.text).toMatch(/kabiro"?\."?runtime_attempt/);
    expect(grants[0]?.text).toMatch(/kabiro"?\."?project/);
    expect(grants[0]?.parameters).toContain(attemptID);
  });

  test("health protocol requires current startup bootstrap marker for installation=complete", () =>
    withTempDir("kabiro-readiness-", (dir) =>
      withEnv({ KABIRO_STATE_DIRECTORY: dir }, async () => {
        const marker = join(dir, "kubernetes-ready.json");
        const health = createKabiroProtocols({
          kabiroOrigin: "http://127.0.0.1:3000",
          startupID: "current-startup",
        } as unknown as KabiroProtocolServices).health;
        const checkComplete = () =>
          health(new Request("http://127.0.0.1:3000/health/ready?installation=complete"));
        expect((await health(new Request("http://127.0.0.1:3000/health/ready"))).status).toBe(200);
        expect((await checkComplete()).status).toBe(503);
        for (const invalid of [JSON.stringify({ startupID: "old" }), "incomplete"]) {
          await writeFile(marker, invalid);
          expect((await checkComplete()).status).toBe(503);
        }
        await writeFile(marker, JSON.stringify({ startupID: "current-startup" }));
        const ready = await checkComplete();
        expect([ready.status, ready.headers.get("x-open-kabiro-startup")]).toEqual([
          200,
          "current-startup",
        ]);
        await rm(marker);
        expect((await checkComplete()).status).toBe(503);
      }),
    ));
});
