import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chromium, expect as visible } from "@playwright/test";
import { emergencyAdministratorID } from "#auth/policy";
import { createDeveloperIDEController } from "../../apps/kabiro/src/coding/workspace/developer-ide-controller";
import {
  createDeveloperIDEEdge,
  type DeveloperEditorSocketData,
} from "../../apps/kabiro/src/coding/workspace/developer-ide-edge";
import { createDeveloperIDERuntime } from "../../apps/kabiro/src/coding/workspace/developer-ide-runtime";
import { createWorkspaceSourceController } from "../../apps/kabiro/src/coding/workspace/source-controller";
import {
  createAccessRevocation,
  createAccountRevocation,
  enqueueAccessRevocationIn,
} from "../../apps/kabiro/src/platform/access/revocation";
import {
  createRuntimeAccess,
  type RuntimeIdentityPolicy,
} from "../../apps/kabiro/src/platform/access/runtime";
import { CommandError } from "../../apps/kabiro/src/shared/command-error";
import { eventually } from "../fixtures/kabiro-process";
import { startSubstrateFixtureWorkspace, substrateFixture } from "../fixtures/substrate";

const ClientSocket = WebSocket as typeof WebSocket & {
  new (url: string, options: Bun.WebSocketOptions): WebSocket;
};

async function verifyEditorIngress(protocol: string) {
  const f = await substrateFixture();
  const { database, userID, projectID, hub } = f;
  const sql = database.client;
  const [otherUserID, sessionID] = [crypto.randomUUID(), crypto.randomUUID()];
  const upstreamHeaders: Headers[] = [];
  const backend = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, server) {
      upstreamHeaders.push(request.headers);
      if (request.headers.get("upgrade") === "websocket")
        return server.upgrade(request) ? undefined : new Response(null, { status: 400 });
      const { pathname } = new URL(request.url);
      if (pathname === "/redirect") return Response.redirect("https://untrusted.invalid/", 302);
      if (pathname === "/__browser") {
        return new Response('<main id="theia-app-shell">Authenticated editor</main>', {
          headers: { "content-type": "text/html" },
        });
      }
      return new Response("theia proof", {
        headers: {
          "set-cookie":
            pathname === "/other-cookie"
              ? "provider_session=must-not-forward"
              : "theia-connection-token=frontend-token; Path=/, provider_session=must-not-forward",
        },
      });
    },
    websocket: {
      message: (socket, message) => {
        socket.send(message);
      },
    },
  });
  const editors = createDeveloperIDEController(database, backend.url.origin);
  hub.sourceConnected = () => true;
  hub.request = async (_attempt, channel, request, path) => {
    expect(channel).toBe("source");
    if (path.split("/").at(-1) === "events") {
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('data: {"kind":"resync","path":""}\n\n'));
            request.signal.addEventListener("abort", () => controller.close(), { once: true });
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    }
    return Response.json({ content: "aHVtYW4=", version: "version" });
  };
  const sources = createWorkspaceSourceController(database, hub);
  let edge: ReturnType<typeof createDeveloperIDEEdge>;
  const frontend = Bun.serve<DeveloperEditorSocketData>({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request, server) {
      try {
        const { pathname } = new URL(request.url);
        if (pathname === "/__editor-access") {
          const issued = new URL(await edge.issue(userID, sessionID, true));
          issued.pathname += "__browser";
          return Response.redirect(issued.href, 302);
        }
        if (pathname === "/__embed") {
          return new Response('<iframe title="Editor" src="/__editor-access"></iframe>', {
            headers: { "content-type": "text/html" },
          });
        }
        if (request.headers.get("upgrade") === "websocket") {
          const data = await edge.socketData(request);
          if (data instanceof Response) return data;
          return server.upgrade(request, { data })
            ? undefined
            : new Response(null, { status: 400 });
        }
        return await edge.route(request);
      } catch (cause) {
        return Response.json(
          { error: cause instanceof Error ? cause.message : "failed" },
          { status: cause instanceof CommandError ? cause.status : 500 },
        );
      }
    },
    websocket: {
      open: (socket) => edge.open(socket),
      message: (socket, message) => edge.message(socket, message),
      close: (socket) => edge.close(socket),
    },
  });
  const noCompute = async (): Promise<never> => {
    throw new Error("Browsing must not start compute");
  };
  const publicKabiro = new URL(frontend.url);
  publicKabiro.protocol = protocol;
  edge = createDeveloperIDEEdge(
    database,
    editors,
    sources,
    publicKabiro.origin,
    createDeveloperIDERuntime(
      database,
      {
        start: noCompute,
        startPersisted: noCompute,
        pause: noCompute,
        get: noCompute,
        processOutput: noCompute,
        processAction: noCompute,
        closeTerminal: noCompute,
      },
      hub,
      createRuntimeAccess(database, (token) => hub.revokeAccess(token)),
    ),
  );
  let socket: WebSocket | undefined;
  try {
    const runtime = await startSubstrateFixtureWorkspace(f);
    const actorUID = (await runtime.get(f.attemptID))?.native?.actorUID;
    if (!actorUID) throw Error("Owned native Source Actor missing");
    await sql`UPDATE kabiro.runtime_attempt SET state='ready',ready_at=now() WHERE id=${f.attemptID}`;
    const originalAttempts =
      await sql`SELECT * FROM kabiro.runtime_attempt WHERE project_id=${projectID}`;
    await sql`INSERT INTO auth."user"(id,name,email) VALUES(${otherUserID},'Edge fixture',${`${otherUserID}@kabiro.invalid`})`;
    await sql`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by) VALUES(${projectID},${otherUserID},'developer',${userID})`;
    await sql`INSERT INTO auth.session(id,token,user_id,expires_at) VALUES(${sessionID},${crypto.randomUUID()},${userID},now()+interval '1 hour')`;
    await editors.ensure(projectID, userID);
    const source = await sources.ensurePersonal(projectID, userID);
    await eventually(
      () => editors.get(userID),
      (v) => v.state === "ready",
      "Editor did not prepare",
    );
    await eventually(
      () => sources.get(source.workspaceID, userID),
      (v) => v.state === "ready",
      "Source did not prepare",
    );
    if (protocol === "http:") {
      const browser = await chromium.launch({ headless: true });
      try {
        const page = await browser.newPage();
        await page.goto(new URL("/__embed", frontend.url).href);
        await visible(
          page.frameLocator('iframe[title="Editor"]').locator("#theia-app-shell"),
        ).toBeVisible({ timeout: 10_000 });
      } finally {
        await browser.close();
      }
    }
    const issued = new URL(await edge.issue(userID, sessionID, true, source.workspaceID));
    expect(issued.hostname).toBe(
      `${userID.replaceAll("-", "")}-1-${protocol === "https:" ? "s" : "h"}${frontend.url.port}-editor.runtime.localhost`,
    );
    const backendURL = new URL(issued);
    backendURL.protocol = "http:";
    const redeemed = await edge.route(new Request(backendURL));
    expect(redeemed.status).toBe(302);
    const setCookie = redeemed.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("HttpOnly; SameSite=None; Secure; Partitioned");
    const cookie = setCookie.split(";")[0] ?? "";
    const editorURL = new URL(redeemed.headers.get("location") ?? "");
    expect(editorURL.protocol).toBe(protocol);
    expect(editorURL.searchParams.has("kabiro-grant")).toBe(false);
    const topLevel = new URL(await edge.issue(userID, sessionID, false, source.workspaceID));
    topLevel.protocol = "http:";
    const topLevelAccess = await edge.route(new Request(topLevel));
    expect(topLevelAccess.status).toBe(302);
    expect(topLevelAccess.headers.get("set-cookie")).toContain("SameSite=Lax");
    expect(topLevelAccess.headers.get("set-cookie")?.includes("; Secure")).toBe(
      protocol === "https:",
    );
    expect((await edge.route(new Request(issued))).status).toBe(401);
    const uidHex = userID.replaceAll("-", "");
    for (const mutate of [
      (u: URL) => (u.hostname = "127.0.0.1"),
      (u: URL) => (u.hostname = `${uidHex}.1.editor.runtime.localhost`),
      (u: URL) => (u.hostname = `${uidHex}.1.h1.editor.runtime.localhost`),
      (u: URL) => (u.pathname = u.pathname.replace(userID, otherUserID)),
    ]) {
      const bad = new URL(editorURL);
      mutate(bad);
      expect((await edge.route(new Request(bad, { headers: { cookie } }))).status).toBe(401);
    }
    const response = await edge.route(
      new Request(editorURL, {
        headers: {
          cookie: `${cookie}; theia-connection-token=frontend-token; kabiro.session_token=do-not-forward`,
          authorization: "Bearer do-not-forward",
          "x-model-key": "must-not-forward",
        },
      }),
    );
    expect(await response.text()).toBe("theia proof");
    expect(response.headers.get("set-cookie")).toContain(`Path=${editorURL.pathname}`);
    expect(response.headers.get("set-cookie")).not.toContain("provider_session");
    expect(upstreamHeaders.at(-1)?.get("cookie")).toBe("theia-connection-token=frontend-token");
    expect(upstreamHeaders.at(-1)?.get("authorization")).toBeNull();
    expect(upstreamHeaders.at(-1)?.get("x-model-key")).toBeNull();
    const otherCookie = await edge.route(
      new Request(new URL("other-cookie", editorURL), { headers: { cookie } }),
    );
    expect(otherCookie.headers.get("set-cookie")).toBeNull();
    await otherCookie.text();
    await expect(
      edge.route(new Request(new URL("redirect", editorURL), { headers: { cookie } })),
    ).rejects.toThrow("external redirect");
    const sourceURL = new URL(`__kabiro/workspaces/${source.workspaceID}/source/read`, editorURL);
    const runtimeURL = new URL(`__kabiro/workspaces/${source.workspaceID}/runtime`, editorURL);
    expect(
      await (await edge.route(new Request(runtimeURL, { headers: { cookie } }))).json(),
    ).toEqual({
      workspaceID: source.workspaceID,
      kind: "personal",
      attemptID: f.attemptID,
      state: "reconnecting",
      failure: null,
    });
    for (const req of [
      new Request(`${runtimeURL}/ensure`, {
        method: "POST",
        headers: { cookie, origin: "https://untrusted.invalid" },
      }),
      new Request(sourceURL, {
        method: "POST",
        body: '{"path":"src/version.txt"}',
        headers: { cookie, origin: "https://untrusted.invalid" },
      }),
    ]) {
      expect((await edge.route(req)).status).toBe(403);
    }
    const sourceBackendURL = new URL(sourceURL);
    sourceBackendURL.protocol = "http:";
    const readSource = (url: URL) =>
      edge.route(
        new Request(url, {
          method: "POST",
          body: '{"path":"src/version.txt"}',
          headers: { cookie, origin: editorURL.origin },
        }),
      );
    expect(await (await readSource(sourceBackendURL)).json()).toEqual({
      content: "aHVtYW4=",
      version: "version",
    });
    const watcher = await edge.route(
      new Request(new URL(`__kabiro/workspaces/${source.workspaceID}/source/events`, editorURL), {
        headers: { cookie },
      }),
    );
    const reader = watcher.body?.getReader();
    expect(reader).toBeDefined();
    await reader?.read();
    const [closeResult, connected, echoed] = [
      Promise.withResolvers<void>(),
      Promise.withResolvers<void>(),
      Promise.withResolvers<string>(),
    ];
    socket = new ClientSocket(
      `${frontend.url.origin.replace("http:", "ws:")}${editorURL.pathname}socket.io/`,
      {
        headers: {
          host: editorURL.host,
          origin: editorURL.origin,
          cookie: `${cookie}; theia-connection-token=frontend-token; kabiro.session_token=do-not-forward`,
        },
      },
    );
    socket.addEventListener("open", () => {
      connected.resolve();
      socket?.send("queued immediately");
    });
    socket.addEventListener("message", (event) => echoed.resolve(String(event.data)));
    socket.addEventListener("close", () => closeResult.resolve());
    socket.addEventListener("error", () => connected.reject(new Error("Editor socket failed")));
    await connected.promise;
    expect(await echoed.promise).toBe("queued immediately");
    expect(upstreamHeaders.at(-1)?.get("cookie")).toBe("theia-connection-token=frontend-token");
    await database.client.begin((tx) => enqueueAccessRevocationIn(tx, [userID]));
    const revocations = createAccessRevocation(
      database,
      createAccountRevocation({
        database,
        sweepRuntime: async () => {},
        reconcileEditor: (id) => edge.sweep(id),
        reconcileSources: (id) => sources.reconcileUserAccess(id),
        stopRuntime: noCompute,
        stopAgent: noCompute,
        reconcileForge: async () => {
          throw new Error("Owned unavailable Forge rights reconciliation");
        },
      }),
    );
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        await expect(revocations.drain()).rejects.toThrow(
          "Owned unavailable Forge rights reconciliation",
        );
        expect((await edge.route(new Request(editorURL, { headers: { cookie } }))).status).toBe(
          200,
        );
        expect(await (await readSource(sourceURL)).json()).toEqual({
          content: "aHVtYW4=",
          version: "version",
        });
        expect(socket.readyState).toBe(WebSocket.OPEN);
      }
    } finally {
      await revocations.close();
    }
    await sql`DELETE FROM auth.session WHERE id=${sessionID}`;
    await edge.sweep();
    await closeResult.promise;
    expect((await reader?.read())?.done).toBe(true);
    expect((await edge.route(new Request(editorURL, { headers: { cookie } }))).status).toBe(401);
    expect(await sql`SELECT * FROM kabiro.runtime_attempt WHERE project_id=${projectID}`).toEqual(
      originalAttempts,
    );
  } finally {
    socket?.close();
    void frontend.stop(true);
    await backend.stop(true);
    await sources.close();
    try {
      await expect(fetch(frontend.url, { signal: AbortSignal.timeout(1_000) })).rejects.toThrow();
    } finally {
      await f.dispose();
    }
  }
}

