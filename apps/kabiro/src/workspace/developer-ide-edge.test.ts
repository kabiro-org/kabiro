import { expect, test } from "bun:test";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { CommandError } from "../command-error";
import { createDeveloperIDEEdge } from "./developer-ide-edge";

// These cases test HTTP/Socket.IO forwarding, not PostgreSQL semantics.
// The retained-grant, concurrent redemption and revocation proof uses real
// PostgreSQL in test/integration/developer-ide-access-recovery.test.ts.
function editorAccessDatabase() {
  const credentials = new Map<string, { id: string; value: string }>();
  const execute = (query: string, values: unknown[]) => {
    const key = String(values[0]);
    if (query.startsWith('insert into "auth"."verification"')) {
      credentials.set(String(values[1]), { id: key, value: String(values[2]) });
      return [];
    }
    if (query.startsWith('select "value" from "auth"."verification"')) {
      const row = credentials.get(key);
      return row ? [[row.value]] : [];
    }
    if (query.startsWith('delete from "auth"."verification"') && query.includes('"identifier" =')) {
      const row = credentials.get(key);
      credentials.delete(key);
      return row ? [[row.id]] : [];
    }
    if (query.includes('"auth"."verification"')) return [];
    return [["fixture-session"]];
  };
  const client = {
    // Drizzle's existing driver consumes positional rows. This local HTTP-only
    // stub still owns just the nonce store; PostgreSQL tests own its semantics.
    unsafe(query: string, values: unknown[] = []) {
      const rows = Promise.resolve(execute(query, values));
      return Object.assign(rows, { values: () => rows });
    },
    async begin<T>(run: (sql: typeof client) => Promise<T>): Promise<T> {
      return run(client);
    },
  } as unknown as ReturnType<typeof createDatabase>["client"];
  return { client, db: drizzleTransaction(client) } as Parameters<typeof createDeveloperIDEEdge>[0];
}

test("streamed native file POSTs survive execution-route inspection and reach source exactly once", async () => {
  const userID = "abdabd34-6496-40f1-afbf-86187708037c";
  const workspaceID = "11111111-1111-4111-8111-111111111111";
  const calls: string[] = [];
  const edge = createDeveloperIDEEdge(
    editorAccessDatabase(),
    { get: async () => ({ epoch: 1, state: "ready" }) } as unknown as Parameters<
      typeof createDeveloperIDEEdge
    >[1],
    {
      async forward(id: string, actor: string, operation: string, request: Request) {
        expect([id, actor]).toEqual([workspaceID, userID]);
        expect(await request.json()).toEqual({ path: "" });
        calls.push(operation);
        return Response.json({ operation });
      },
    } as unknown as Parameters<typeof createDeveloperIDEEdge>[2],
    "http://127.0.0.1:3000",
    {
      revokeEditor() {},
      async route() {
        return undefined;
      },
    } as unknown as Parameters<typeof createDeveloperIDEEdge>[4],
  );
  const redeemed = await edge.route(
    new Request(await edge.issue(userID, "fixture-session", false)),
  );
  const location = redeemed.headers.get("location");
  const cookie = redeemed.headers.get("set-cookie")?.split(";")[0];
  if (!location || !cookie) throw new Error("Owned editor grant was not redeemed");
  const root = new URL(location);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      return edge.route(new Request(new URL(path, root.origin), request));
    },
  });
  try {
    for (const operation of ["stat", "list"]) {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"path":'));
          controller.enqueue(new TextEncoder().encode('""}'));
          controller.close();
        },
      });
      const path = new URL(`__factory/workspaces/${workspaceID}/source/${operation}`, root)
        .pathname;
      const response = await fetch(new URL(path, server.url), {
        method: "POST",
        headers: { cookie, origin: root.origin, "content-type": "application/json" },
        body,
        signal: AbortSignal.timeout(2_000),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ operation });
    }
    expect(calls).toEqual(["stat", "list"]);
  } finally {
    await server.stop(true);
  }
});

