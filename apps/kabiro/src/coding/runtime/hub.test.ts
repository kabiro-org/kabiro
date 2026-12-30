import { expect, test } from "bun:test";
import { hashConnectorToken } from "#domain/runtime";
import { appRuntimeHeaders } from "./app-headers";
import { RuntimeHub, scopeAppCookies } from "./hub";

test.each([undefined, "allowed"])("workspace sockets revoke except %s", async (excludeUserID) => {
  const hub = new RuntimeHub(async () => {});
  const actor = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('data: {"type":"hello"}\n\n'));
          },
        }),
      ),
  });
  try {
    for (const id of ["workspace", "other"]) {
      hub.allow(id, "hash", "actor", {
        token: "token",
        listenURL: `http://127.0.0.1:${actor.port}`,
      });
      hub.connect(id);
      await hub.waitForUpdate(id, 2_000);
    }
    const sockets = [
      ["workspace", "terminal", "allowed"],
      ["workspace", "language", "other"],
      ["workspace", "app", "other"],
      ["other", "terminal", "other"],
      ["workspace", "terminal", undefined],
    ].map(([attemptID, channel, userID]) => {
      const closed: number[] = [];
      const socket = {
        data: {
          attemptID,
          channel,
          path: "/",
          ...(userID ? { owner: { userID, projectID: "project" } } : {}),
        },
        close: (code: number) => closed.push(code),
      } as unknown as Parameters<RuntimeHub["open"]>[0];
      hub.open(socket);
      return closed;
    });
    hub.revokeWorkspaceSockets("workspace", excludeUserID);
    expect(sockets).toEqual([excludeUserID ? [] : [1008], [1008], [], [], [1008]]);
  } finally {
    await hub.closeAll();
    await actor.stop(true);
  }
});

test.each(["ready", "failed"])("RuntimeHub drains %s status on close", async (phase) => {
  const entered = Promise.withResolvers<void>();
  const status = Promise.withResolvers<void>();
  const hub = new RuntimeHub(async () => {
    entered.resolve();
    await status.promise;
  });
  let requests = 0;
  const actor = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => {
      requests++;
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(
                `data: {"type":"hello"}\n\ndata: {"type":"status","phase":"${phase}"}\n\n`,
              ),
            );
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  try {
    hub.allow("workspace", "hash", "actor", {
      token: "token",
      listenURL: `http://127.0.0.1:${actor.port}`,
    });
    hub.connect("workspace");
    await entered.promise;
    let settled = false;
    const close = hub.closeAll();
    expect(hub.closeAll()).toBe(close);
    void close.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    status.resolve();
    await close;
    hub.allow("workspace", "hash", "actor", {
      token: "token",
      listenURL: `http://127.0.0.1:${actor.port}`,
    });
    hub.connect("workspace");
    expect(hub.connected("workspace")).toBe(false);
    expect(
      hub.processEvents.subscribe("workspace", { userID: "user", projectID: "project" }).status,
    ).toBe(503);
    expect(requests).toBe(1);
  } finally {
    status.resolve();
    await hub.closeAll();
    await actor.stop(true);
  }
});

test.each(["suspend", "closeAll"] as const)(
  "RuntimeHub %s closes process streams even without a connected runtime",
  async (action) => {
    const hub = new RuntimeHub(async () => {});
    const response = hub.processEvents.subscribe("workspace", {
      userID: "user",
      projectID: "project",
    });
    if (!response.body) throw new Error("Process stream must have a body");
    const reader = response.body.getReader();
    await reader.read();
    if (action === "suspend") hub.suspend("workspace");
    else await hub.closeAll();
    try {
      expect(
        await Promise.race([
          reader.read().then((result) => result.done),
          Bun.sleep(100).then(() => false),
        ]),
      ).toBe(true);
    } finally {
      await reader.cancel();
    }
  },
);

