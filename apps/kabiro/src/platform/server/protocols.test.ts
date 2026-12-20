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

type BunWsCtor = typeof WebSocket & {
  new (url: string, options: Bun.WebSocketOptions & { protocols?: string[] }): WebSocket;
};

async function wsOnce(url: string, options: Bun.WebSocketOptions & { protocols?: string[] }) {
  const s = new (WebSocket as BunWsCtor)(url, options);
  try {
    return JSON.parse(
      await new Promise<string>((res, rej) => {
        s.onmessage = (e) => res(String(e.data));
        s.onerror = () => rej(new Error("ws error"));
        s.onclose = () => rej(new Error("ws closed"));
      }),
    );
  } finally {
    s.close();
  }
}

function makeHub(onKabiroCall: () => void) {
  const hub = new RuntimeHub(async () => {});
  const send = (obj: unknown) => hub.message(child, JSON.stringify(obj));
  const child = {
    data: { kind: "connector", role: "child", attemptID: id, generation: 1 },
    close() {},
    send(raw: string) {
      const f = JSON.parse(String(raw));
      if (f.type !== "http-request") return 1;
      send({
        type: "http-response",
        streamId: f.streamId,
        status: 200,
        headers: { "content-type": "application/json" },
      });
      hub.message(
        child,
        Buffer.from(
          encodeBinaryStreamFrame(
            0x01,
            f.streamId,
            Buffer.from(
              JSON.stringify({
                app: f.channel,
                path: f.path,
                method: f.method,
                body: Buffer.from(f.data, "base64").toString(),
                headers: f.headers,
              }),
            ),
          ),
        ),
      );
      send({ type: "stream-end", streamId: f.streamId });
      return 1;
    },
  } as unknown as ServerWebSocket<RuntimeSocketData>;
  hub.open(child);
  send({
    type: "hello",
    role: "child",
    channels: [
      { name: "app", kind: "app" },
      { name: "app-forms", kind: "app" },
    ],
  });
  const deny = () => () => {
    onKabiroCall();
    return new Response("denied", { status: 403 });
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
        authorize: async (req: Request, aid: string, role: string, app = "app") =>
          aid === id &&
          role === "app" &&
          req.headers.get("cookie")?.includes(`kabiro_runtime_access=${app}`)
            ? app
            : undefined,
        redeem: async (url: URL, _a: string, _r: string, path: string) =>
          url.searchParams.get("kabiro-grant") === "owned"
            ? new Response(null, {
                status: 302,
                headers: { "set-cookie": `owned=1; Path=${path}` },
              })
            : undefined,
      },
      runtimeHub: {
        hasAppChannel: hub.hasAppChannel.bind(hub),
        request: hub.request.bind(hub),
        open: (s: ServerWebSocket<RuntimeSocketData>) => s.send(JSON.stringify(s.data)),
        close: () => {},
        message: () => {},
      },
      staticAssets: deny(),
      serverFunctionEndpoint: deny(),
    } as unknown as Parameters<typeof startKabiroTransport>[0],
  };
}