test("the authenticated Editor edge admits native Theia Socket.IO and keeps origin/path fences", async () => {
  const userID = "abdabd34-6496-40f1-afbf-86187708037c";
  const factoryOrigin = "http://127.0.0.1:3000";
  const edge = createDeveloperIDEEdge(
    editorAccessDatabase(),
    {
      get: async () => ({ epoch: 1, state: "ready" }),
      connection: async () => "http://127.0.0.1:12345",
    } as unknown as Parameters<typeof createDeveloperIDEEdge>[1],
    {} as Parameters<typeof createDeveloperIDEEdge>[2],
    factoryOrigin,
    { revokeEditor() {} } as unknown as Parameters<typeof createDeveloperIDEEdge>[4],
  );
  const issued = await edge.issue(userID, "fixture-session", false);
  const redeemed = await edge.route(new Request(issued));
  const location = redeemed.headers.get("location");
  const cookie = redeemed.headers.get("set-cookie")?.split(";")[0];
  if (!location || !cookie) throw new Error("Expected the authenticated editor redirect");
  const root = new URL(location);
  const socketURL = new URL("socket.io/?EIO=4&transport=websocket", root);
  const request = (url = socketURL, origin = root.origin, credential = cookie) =>
    new Request(url, {
      headers: { origin, cookie: credential },
    });
  const data = await edge.socketData(request());
  expect(data instanceof Response).toBe(false);
  if (data instanceof Response) throw new Error(`Native Socket.IO was refused: ${data.status}`);
  expect(data.backendURL).toBe("ws://127.0.0.1:12345/socket.io/?EIO=4&transport=websocket");
  expect(data.userID).toBe(userID);
  expect(data.epoch).toBe(1);
  const foreign = await edge.socketData(request(socketURL, "https://foreign.invalid"));
  expect(foreign instanceof Response && foreign.status).toBe(403);
  const unauthorized = await edge.socketData(request(socketURL, root.origin, ""));
  expect(unauthorized instanceof Response && unauthorized.status).toBe(401);
  const other = await edge.socketData(request(new URL("arbitrary-socket", root)));
  expect(other instanceof Response && other.status).toBe(404);
});

test("Workspace presentation uses authenticated source authority without opening compute", async () => {
  const userID = "abdabd34-6496-40f1-afbf-86187708037c";
  const workspaceID = "11111111-1111-4111-8111-111111111111";
  const reads: string[] = [];
  const edge = createDeveloperIDEEdge(
    editorAccessDatabase(),
    { get: async () => ({ epoch: 1, state: "ready" }) } as unknown as Parameters<
      typeof createDeveloperIDEEdge
    >[1],
    {
      async get(id: string, actor: string) {
        if (id !== workspaceID || actor !== userID) throw Error("Workspace not found");
        reads.push(id);
        return { workspaceID, label: "Ticket · Support requests", state: "ready" };
      },
    } as unknown as Parameters<typeof createDeveloperIDEEdge>[2],
    "http://127.0.0.1:3000",
    {
      revokeEditor() {},
      async route() {
        throw Error("Presentation must not start or observe execution");
      },
    } as unknown as Parameters<typeof createDeveloperIDEEdge>[4],
  );
  const issued = await edge.issue(userID, "fixture-session", false);
  const redeemed = await edge.route(new Request(issued));
  const location = redeemed.headers.get("location");
  const cookie = redeemed.headers.get("set-cookie")?.split(";")[0];
  if (!location || !cookie) throw new Error("Expected the authenticated editor redirect");
  const root = new URL(location);
  const path = `__factory/workspaces/${workspaceID}/source/context`;
  const request = (credential = cookie) =>
    new Request(new URL(path, root), { headers: { cookie: credential } });
  const unauthorized = await edge.route(request(""));
  expect(unauthorized.status).toBe(401);
  expect(reads).toEqual([]);
  const response = await edge.route(request());
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ workspaceID, label: "Ticket · Support requests" });
  expect(reads).toEqual([workspaceID]);
  await expect(
    edge.route(
      new Request(
        new URL("__factory/workspaces/22222222-2222-4222-8222-222222222222/source/context", root),
        { headers: { cookie } },
      ),
    ),
  ).rejects.toThrow("Workspace not found");
});