test("RuntimeHub updates ad-hoc channels only on set changes via live SSE", async () => {
  const id = "01994a7d-0000-7000-8000-000000000001";
  const hub = new RuntimeHub(async () => {});
  const notifications: string[] = [];
  const unsubscribe = hub.onChannelsChange((workspaceID) => notifications.push(workspaceID));
  let send: ((channels: { name: string; kind: string; target?: string }[]) => void) | undefined;
  const actor = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () =>
      new Response(
        new ReadableStream({
          start(controller) {
            const emit = (message: unknown) =>
              controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(message)}\n\n`));
            send = (channels) => emit({ type: "channels", channels });
            emit({ type: "hello", channels: [{ name: "app", kind: "app" }] });
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      ),
  });
  try {
    hub.allow(id, hashConnectorToken("token"), id, {
      token: "token",
      listenURL: `http://127.0.0.1:${actor.port}`,
    });
    hub.connect(id);
    await hub.waitForUpdate(id, 2_000);
    const channels = [
      { name: "app", kind: "app" },
      { name: "app-port-5174", kind: "app" },
    ];
    send?.(channels);
    await hub.waitForUpdate(id, 2_000);
    expect(hub.adHocPorts(id)).toEqual([5174]);
    expect(hub.hasAppChannel(id, "app-port-5174")).toBe(true);
    expect(notifications).toEqual([id, id]);
    send?.([...channels].reverse());
    send?.([{ name: "agent", kind: "agent" }, ...channels]);
    send?.([{ name: "app", kind: "app" }]);
    await hub.waitForUpdate(id, 2_000);
    expect(notifications).toEqual([id, id, id]);
    expect(hub.adHocPorts(id)).toEqual([]);
    expect(hub.hasAppChannel(id, "app-port-5174")).toBe(false);
    send?.([{ name: "app-port-5174", kind: "app", target: "http://127.0.0.1:3000" }]);
    await hub.waitForUpdate(id, 2_000);
    expect(hub.hasAppChannel(id, "app-port-5174")).toBe(true);
    expect(hub.adHocPorts(id)).toEqual([]);
    send?.(channels);
    await hub.waitForUpdate(id, 2_000);
    hub.suspend(id);
    expect(hub.adHocPorts(id)).toEqual([]);
  } finally {
    unsubscribe();
    hub.stop(id);
    await actor.stop(true);
  }
});

test.each([
  { availableLanguages: undefined },
  { availableLanguages: [] },
  { availableLanguages: ["vue"] },
] as const)(
  "RuntimeHub preserves reported language availability %j",
  async ({ availableLanguages }) => {
    const id = "01994a7d-0000-7000-8000-000000000001";
    const hub = new RuntimeHub(async () => {});
    const actor = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(
                  `data: ${JSON.stringify({ type: "hello", availableLanguages })}\n\ndata: ${JSON.stringify({ type: "status", phase: "ready" })}\n\n`,
                ),
              );
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        ),
    });
    try {
      hub.allow(id, hashConnectorToken("token"), id, {
        token: "token",
        listenURL: `http://127.0.0.1:${actor.port}`,
      });
      hub.connect(id);
      await hub.waitForUpdate(id, 2_000);
      expect(hub.connected(id)).toBe(true);
      expect(hub.availableLanguages(id)).toEqual(
        availableLanguages ? [...availableLanguages] : undefined,
      );
    } finally {
      hub.stop(id);
      await actor.stop(true);
    }
  },
);

