import { expect, test } from "bun:test";
import { hashConnectorToken } from "#domain/runtime";
import { appRuntimeHeaders, RuntimeHub, scopeAppCookies } from "./hub";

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
              send({ type: "terminal-state", terminalCount: 0, terminalBusy: 0 });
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
    hub.allow(attemptID, hashConnectorToken(token), uid);
    expect(
      await hub.registerReady({ attemptID, token: "wrong", actorUID: uid }, hashConnectorToken),
    ).toBe(false);
    expect(
      await hub.registerReady(
        { attemptID, token, actorUID: uid, listenURL: `http://127.0.0.1:${actor.port}` },
        hashConnectorToken,
      ),
    ).toBe(true);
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