test("temporary editor preparation keeps its grant and recovers the initial document without a new epoch", async () => {
  const userID = "abdabd34-6496-40f1-afbf-86187708037c";
  let state: "ready" | "preparing" | "stop-intended" = "ready";
  let backendRequests = 0;
  const backend = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      backendRequests++;
      return new Response("native editor ready", { headers: { "content-type": "text/html" } });
    },
  });
  const edge = createDeveloperIDEEdge(
    editorAccessDatabase(),
    {
      get: async () => ({ epoch: 1, state }),
      async connection() {
        if (state !== "ready") throw new CommandError("unavailable", "Editor is preparing");
        return backend.url.origin;
      },
    } as unknown as Parameters<typeof createDeveloperIDEEdge>[1],
    {} as Parameters<typeof createDeveloperIDEEdge>[2],
    "http://127.0.0.1:3000",
    { revokeEditor() {}, route: async () => undefined } as unknown as Parameters<
      typeof createDeveloperIDEEdge
    >[4],
  );
  try {
    const issued = await edge.issue(userID, "fixture-session", false);
    const redeemed = await edge.route(new Request(issued));
    const location = redeemed.headers.get("location");
    const cookie = redeemed.headers.get("set-cookie")?.split(";")[0];
    if (!location || !cookie) throw new Error("Expected the authenticated editor redirect");
    const request = () => new Request(location, { headers: { cookie, accept: "text/html" } });
    state = "preparing";
    const waiting = await edge.route(request());
    expect(waiting.status).toBe(503);
    expect(await waiting.text()).toContain('http-equiv="refresh"');
    expect(backendRequests).toBe(0);
    state = "ready";
    const ready = await edge.route(request());
    expect(ready.status).toBe(200);
    expect(await ready.text()).toBe("native editor ready");
    expect(backendRequests).toBe(1);
    state = "stop-intended";
    expect((await edge.route(request())).status).toBe(401);
    state = "ready";
    // Stop revokes the grant permanently. Readiness recovery cannot revive it.
    expect((await edge.route(request())).status).toBe(401);
    expect(backendRequests).toBe(1);
  } finally {
    await backend.stop(true);
  }
});

test("Theia application files keep their negotiated compression and revalidate while editor data stays uncached", async () => {
  const userID = "abdabd34-6496-40f1-afbf-86187708037c";
  const script = Bun.gzipSync("console.log('theia');".repeat(2_000));
  const backend = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/bundle.js") {
        if (request.headers.get("if-none-match") === '"bundle-1"')
          return new Response(null, { status: 304, headers: { etag: '"bundle-1"' } });
        return new Response(script, {
          headers: {
            "content-type": "text/javascript",
            "content-encoding": "gzip",
            etag: '"bundle-1"',
          },
        });
      }
      return new Response("workspace file", {
        headers: { "content-type": "text/javascript", etag: '"data-1"' },
      });
    },
  });
  const edge = createDeveloperIDEEdge(
    editorAccessDatabase(),
    {
      get: async () => ({ epoch: 1, state: "ready" }),
      connection: async () => backend.url.origin,
    } as unknown as Parameters<typeof createDeveloperIDEEdge>[1],
    {} as Parameters<typeof createDeveloperIDEEdge>[2],
    "http://127.0.0.1:3000",
    { revokeEditor() {}, route: async () => undefined } as unknown as Parameters<
      typeof createDeveloperIDEEdge
    >[4],
  );
  try {
    const issued = await edge.issue(userID, "fixture-session", false);
    const redeemed = await edge.route(new Request(issued));
    const location = redeemed.headers.get("location");
    const cookie = redeemed.headers.get("set-cookie")?.split(";")[0];
    if (!location || !cookie) throw new Error("Expected the authenticated editor redirect");
    const get = (path: string, headers: Record<string, string> = {}) =>
      edge.route(new Request(new URL(path, location), { headers: { cookie, ...headers } }));
    const bundle = await get("bundle.js", { "accept-encoding": "gzip" });
    expect(bundle.headers.get("content-encoding")).toBe("gzip");
    expect(bundle.headers.get("cache-control")).toBe("private, no-cache");
    expect(bundle.headers.get("vary")).toBe("Accept-Encoding");
    expect(new Uint8Array(await bundle.arrayBuffer())).toEqual(script);
    const unchanged = await get("bundle.js", {
      "accept-encoding": "gzip",
      "if-none-match": '"bundle-1"',
    });
    expect(unchanged.status).toBe(304);
    const data = await get("workspace/data.js", { "accept-encoding": "gzip" });
    expect(data.headers.get("cache-control")).toBe("no-store");
    expect(data.headers.has("content-encoding")).toBe(false);
    expect(await data.text()).toBe("workspace file");
  } finally {
    await backend.stop(true);
  }
});