test("RuntimeHub streams actor SSE events, proxies direct HTTP/operations, and tracks idle state", async () => {
  const attemptID = "01994a7d-0000-7000-8000-000000000001";
  const token = "actor-token-123";
  const uid = "01994a7d-0000-7000-8000-000000000002";
  const phases: string[] = [];
  const hub = new RuntimeHub(async (_id, phase) => {
    phases.push(phase);
  });

  const actor = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      if (req.headers.get("authorization") !== `Bearer ${token}`)
        return new Response("unauthorized", { status: 401 });
      const u = new URL(req.url);
      if (u.pathname === "/events") {
        const enc = new TextEncoder();
        return new Response(
          new ReadableStream({
            start(c) {
              const send = (m: unknown) => c.enqueue(enc.encode(`data: ${JSON.stringify(m)}\n\n`));
              send({ type: "hello", channels: [{ name: "app", kind: "app" }] });
              send({ type: "status", phase: "ready" });
              send({ type: "process-state", process: "app", processState: "running" });
              send({
                type: "process-output",
                process: "app",
                data: Buffer.from("ready\n").toString("base64"),
              });
              send({ type: "terminal-state", terminalCount: 0 });
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      if (u.pathname === "/channel/app/items") {
        return new Response(`ok:${req.headers.get("x-kabiro-app-authorization") ?? "none"}`, {
          status: 200,
          headers: { "set-cookie": "sid=1; HttpOnly" },
        });
      }
      if (u.pathname === "/operation" && req.method === "POST") {
        const op = (await req.json()) as { operationId: string; action: string };
        return Response.json({
          type: "operation-response",
          operationId: op.operationId,
          action: op.action,
          commitSha: "a".repeat(40),
        });
      }
      return new Response("not found", { status: 404 });
    },
  });

  try {
    hub.allow(attemptID, hashConnectorToken(token), uid, {
      token,
      listenURL: `http://127.0.0.1:${actor.port}`,
    });
    hub.connect(attemptID);
    await hub.waitForUpdate(attemptID, 2_000);
    for (let i = 0; i < 20 && !hub.ready(attemptID); i++) await Bun.sleep(10);
    expect(hub.ready(attemptID)).toBe(true);
    expect(hub.appChannels(attemptID)).toEqual(["app"]);
    expect(hub.processes(attemptID)[0]).toMatchObject({
      name: "app",
      state: "running",
      output: "ready\n",
    });
    expect(phases).toContain("ready");

    const res = await hub.requestBrowserApp(
      attemptID,
      "app",
      new Request("https://app.test/items", { headers: { authorization: "Bearer user-jwt" } }),
      "/items",
    );
    expect(await res.text()).toBe("ok:Bearer user-jwt");

    const op = await hub.parentOperation(attemptID, { operationId: "op-1", action: "git-push" });
    expect(op.commitSHA).toBe("a".repeat(40));

    hub.stop(attemptID);
    expect(hub.connected(attemptID)).toBe(false);
  } finally {
    await actor.stop(true);
  }
});

test("appRuntimeHeaders & scopeAppCookies strip protected headers and partition cookies", () => {
  const aid = "01994a7d-0000-7000-8000-000000000001";
  const headers = appRuntimeHeaders(
    new Request(`https://kabiro.test/runtime/${aid}/app/hi`, {
      headers: {
        authorization: "Bearer kabiro-secret",
        "x-forwarded-host": "evil.test",
        cookie: "kabiro_session=s; app_pref=1",
        "x-app": "ok",
      },
    }),
    "/hi",
  );
  expect(headers["authorization"]).toBeUndefined();
  expect(headers["x-forwarded-host"]).toBe("kabiro.test");
  expect(headers["cookie"]).toBe("app_pref=1");
  expect(headers["x-app"]).toBe("ok");

  const onlyKabiroCookies = appRuntimeHeaders(
    new Request(`https://kabiro.test/runtime/${aid}/preview/app/hi`, {
      headers: {
        cookie: "__Secure-kabiro-abc123.session_token=secret; better-auth.state=s",
      },
    }),
    "/hi",
  );
  expect(onlyKabiroCookies["cookie"]).toBeUndefined();

  const scoped = scopeAppCookies(
    new Response(null, {
      headers: [
        ["set-cookie", "__Secure-kabiro-abc123=bad; Path=/"],
        ["set-cookie", "kabiro_session=bad; Path=/"],
        ["set-cookie", "session=good; HttpOnly"],
      ],
    }),
    `/runtime/${aid}/preview/app`,
  );
  expect(scoped.headers.getSetCookie()).toEqual([
    `session=good; HttpOnly; Path=/runtime/${aid}/preview/app; SameSite=None; Secure; Partitioned`,
  ]);
});