test.each(["http:", "https:"])(
  "%s independent editor edge fences origin/user/session/epoch behind its HTTP ingress, strips credentials and revokes HTTP/WS/source streams",
  verifyEditorIngress,
  30_000,
);

describe("developer IDE edge identity policy enforcement", () => {
  type SessionKind = "password" | "sso-fresh" | "sso-stale";
  let f: Awaited<ReturnType<typeof substrateFixture>>;
  let backend: ReturnType<typeof Bun.serve>;
  let editors: ReturnType<typeof createDeveloperIDEController>;
  let sources: ReturnType<typeof createWorkspaceSourceController>;

  beforeAll(async () => {
    f = await substrateFixture();
    const sql = f.database.client;
    await sql`INSERT INTO auth."user"(id, name, email, email_verified)
      VALUES (${emergencyAdministratorID}, 'Emergency Admin', 'emergency-ide@kabiro.local', true)
      ON CONFLICT (id) DO NOTHING`;
    await sql`UPDATE kabiro.account_access SET administrator_since=COALESCE(administrator_since,now())
      WHERE user_id=${emergencyAdministratorID}`;
    await sql`INSERT INTO kabiro.project_membership(project_id, user_id, role, updated_by)
      VALUES (${f.projectID}, ${emergencyAdministratorID}, 'developer', ${f.userID})
      ON CONFLICT (project_id, user_id) DO NOTHING`;
    backend = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response("editor ok"),
    });
    editors = createDeveloperIDEController(f.database, backend.url.origin);
    sources = createWorkspaceSourceController(f.database, f.hub);
    await editors.ensure(f.projectID, f.userID);
    await editors.ensure(f.projectID, emergencyAdministratorID);
  }, 30_000);

  afterAll(async () => {
    await sources?.close();
    await backend?.stop(true);
    await f?.dispose();
  });

  test.each<{
    label: string;
    actor: "regular" | "emergency";
    session: SessionKind;
    policy: RuntimeIdentityPolicy;
    allowed: boolean;
  }>([
    {
      label: "regular password allowed when companySignIn is off",
      actor: "regular",
      session: "password",
      policy: { companySignIn: false, emergencyOnly: false },
      allowed: true,
    },
    {
      label: "regular password rejected when companySignIn is on",
      actor: "regular",
      session: "password",
      policy: { companySignIn: true, emergencyOnly: false },
      allowed: false,
    },
    {
      label: "regular fresh SSO allowed when companySignIn is on",
      actor: "regular",
      session: "sso-fresh",
      policy: { companySignIn: true, emergencyOnly: false },
      allowed: true,
    },
    {
      label: "regular stale SSO (>24h) rejected when companySignIn is on",
      actor: "regular",
      session: "sso-stale",
      policy: { companySignIn: true, emergencyOnly: false },
      allowed: false,
    },
    {
      label: "emergency administrator password allowed when companySignIn is on",
      actor: "emergency",
      session: "password",
      policy: { companySignIn: true, emergencyOnly: false },
      allowed: true,
    },
    {
      label: "regular fresh SSO rejected when emergencyOnly is on",
      actor: "regular",
      session: "sso-fresh",
      policy: { companySignIn: true, emergencyOnly: true },
      allowed: false,
    },
    {
      label: "regular password rejected when emergencyOnly is on",
      actor: "regular",
      session: "password",
      policy: { companySignIn: false, emergencyOnly: true },
      allowed: false,
    },
    {
      label: "emergency administrator password allowed when emergencyOnly is on",
      actor: "emergency",
      session: "password",
      policy: { companySignIn: true, emergencyOnly: true },
      allowed: true,
    },
  ])("$label", async ({ actor, session, policy, allowed }) => {
    const userID = actor === "emergency" ? emergencyAdministratorID : f.userID;
    const sessionID = crypto.randomUUID();
    const sql = f.database.client;
    await sql`DELETE FROM auth.session WHERE user_id=${userID}`;
    if (session === "password") {
      await sql`INSERT INTO auth.session(id, token, user_id, login_method, authenticated_at, expires_at)
        VALUES (${sessionID}, ${crypto.randomUUID()}, ${userID}, 'password', now(), now() + interval '1 hour')`;
    } else if (session === "sso-fresh") {
      await sql`INSERT INTO auth.session(id, token, user_id, login_method, authenticated_at, expires_at)
        VALUES (${sessionID}, ${crypto.randomUUID()}, ${userID}, 'sso', now() - interval '1 hour', now() + interval '1 hour')`;
    } else {
      await sql`INSERT INTO auth.session(id, token, user_id, login_method, authenticated_at, expires_at)
        VALUES (${sessionID}, ${crypto.randomUUID()}, ${userID}, 'sso', now() - interval '25 hours', now() + interval '1 hour')`;
    }

    let currentPolicy: RuntimeIdentityPolicy = policy;
    const noCompute = async (): Promise<never> => {
      throw new Error("Unexpected compute");
    };
    const edge = createDeveloperIDEEdge(
      f.database,
      editors,
      sources,
      "http://127.0.0.1:4173",
      createDeveloperIDERuntime(
        f.database,
        {
          start: noCompute,
          startPersisted: noCompute,
          pause: noCompute,
          get: noCompute,
          processOutput: noCompute,
          processAction: noCompute,
          closeTerminal: noCompute,
        },
        f.hub,
        createRuntimeAccess(f.database, () => {}, { policy: () => currentPolicy }),
      ),
      { policy: () => currentPolicy },
    );

    if (!allowed) {
      await expect(edge.issue(userID, sessionID, false)).rejects.toMatchObject({
        code: "forbidden",
      });
      return;
    }

    const issued = new URL(await edge.issue(userID, sessionID, false));
    const redeemed = await edge.route(new Request(issued));
    expect(redeemed.status).toBe(302);
    const cookie = (redeemed.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const editorURL = new URL(redeemed.headers.get("location") ?? "");
    const ok = await edge.route(new Request(editorURL, { headers: { cookie } }));
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe("editor ok");

    if (actor === "regular") {
      // Flipping to emergencyOnly revokes the already-issued editor grant on sweep & route.
      currentPolicy = { companySignIn: true, emergencyOnly: true };
      await edge.sweep(userID);
      const blocked = await edge.route(new Request(editorURL, { headers: { cookie } }));
      expect(blocked.status).toBe(401);
    }
  });

  test.each([
    ["http://developer-ide.internal:3000", "ws://developer-ide.internal:3000/socket.io/"],
    ["https://developer-ide.internal:3443", "wss://developer-ide.internal:3443/socket.io/"],
  ])("socketData maps %s upstream origin to %s", async (upstreamOrigin, expectedWS) => {
    const sessionID = crypto.randomUUID();
    const sql = f.database.client;
    await sql`DELETE FROM auth.session WHERE user_id=${f.userID}`;
    await sql`INSERT INTO auth.session(id, token, user_id, login_method, authenticated_at, expires_at)
      VALUES (${sessionID}, ${crypto.randomUUID()}, ${f.userID}, 'password', now(), now() + interval '1 hour')`;
    const noCompute = async (): Promise<never> => {
      throw new Error("Unexpected compute");
    };
    const tlsEdge = createDeveloperIDEEdge(
      f.database,
      createDeveloperIDEController(f.database, upstreamOrigin),
      sources,
      "http://127.0.0.1:4173",
      createDeveloperIDERuntime(
        f.database,
        {
          start: noCompute,
          startPersisted: noCompute,
          pause: noCompute,
          get: noCompute,
          processOutput: noCompute,
          processAction: noCompute,
          closeTerminal: noCompute,
        },
        f.hub,
        createRuntimeAccess(f.database, () => {}),
      ),
    );
    const issued = new URL(await tlsEdge.issue(f.userID, sessionID, false));
    const redeemed = await tlsEdge.route(new Request(issued));
    const cookie = (redeemed.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const editorURL = new URL(redeemed.headers.get("location") ?? "");
    const socketData = await tlsEdge.socketData(
      new Request(new URL("socket.io/", editorURL), {
        headers: { origin: editorURL.origin, cookie },
      }),
    );
    expect(socketData).not.toBeInstanceOf(Response);
    expect((socketData as DeveloperEditorSocketData).backendURL).toBe(expectedWS);
  });
});