test("hashed Theia bundle assets receive immutable cache headers while HTML entrypoints stay private, no-cache", async () => {
  const userID = "abdabd34-6496-40f1-afbf-86187708037c";
  const backend = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/" || path === "/index.html") {
        return new Response("<!doctype html><html></html>", {
          headers: { "content-type": "text/html", etag: '"html-1"' },
        });
      }
      if (path === "/missing.0123abcd.js") {
        return new Response("not found", { status: 404 });
      }
      return new Response("asset-bytes", {
        headers: { "content-type": "application/octet-stream", etag: '"asset-1"' },
      });
    },
  });
  const edge = createDeveloperIDEEdge(
    editorAccessDatabase(),
    {
      get: async () => ({ epoch: 1, state: "ready" }),
      connection: async () => backend.url.origin,
    } as unknown as Parameters<typeof createDeveloperIDEEdge>[1],
    {} as Parameters<typeof createDeveloperIDEEdge>[2],
    "http://127.0.0.1:3000",
    { revokeEditor() {}, route: async () => undefined } as unknown as Parameters<
      typeof createDeveloperIDEEdge
    >[4],
  );
  try {
    const issued = await edge.issue(userID, "fixture-session", false);
    const redeemed = await edge.route(new Request(issued));
    const location = redeemed.headers.get("location");
    const cookie = redeemed.headers.get("set-cookie")?.split(";")[0];
    if (!location || !cookie) throw new Error("Expected the authenticated editor redirect");
    const get = (path: string) =>
      edge.route(new Request(new URL(path, location), { headers: { cookie } }));

    for (const hashed of [
      "bundle.0123abcd.js",
      "main.deadbeef1234.css",
      "codicon.12345678.ttf",
      "icon.abcdef12.svg",
      "parser.abcdef12.wasm",
      "0123456789abcdef1234.woff2",
    ]) {
      const res = await get(hashed);
      expect(res.status, hashed).toBe(200);
      expect(res.headers.get("cache-control"), hashed).toBe("private, max-age=3600, immutable");
    }

    for (const html of ["", "index.html"]) {
      const res = await get(html);
      expect(res.status, html).toBe(200);
      expect(res.headers.get("cache-control"), html).toBe("private, no-cache");
    }

    const missing = await get("missing.0123abcd.js");
    expect(missing.status).toBe(404);
    expect(missing.headers.get("cache-control")).toBe("no-store");
  } finally {
    await backend.stop(true);
  }
});

test("upstream fetch failure refreshes editor endpoint and retries once cleanly", async () => {
  const userID = "abdabd34-6496-40f1-afbf-86187708037c";
  const dead = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      return new Response("stale");
    },
  });
  const staleOrigin = dead.url.origin;
  await dead.stop(true);
  const replacement = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      return new Response("recovered-asset", {
        headers: { "content-type": "text/javascript", etag: '"v2"' },
      });
    },
  });
  let connections = 0;
  const edge = createDeveloperIDEEdge(
    editorAccessDatabase(),
    {
      get: async () => ({ epoch: 1, state: "ready" }),
      async connection() {
        connections++;
        return connections === 1 ? staleOrigin : replacement.url.origin;
      },
    } as unknown as Parameters<typeof createDeveloperIDEEdge>[1],
    {} as Parameters<typeof createDeveloperIDEEdge>[2],
    "http://127.0.0.1:3000",
    { revokeEditor() {}, route: async () => undefined } as unknown as Parameters<
      typeof createDeveloperIDEEdge
    >[4],
  );
  try {
    const issued = await edge.issue(userID, "fixture-session", false);
    const redeemed = await edge.route(new Request(issued));
    const location = redeemed.headers.get("location");
    const cookie = redeemed.headers.get("set-cookie")?.split(";")[0];
    if (!location || !cookie) throw new Error("Expected the authenticated editor redirect");
    const response = await edge.route(
      new Request(new URL("bundle.0123abcd.js", location), { headers: { cookie } }),
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("recovered-asset");
    expect(connections).toBe(2);
  } finally {
    await replacement.stop(true);
  }
});