describe("runtime-origin routing, grants, internal & health protocols", () => {
  test("App grants target isolated origin and failed Preview renders safe HTML error", async () => {
    const api = createApiProtocol({
      kabiroOrigin: origin,
      requireSession: async () => ({ user: { id: "actor" }, session: { id: "sess" } }),
      requireRuntime: async () => "p1",
      mcpOAuthCallback: async () => undefined,
      reviewMediaRoutes: async () => undefined,
      sourceProtocol: async () => undefined,
      demandRuntime: async () => true,
      runtimeReady: async () => true,
      runtimeHub: { hasAppChannel: () => true },
      runtimeAccess: { issue: async () => "owned" },
    } as unknown as Parameters<typeof createApiProtocol>[0]);

    for (const [route, suffix, host] of [
      ["app", "/", `${hex}-app.runtime.kabiro.example`],
      ["preview/app-forms", "/drafts?r=1", `${hex}app-forms.runtime.kabiro.example`],
    ] as const) {
      const res = await api(
        new Request(
          `${origin}/api/runtime-access?${new URLSearchParams({ path: `/runtime/${id}/${route}${suffix}`, embed: "1" })}`,
        ),
      );
      const dest = new URL(res.headers.get("location") ?? "");
      expect([res.status, dest.hostname, dest.searchParams.get("kabiro-grant")]).toEqual([
        302,
        host,
        "owned",
      ]);
    }
    expect(
      (await api(new Request(`${origin}/api/runtime-access?path=/runtime/${id}/ide/`))).status,
    ).toBe(400);

    const err = await createRuntimeProtocol({
      kabiroOrigin: origin,
      runtimeReady: async () => true,
      demandRuntime: async () => true,
      runtimeAccess: {
        user: async () => "actor",
        authorize: async () => "tok",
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
    expect([err.status, err.headers.get("content-type")?.includes("text/html")]).toEqual([
      503,
      true,
    ]);
    const body = await err.text();
    expect(body).toContain("kabiro-preview-document-failed");
    expect(body).not.toContain("channel request failed");
  });

  test("isolated App origins serve HTTP, redirects, and WebSockets without entering Kabiro", async () => {
    let kabiroCalls = 0;
    const { hub, services } = makeHub(() => kabiroCalls++);
    await withEnv({ KABIRO_PORT: "0", KABIRO_BASE_URL: origin }, async () => {
      const servers = startKabiroTransport(services);
      try {
        const base = `http://127.0.0.1:${servers[0]?.port}`;
        const wsBase = base.replace("http:", "ws:");
        const hit = (p: string, headers: Record<string, string>, init?: RequestInit) =>
          fetch(`${base}${p}`, { ...init, headers });
        const appHost = `${hex}-app.runtime.kabiro.example`;
        const formsHost = `${hex}app-forms.runtime.kabiro.example`;

        for (const [app, host] of [
          ["app", appHost],
          ["app-forms", formsHost],
        ] as const) {
          const res = await hit("/api/session?q=1", {
            host,
            origin: `https://${host}`,
            cookie: `kabiro_runtime_access=${app}; starter.session=1`,
            authorization: "Bearer sec",
            "x-forwarded-host": "spoof.test",
          });
          const fwd = await res.json();
          expect(fwd).toMatchObject({
            app,
            path: "/api/session?q=1",
            headers: {
              "x-forwarded-host": host,
              "x-forwarded-proto": "https",
              "x-forwarded-prefix": "",
              cookie: "starter.session=1",
            },
          });
          expect(fwd.headers).not.toHaveProperty("authorization");

          const grant = await hit(
            `/runtime/${id}/preview/${app}/?kabiro-grant=owned`,
            { host },
            { redirect: "manual" },
          );
          expect([grant.status, grant.headers.get("set-cookie")?.includes("Path=/")]).toEqual([
            302,
            true,
          ]);

          const nav = await hit(
            "/drafts?r=1",
            { host, "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" },
            { redirect: "manual" },
          );
          expect([nav.status, new URL(nav.headers.get("location") ?? "").pathname]).toEqual([
            302,
            "/api/runtime-access",
          ]);
          expect(
            (
              await hit(
                "/drafts",
                { host, "sec-fetch-mode": "navigate", "sec-fetch-dest": "iframe" },
                { redirect: "manual" },
              )
            ).status,
          ).toBe(401);
          expect((await hit("/api/private", { host })).status).toBe(401);
        }

        const mounted = await hit(`/runtime/${id}/preview/app/@vite/client`, {
          host: "kabiro.example",
          cookie: "kabiro_runtime_access=app",
        });
        expect(await mounted.json()).toMatchObject({
          path: "/@vite/client",
          headers: { "x-forwarded-prefix": `/runtime/${id}/preview/app` },
        });
        expect((await hit(`/runtime/${id}/ide/`, { host: "kabiro.example" })).status).toBe(404);

        const ws = await wsOnce(`${wsBase}/?token=hmr`, {
          protocols: ["vite-hmr"],
          headers: {
            host: formsHost,
            cookie: "kabiro_runtime_access=app-forms",
            origin: `https://${formsHost}`,
          },
        });
        expect(ws).toMatchObject({
          channel: "app-forms",
          path: "/?token=hmr",
          protocol: "vite-hmr",
          headers: { "x-forwarded-host": formsHost, "x-forwarded-prefix": "" },
        });

        const mountedWs = await wsOnce(`${wsBase}/runtime/${id}/app/@vite/client`, {
          protocols: ["vite-hmr"],
          headers: {
            host: "kabiro.example",
            cookie: "kabiro_runtime_access=app",
            authorization: "Bearer sec",
          },
        });
        expect(mountedWs).toMatchObject({
          channel: "app",
          headers: { "x-forwarded-prefix": `/runtime/${id}/app` },
        });
        expect(mountedWs.headers).not.toHaveProperty("authorization");

        expect(kabiroCalls).toBe(0);
        expect((await hit("/", { host: "kabiro.example" })).status).toBe(403);
        expect(kabiroCalls).toBe(1);
      } finally {
        hub.revoke(id);
        for (const s of servers) await s.stop(true);
      }
    });
  }, 10_000);

  test("internal protocol maps CommandError, validates runtime source capability, and health checks startup marker", async () => {
    const failing = createInternalProtocol({
      kabiroOrigin: "https://kabiro.test",
      runtimeEnvironmentByActorEndpoint: async () => {
        throw new CommandError("unavailable", "Down");
      },
    } as unknown as Parameters<typeof createInternalProtocol>[0]);
    const errRes = await failing(
      new Request("https://kabiro.test/internal/runtime-environment/by-actor"),
    );
    expect([errRes.status, await errRes.json()]).toEqual([
      503,
      { error: "Down", code: "unavailable" },
    ]);
    expect(
      (await failing(new Request(`https://kabiro.test/internal/runtime-environment/${id}`))).status,
    ).toBe(404);

    const attemptID = crypto.randomUUID();
    const grants: Array<{ text: string; parameters: unknown[] }> = [];
    let txs = 0;
    const record = (text: string, parameters: unknown[]) => {
      grants.push({ text, parameters });
      return Promise.resolve([]);
    };
    const tx = Object.assign((s: TemplateStringsArray, ...p: unknown[]) => record(s.join("?"), p), {
      unsafe: record,
    }) as unknown as postgres.TransactionSql;
    const client = {
      options: { parsers: {}, serializers: {} },
      async begin<T>(cb: (sql: postgres.TransactionSql) => Promise<T>) {
        txs++;
        return cb(tx);
      },
    } as unknown as postgres.Sql;
    const proto = createInternalProtocol({
      kabiroOrigin: "https://kabiro.test",
      database: { client, db: drizzle({ client, relations: defineRelations(dbSchema) }) },
    } as unknown as Parameters<typeof createInternalProtocol>[0]);
    const cap = runtimeSourceCapability(attemptID);
    const bad = (cap.startsWith("0") ? "1" : "0").repeat(64);
    expect(
      (
        await proto(
          new Request(`https://kabiro.test/internal/runtime-source/${attemptID}/${bad}/info/refs`),
        )
      ).status,
    ).toBe(404);
    expect(txs).toBe(0);
    expect(
      (
        await proto(
          new Request(`https://kabiro.test/internal/runtime-source/${attemptID}/${cap}/info/refs`),
        )
      ).status,
    ).toBe(404);
    expect([
      txs,
      grants[0]?.text.includes("w.spec IS NOT NULL"),
      grants[0]?.parameters.includes(attemptID),
    ]).toEqual([1, true, true]);

    await withTempDir("kabiro-ready-", (dir) =>
      withEnv({ KABIRO_STATE_DIRECTORY: dir }, async () => {
        const marker = join(dir, "kubernetes-ready.json");
        const health = createKabiroProtocols({
          kabiroOrigin: "http://127.0.0.1:3000",
          startupID: "s1",
        } as unknown as KabiroProtocolServices).health;
        const complete = () =>
          health(new Request("http://127.0.0.1:3000/health/ready?installation=complete"));
        expect([
          (await health(new Request("http://127.0.0.1:3000/health/ready"))).status,
          (await complete()).status,
        ]).toEqual([200, 503]);
        await writeFile(marker, JSON.stringify({ startupID: "old" }));
        expect((await complete()).status).toBe(503);
        await writeFile(marker, JSON.stringify({ startupID: "s1" }));
        expect((await complete()).status).toBe(200);
        await rm(marker);
        expect((await complete()).status).toBe(503);
      }),
    );
  });
});
