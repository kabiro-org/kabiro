import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chromium, expect as visible } from "@playwright/test";
import { emergencyAdministratorID } from "#auth/policy";
import { personalWorkspaceIdentity } from "#domain/digests";
import { hashConnectorToken, runtimeProjectEntryTokenV2 } from "#domain/runtime";
import { workspaceSSHUsername } from "#domain/workspace";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/agent/turn-store";
import { createEnvironmentController } from "../../apps/kabiro/src/coding/environments/controller";
import type { StoredEnvironment } from "../../apps/kabiro/src/coding/environments/openbao";
import { createRuntimeEnvironmentByActorEndpoint } from "../../apps/kabiro/src/coding/environments/runtime";
import { createDeveloperIDEController } from "../../apps/kabiro/src/coding/workspace/developer-ide-controller";
import {
  createDeveloperIDEEdge,
  type DeveloperEditorSocketData,
} from "../../apps/kabiro/src/coding/workspace/developer-ide-edge";
import { createDeveloperIDERuntime } from "../../apps/kabiro/src/coding/workspace/developer-ide-runtime";
import { createWorkspaceSourceController } from "../../apps/kabiro/src/coding/workspace/source-controller";
import { createWorkspaceSSHGateway } from "../../apps/kabiro/src/coding/workspace/ssh-gateway";
import {
  createAccessRevocation,
  createAccountRevocation,
  enqueueAccessRevocationIn,
} from "../../apps/kabiro/src/platform/access/revocation";
import {
  createProjectAppPreviews,
  createRuntimeAccess,
  type RuntimeIdentityPolicy,
} from "../../apps/kabiro/src/platform/access/runtime";
import { createUserSSHKeys } from "../../apps/kabiro/src/platform/access/ssh-keys";
import { CommandError } from "../../apps/kabiro/src/shared/command-error";
import { appRuntimeOrigin } from "../../apps/kabiro/src/shared/runtime-origins";
import { fixture } from "../fixtures/change-agent-turns";
import {
  type SqlExecutor,
  seedMember,
  seedProjectGraph,
  seedUser,
  withEnv,
  withOwnedResource,
} from "../fixtures/integration-helpers";
import { eventually, kabiroProcess } from "../fixtures/kabiro-process";
import { nativeJobsFixture } from "../fixtures/native-jobs";
import { nativeProcessProtocol } from "../fixtures/native-process-protocol";
import { nativeProjectTemplate } from "../fixtures/native-project";
import {
  recordRuntimeEnvironmentIntent,
  recordUncreatedWorkspaceAttempt,
  startSubstrateFixtureWorkspace,
  substrateFixture,
} from "../fixtures/substrate";
import { fixtureValue } from "../fixtures/value";

type SessionKind = "none" | "password" | "sso-fresh" | "sso-stale" | "sso-expired";
type NonEmptySessionKind = Exclude<SessionKind, "none">;

const variable = (name: string, verification: boolean) => ({
  name,
  value: `owned-${name}`,
  runtime: true,
  verification,
});

const ClientSocket = WebSocket as typeof WebSocket & {
  new (url: string, options: Bun.WebSocketOptions): WebSocket;
};

function makeNoComputeRuntime(message: string) {
  const noCompute = async (): Promise<never> => {
    throw new Error(message);
  };
  return {
    noCompute,
    controller: {
      start: noCompute,
      startPersisted: noCompute,
      pause: noCompute,
      get: noCompute,
      processOutput: noCompute,
      processAction: noCompute,
      closeTerminal: noCompute,
    },
  };
}

async function seedEmergencyAdmin(
  sql: SqlExecutor,
  projectID: string,
  updatedBy: string,
  email: string,
) {
  await seedUser(sql, {
    id: emergencyAdministratorID,
    name: "Emergency Admin",
    email,
    admin: true,
  });
  await seedMember(sql, projectID, emergencyAdministratorID, { updatedBy });
}

async function seedAuthSession(
  sql: SqlExecutor,
  userID: string,
  kind: SessionKind,
): Promise<string | undefined> {
  await sql`DELETE FROM auth.session WHERE user_id=${userID}`;
  if (kind === "none") return undefined;
  const sessionID = crypto.randomUUID();
  const [method, authOffsetSecs, expiresOffsetSecs] =
    kind === "password"
      ? ["password", 0, 3600]
      : kind === "sso-fresh"
        ? ["sso", -3600, 3600]
        : kind === "sso-stale"
          ? ["sso", -25 * 3600, 3600]
          : ["sso", -3600, -1];
  await sql`INSERT INTO auth.session(id, token, user_id, login_method, authenticated_at, expires_at)
    VALUES (${sessionID}, ${crypto.randomUUID()}, ${userID}, ${method}, now() + make_interval(secs => ${authOffsetSecs}), now() + make_interval(secs => ${expiresOffsetSecs}))`;
  return sessionID;
}

const SESSION_POLICY_CASES: Array<{
  label: string;
  actor: "regular" | "emergency";
  session: Exclude<NonEmptySessionKind, "sso-expired">;
  policy: RuntimeIdentityPolicy;
  allowed: boolean;
}> = (
  [
    [
      "regular password allowed when companySignIn is off",
      "regular",
      "password",
      false,
      false,
      true,
    ],
    [
      "regular password rejected when companySignIn is on",
      "regular",
      "password",
      true,
      false,
      false,
    ],
    [
      "regular fresh SSO allowed when companySignIn is on",
      "regular",
      "sso-fresh",
      true,
      false,
      true,
    ],
    [
      "regular stale SSO (>24h) rejected when companySignIn is on",
      "regular",
      "sso-stale",
      true,
      false,
      false,
    ],
    [
      "emergency administrator password allowed when companySignIn is on",
      "emergency",
      "password",
      true,
      false,
      true,
    ],
    [
      "regular fresh SSO rejected when emergencyOnly is on",
      "regular",
      "sso-fresh",
      true,
      true,
      false,
    ],
    [
      "regular password rejected when emergencyOnly is on",
      "regular",
      "password",
      false,
      true,
      false,
    ],
    [
      "emergency administrator password allowed when emergencyOnly is on",
      "emergency",
      "password",
      true,
      true,
      true,
    ],
  ] as const
).map(([label, actor, session, companySignIn, emergencyOnly, allowed]) => ({
  label,
  actor,
  session,
  policy: { companySignIn, emergencyOnly },
  allowed,
}));

const SSH_POLICY_CASES = (
  [
    [
      "regular SSH without session rejected under companySignIn",
      "regular",
      "none",
      true,
      false,
      401,
      false,
    ],
    [
      "regular SSH with password session rejected under companySignIn",
      "regular",
      "password",
      true,
      false,
      401,
      false,
    ],
    [
      "regular SSH with expired SSO session rejected under companySignIn",
      "regular",
      "sso-expired",
      true,
      false,
      401,
      false,
    ],
    [
      "regular SSH with >24h SSO session rejected under companySignIn",
      "regular",
      "sso-stale",
      true,
      false,
      401,
      false,
    ],
    [
      "regular SSH with <=24h SSO session allowed under companySignIn",
      "regular",
      "sso-fresh",
      true,
      false,
      200,
      true,
    ],
    [
      "emergency administrator SSH allowed without session under companySignIn",
      "emergency",
      "none",
      true,
      false,
      200,
      true,
    ],
    [
      "regular SSH with fresh SSO rejected under emergencyOnly",
      "regular",
      "sso-fresh",
      true,
      true,
      403,
      false,
    ],
    [
      "regular SSH without session rejected under emergencyOnly",
      "regular",
      "none",
      false,
      true,
      403,
      false,
    ],
    [
      "emergency administrator SSH allowed under emergencyOnly",
      "emergency",
      "none",
      true,
      true,
      200,
      true,
    ],
  ] as const
).map(([label, actor, session, companySignIn, emergencyOnly, gatewayStatus, grantAllowed]) => ({
  label,
  actor,
  session,
  policy: { companySignIn, emergencyOnly } satisfies RuntimeIdentityPolicy,
  gatewayStatus,
  grantAllowed,
}));

const workProvisionIntent = JSON.stringify({
  configuration: { connectorURL: "wss://owned-build.kabiro.invalid/internal/runtime-connect" },
  projectTemplate: nativeProjectTemplate,
});

function makeActorEnvFetcher(
  endpoint: ReturnType<typeof createRuntimeEnvironmentByActorEndpoint>,
  projectID: string,
  defaultToken: string,
) {
  return (actorUID: string, authorization = defaultToken, container = "work") =>
    endpoint(
      new Request("https://kabiro.test/internal/runtime-environment/by-actor", {
        headers: {
          authorization: `Bearer ${authorization}`,
          "X-Kabiro-Project-ID": projectID,
          "X-Kabiro-Runtime-Actor-UID": actorUID,
          "X-Kabiro-Runtime-Container": container,
        },
      }),
    );
}

async function withProcess(
  fn: (ctx: {
    database: ReturnType<Awaited<ReturnType<typeof kabiroProcess>>["connect"]>;
    owned: Awaited<ReturnType<typeof fixture>>;
  }) => Promise<void>,
  token?: string,
) {
  return withOwnedResource(kabiroProcess, async (proc) => {
    const database = proc.connect();
    let owned: Awaited<ReturnType<typeof fixture>> | undefined;
    try {
      owned = await fixture(undefined, undefined, database, token);
      await fn({ database, owned });
    } finally {
      try {
        await database.client.end({ timeout: 2 });
      } finally {
        owned?.restoreEnvironment();
      }
    }
  });
}

describe("Developer IDE runtime", () => {
  test(
    "independent editor execution is exact-Workspace/Attempt-bound, explicitly prepared and role/session revocable",
    () =>
      withProcess(async ({ database, owned }) => {
        const sql = database.client;
        const sessionID = crypto.randomUUID();
        let starts = 0;
        const closed: Array<[string, string]> = [];
        const actions: Array<[string, string, string]> = [];
        const access = createRuntimeAccess(database, (token) => owned.hub.revokeAccess(token));
        const runtime = createDeveloperIDERuntime(
          database,
          {
            start: async () => {
              starts++;
              return null;
            },
            startPersisted: async (changeID, userID) => {
              expect([changeID, userID]).toEqual([owned.changeID, owned.userID]);
              starts++;
              return null;
            },
            pause: async () => {
              throw new Error("Unexpected compute Pause");
            },
            get: async () => null,
            processOutput: async (attemptID) => ({
              processes: [{ name: "app", state: "running" as const, output: attemptID }],
            }),
            processAction: async (attemptID, name, action) => {
              actions.push([attemptID, name, action]);
              return { processes: [] };
            },
            closeTerminal: async (attemptID, terminalID) => {
              closed.push([attemptID, terminalID]);
              return { closed: true };
            },
          },
          owned.hub,
          access,
        );
        const [source] = await sql<{ id: string }[]>`
          SELECT id FROM kabiro.development_workspace WHERE change_id=${owned.changeID}`;
        if (!source) throw new Error("Missing owned Workspace");
        await sql`INSERT INTO auth.session(id,token,user_id,expires_at) VALUES(${sessionID},${crypto.randomUUID()},${owned.userID},now()+interval '1 hour')`;
        const auth = {
          token: "owned-editor-token",
          grant: {
            userID: owned.userID,
            sessionID,
            expires: Date.now() + 60_000,
            embedded: true,
          },
        };
        const prefix = `/__kabiro/workspaces/${source.id}/runtime`;
        const writerPath = `/__kabiro/workspaces/${source.id}/writer`;
        const call = (path: string, method = "GET") =>
          runtime.route(path, new Request("http://editor.invalid/", { method }), auth);
        expect(await (await call(prefix))?.json()).toEqual({
          workspaceID: source.id,
          kind: "ticket",
          attemptID: owned.attemptID,
          state: "ready",
          failure: null,
        });
        expect(await (await call(writerPath))?.json()).toEqual({
          state: "human",
          canWrite: true,
        });
        expect((await call(writerPath, "POST"))?.status).toBe(405);
        expect(await call(`${writerPath}/activity`, "POST")).toBeUndefined();
        expect(await call(`${writerPath}/release`, "POST")).toBeUndefined();
        expect(await call(`${writerPath}/idle-takeover`, "POST")).toBeUndefined();
        expect(starts).toBe(0);
        const terminal = `${prefix}/${owned.attemptID}/terminal/terminal-a`;
        const language = `${prefix}/${owned.attemptID}/language/typescript`;
        const activeTurnID = crypto.randomUUID();
        await sql`INSERT INTO kabiro.agent_turn(id,command_id,project_id,ticket_id,change_id,state,input,authority,created_by)
          VALUES(${activeTurnID},${crypto.randomUUID()},${owned.projectID},${owned.ticketID},${owned.changeID},'pending','{"kind":"change-prompt"}'::jsonb,'{"mode":"build"}'::jsonb,${owned.userID})`;
        expect(await (await call(writerPath))?.json()).toEqual({
          state: "agent",
          canWrite: false,
        });
        await expect(runtime.socketData(language, auth)).rejects.toThrow("Coding agent is working");
        await expect(runtime.socketData(terminal, auth)).rejects.toThrow("Coding agent is working");
        await expect(
          call(`${prefix}/${owned.attemptID}/processes/app/restart`, "POST"),
        ).rejects.toThrow("Coding agent is working");
        await expect(call(`${prefix}/activity`, "POST")).rejects.toThrow("Coding agent is working");
        expect(actions).toHaveLength(0);
        await sql`DELETE FROM kabiro.agent_turn WHERE id=${activeTurnID}`;
        expect((await call(`${prefix}/activity`, "POST"))?.status).toBe(204);
        expect(await call(`${prefix}/start-fresh`, "POST")).toBeUndefined();
        expect(await call(`${prefix}/start-fresh`, "GET")).toBeUndefined();
        expect(starts).toBe(0);
        const data = await runtime.socketData(terminal, auth);
        expect(data?.kind).toBe("browser");
        if (data?.kind !== "browser" || !data.accessToken)
          throw new Error("Expected bounded runtime grant");
        expect(data).toMatchObject({ attemptID: owned.attemptID, path: "/terminal-a" });
        expect(access.has(data.accessToken)).toBe(true);
        expect(await runtime.socketData(terminal, auth)).toEqual(data);
        expect(await runtime.socketData(language, auth)).toEqual({
          ...data,
          channel: "language",
          path: `/typescript/${source.id}`,
        });
        expect(
          await runtime.socketData(`${prefix}/${owned.attemptID}/language/shell`, auth),
        ).toBeUndefined();
        await expect(
          runtime.socketData(language.replace(owned.attemptID, crypto.randomUUID()), auth),
        ).rejects.toThrow("not connected");
        expect(starts).toBe(0);
        const reader = (
          await call(`${prefix}/${owned.attemptID}/processes/events`)
        )?.body?.getReader();
        expect(reader).toBeDefined();
        await reader?.read();
        await call(`${prefix}/${owned.attemptID}/processes/app/restart`, "POST");
        await call(`${prefix}/${owned.attemptID}/terminals/terminal-a`, "DELETE");
        expect(actions).toEqual([[owned.attemptID, "app", "restart"]]);
        expect(closed).toEqual([[owned.attemptID, "terminal-a"]]);
        await expect(
          runtime.socketData(`${prefix}/${crypto.randomUUID()}/terminal/terminal-a`, auth),
        ).rejects.toThrow("not connected");
        await expect(
          runtime.socketData(terminal.replace(source.id, crypto.randomUUID()), auth),
        ).rejects.toThrow("Workspace not found");
        expect(
          await call(`${prefix}/${owned.attemptID}/processes/opencode/stop`, "POST"),
        ).toBeUndefined();
        expect(
          await sql`SELECT id FROM kabiro.agent_turn WHERE project_id=${owned.projectID}`,
        ).toHaveLength(0);
        runtime.revokeEditor(auth.token);
        expect(access.has(data.accessToken)).toBe(false);
        expect((await reader?.read())?.done).toBe(true);
        await call(`${prefix}/ensure`, "POST");
        expect(starts).toBe(1);
        await sql`UPDATE kabiro.runtime_attempt SET state='stopped' WHERE id=${owned.attemptID}`;
        await expect(call(`${prefix}/activity`, "POST")).rejects.toThrow("not running");
        await expect(runtime.socketData(terminal, auth)).rejects.toThrow("not connected");
        await expect(runtime.socketData(language, auth)).rejects.toThrow("not connected");
        await expect(
          call(`${prefix}/${owned.attemptID}/terminals/terminal-a`, "DELETE"),
        ).rejects.toThrow("not connected");
        expect(closed).toHaveLength(1);
        const replacement = crypto.randomUUID();
        await sql.begin(async (tx) => {
          await tx`INSERT INTO kabiro.runtime_attempt(id,project_id,change_id,workspace_id,generation,revision,state,
            created_by,atespace,meta)
            VALUES(${replacement},${owned.projectID},${owned.changeID},${source.id},2,${"a".repeat(40)},
              'create-intended',${owned.userID},${`fa-${replacement.replaceAll("-", "")}`},
              jsonb_build_object('parentConnectorTokenHash',${"d".repeat(64)}::text,'createIntendedAt',now()::text,'actorName',${`runtime-${replacement.replaceAll("-", "")}`}::text,'bindingIntent','{}'::jsonb))`;
          await tx`UPDATE kabiro.runtime_attempt SET state='ready' WHERE id=${replacement}`;
        });
        expect(await (await call(prefix))?.json()).toMatchObject({
          attemptID: owned.attemptID,
          state: "stopped",
        });
        await expect(
          runtime.socketData(terminal.replace(owned.attemptID, replacement), auth),
        ).rejects.toThrow("not connected");
        expect(starts).toBe(1);
        await sql`UPDATE kabiro.change SET state='cancelled',cancelled_at=now() WHERE id=${owned.changeID}`;
        expect(await (await call(writerPath))?.json()).toEqual({
          state: "unavailable",
          canWrite: false,
        });
        await sql`UPDATE kabiro.change SET state='active',cancelled_at=NULL WHERE id=${owned.changeID}`;
        await sql`UPDATE kabiro.project_membership SET role='product-contributor' WHERE project_id=${owned.projectID} AND user_id=${owned.userID}`;
        await expect(call(prefix)).rejects.toThrow("Developer access required");
        await expect(call(`${prefix}/ensure`, "POST")).rejects.toThrow("Developer access required");
        expect(starts).toBe(1);
      }),
    15_000,
  );

  test(
    "paused App projections retain declared channels without waking execution or reading a live Connector",
    () =>
      withProcess(async ({ database, owned }) => {
        const sql = database.client;
        await sql`UPDATE kabiro.runtime_attempt SET declared_apps=${JSON.stringify(["app", "app-worker"])}::text::jsonb,state='paused' WHERE id=${owned.attemptID}`;
        const previews = createProjectAppPreviews(database, () => {
          throw new Error("Retained App routes must not depend on live processes");
        });
        expect((await previews(owned.projectID, owned.userID)).map((a) => a.channel)).toEqual([
          "app",
          "app-worker",
        ]);
        const { turn } = await createAgentTurnStore(database).admit(
          {
            kind: "change-start",
            commandId: crypto.randomUUID(),
            projectId: owned.projectID,
            ticketId: owned.ticketID,
            changeId: owned.changeID,
            conversationId: null,
            createdBy: owned.userID,
          },
          { mode: "build", modelId: "owned-no-inference", requirementRevisionId: owned.revisionID },
        );
        const stoppedRuntime: string[] = [];
        const stoppedAgent: string[] = [];
        let loseForgeReply = false;
        const revoke = createAccountRevocation({
          database,
          sweepRuntime: async () => {},
          reconcileEditor: async () => {},
          reconcileSources: async () => {},
          stopRuntime: async (id) => void stoppedRuntime.push(id),
          stopAgent: async (id) => void stoppedAgent.push(id),
          reconcileForge: async () => {
            if (loseForgeReply) throw new Error("Owned lost Forge reconciliation reply");
          },
        });
        await revoke(owned.userID, false);
        expect([stoppedRuntime, stoppedAgent]).toEqual([[], []]);
        await sql`UPDATE kabiro.project_membership SET role='product-contributor' WHERE project_id=${owned.projectID} AND user_id=${owned.userID}`;
        expect(await previews(owned.projectID, owned.userID)).toHaveLength(2);
        await revoke(owned.userID, false);
        expect([stoppedRuntime, stoppedAgent]).toEqual([[owned.attemptID], []]);
        expect(
          await sql`SELECT id FROM kabiro.agent_turn WHERE project_id=${owned.projectID}`,
        ).toHaveLength(1);
        expect(
          (
            await sql<
              { state: string }[]
            >`SELECT state FROM kabiro.runtime_attempt WHERE id=${owned.attemptID}`
          )[0]?.state,
        ).toBe("paused");
        await sql`UPDATE kabiro.account_access SET disabled_at=now() WHERE user_id=${owned.userID}`;
        loseForgeReply = true;
        await expect(revoke(owned.userID, true)).rejects.toThrow("lost Forge reconciliation");
        expect([stoppedRuntime, stoppedAgent]).toEqual([
          [owned.attemptID, owned.attemptID],
          [owned.changeID],
        ]);
        expect(
          (await sql`SELECT state FROM kabiro.agent_turn WHERE id=${turn.id}`)[0]?.["state"],
        ).toBe("pending");
      }),
    15_000,
  );

  test("shared stateless developer IDE controller returns instant ready view, enforces authority, and writes zero K8s pod state", () =>
    withOwnedResource(kabiroProcess, async (owned) => {
      const database = owned.connect(4);
      const sql = database.client;
      try {
        const { userId: developerID, projectId: projectID } = await seedProjectGraph(sql, {
          userName: "Editor fixture",
          projectName: "Editor fixture",
          membership: { role: "developer", manageProject: false },
        });
        const contributorID = await seedUser(sql, { name: "Editor fixture" });
        const adminID = await seedUser(sql, { name: "Editor fixture", admin: true });
        await seedMember(sql, projectID, contributorID, {
          role: "product-contributor",
          updatedBy: developerID,
        });

        const endpoint = "http://kabiro-developer-ide.kabiro.svc:3000";
        const controller = createDeveloperIDEController(database, `${endpoint}/ignored-path`);
        const ensured = await controller.ensure(projectID, developerID);
        expect(ensured).toEqual({
          serviceID: "shared-developer-ide",
          state: "ready",
          endpoint,
          failure: null,
        });
        expect(await controller.get(developerID)).toEqual(ensured);
        expect(await controller.get(adminID)).toEqual(ensured);
        expect(await controller.connection(developerID)).toBe(endpoint);

        for (const op of [
          () => controller.ensure(projectID, contributorID),
          () => controller.get(contributorID),
          () => controller.connection(contributorID),
        ])
          await expect(op()).rejects.toMatchObject({ code: "forbidden" });

        await sql`UPDATE kabiro.account_access SET disabled_at=now() WHERE user_id=${developerID}`;
        await expect(controller.get(developerID)).rejects.toMatchObject({ code: "forbidden" });
        await expect(controller.connection(developerID)).rejects.toMatchObject({
          code: "forbidden",
        });

        await withEnv({ KABIRO_DEVELOPER_IDE_URL: undefined }, async () => {
          await expect(createDeveloperIDEController(database).get(adminID)).rejects.toMatchObject({
            code: "unavailable",
          });
          await expect(
            createDeveloperIDEController(database, "ftp://developer-ide.svc:3000").get(adminID),
          ).rejects.toMatchObject({ code: "unavailable" });
        });
      } finally {
        await sql.end({ timeout: 2 });
      }
    }));
});

describe("Developer IDE edge ingress and identity policy", () => {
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
    const { noCompute, controller: noComputeCtl } = makeNoComputeRuntime(
      "Browsing must not start compute",
    );
    const publicKabiro = new URL(frontend.url);
    publicKabiro.protocol = protocol;
    edge = createDeveloperIDEEdge(
      database,
      editors,
      sources,
      publicKabiro.origin,
      createDeveloperIDERuntime(
        database,
        noComputeCtl,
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
          reconcileEditor: async (id) => {
            await edge.sweep(id);
          },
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
    let f: Awaited<ReturnType<typeof substrateFixture>>;
    let backend: ReturnType<typeof Bun.serve>;
    let editors: ReturnType<typeof createDeveloperIDEController>;
    let sources: ReturnType<typeof createWorkspaceSourceController>;

    beforeAll(async () => {
      f = await substrateFixture();
      await seedEmergencyAdmin(
        f.database.client,
        f.projectID,
        f.userID,
        "emergency-ide@kabiro.local",
      );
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

    test.each(SESSION_POLICY_CASES)("$label", async ({ actor, session, policy, allowed }) => {
      const userID = actor === "emergency" ? emergencyAdministratorID : f.userID;
      const sessionID = fixtureValue(
        await seedAuthSession(f.database.client, userID, session),
        "sessionID",
      );
      let currentPolicy: RuntimeIdentityPolicy = policy;
      const { controller: noComputeCtl } = makeNoComputeRuntime("Unexpected compute");
      const edge = createDeveloperIDEEdge(
        f.database,
        editors,
        sources,
        "http://127.0.0.1:4173",
        createDeveloperIDERuntime(
          f.database,
          noComputeCtl,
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
      const sessionID = fixtureValue(
        await seedAuthSession(f.database.client, f.userID, "password"),
        "sessionID",
      );
      const { controller: noComputeCtl } = makeNoComputeRuntime("Unexpected compute");
      const tlsEdge = createDeveloperIDEEdge(
        f.database,
        createDeveloperIDEController(f.database, upstreamOrigin),
        sources,
        "http://127.0.0.1:4173",
        createDeveloperIDERuntime(
          f.database,
          noComputeCtl,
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
});

describe("Runtime environment v2 by-actor and App grants", () => {
  test(
    "runtime environment freezes version, authenticates v2 by-actor entry, isolates Main-Preview and explicit Verification grants",
    () =>
      withProcess(async ({ database, owned }) => {
        const sql = database.client;
        let native: Awaited<ReturnType<typeof nativeJobsFixture>> | undefined;
        try {
          const token = "owned-runtime-environment-token";
          const signingKey = "owned-runtime-environment-key";
          await sql`UPDATE kabiro.project_membership SET manage_project=true WHERE project_id=${owned.projectID} AND user_id=${owned.userID}`;
          const values = new Map<string, StoredEnvironment>();
          let credentialReads = 0;
          const secrets = {
            configured: true,
            read: async (key: string) => {
              credentialReads++;
              return values.get(key);
            },
            create: async (key: string, value: StoredEnvironment) => void values.set(key, value),
          };
          const controller = createEnvironmentController(database, secrets, signingKey);
          await controller.save(owned.projectID, owned.userID, "development", {
            commandID: crypto.randomUUID(),
            version: 0,
            variables: [variable("PRIVATE_DEV", false), variable("TEST_TOKEN", true)],
          });
          expect(await recordRuntimeEnvironmentIntent(sql, owned.attemptID)).toMatchObject({
            environment: "development",
            version: 0,
            secretKey: null,
          });
          await sql`UPDATE kabiro.runtime_attempt SET state='stopped' WHERE id=${owned.attemptID}`;
          const developmentAttempt = await recordUncreatedWorkspaceAttempt(database, {
            workspaceID: owned.workspaceID,
            generation: 2,
            createdBy: owned.userID,
            parentHash: hashConnectorToken(token),
            childHash: hashConnectorToken("owned-development-child"),
            connectorURL: "wss://owned-build.kabiro.invalid/internal/runtime-connect",
            state: "create-intended",
          });
          await sql`UPDATE kabiro.change SET runtime_attempt_id=${developmentAttempt} WHERE id=${owned.changeID}`;
          expect((await recordRuntimeEnvironmentIntent(sql, developmentAttempt)).version).toBe(1);
          const connectedAttempts = new Set<string>();
          const endpoint = createRuntimeEnvironmentByActorEndpoint(database, secrets, signingKey, {
            sourceConnected: (id) => connectedAttempts.has(id),
            sourceEpoch: (id) => (connectedAttempts.has(id) ? 1 : undefined),
          });
          const workToken = runtimeProjectEntryTokenV2(signingKey, owned.projectID, "work");
          const fetchEnv = makeActorEnvFetcher(endpoint, owned.projectID, workToken);
          const actorUID = crypto.randomUUID();
          expect((await fetchEnv(actorUID, "wrong")).status).toBe(401);
          expect((await fetchEnv(actorUID, workToken, "database")).status).toBe(401);
          const readsBeforeBootstrap = credentialReads;
          expect((await fetchEnv(actorUID)).status).toBe(404);
          expect(credentialReads).toBe(readsBeforeBootstrap);
          await sql`UPDATE kabiro.runtime_attempt
            SET state='starting', actor_uid=${actorUID}, provision_intent=${workProvisionIntent}::jsonb
            WHERE id=${developmentAttempt}`;
          expect((await fetchEnv(actorUID)).status).toBe(409);
          connectedAttempts.add(developmentAttempt);
          const response = await fetchEnv(actorUID);
          expect(response.status).toBe(200);
          expect(response.headers.get("cache-control")).toBe("no-store");
          expect(
            (await response.json()).environment.bundle.variables.map(
              (v: { name: string }) => v.name,
            ),
          ).toEqual(["PRIVATE_DEV", "TEST_TOKEN"]);
          const original = [...values.entries()][0];
          if (!original) throw new Error("Owned environment credential missing");
          const [key, stored] = original;
          try {
            values.set(key, { ...stored, fingerprint: "0".repeat(64) });
            const unavailable = await fetchEnv(actorUID);
            expect(unavailable.status).toBe(503);
            expect(unavailable.headers.get("cache-control")).toBe("no-store");
          } finally {
            values.set(key, stored);
          }
          expect((await fetchEnv(actorUID)).status).toBe(200);
          await controller.save(owned.projectID, owned.userID, "development", {
            commandID: crypto.randomUUID(),
            version: 1,
            variables: [variable("NEW_VALUE", false), variable("TEST_TOKEN", true)],
          });
          expect((await recordRuntimeEnvironmentIntent(sql, developmentAttempt)).version).toBe(1);
          expect(
            (await (await fetchEnv(actorUID)).json()).environment.bundle.variables[0].name,
          ).toBe("PRIVATE_DEV");
          const verificationID = crypto.randomUUID();
          await sql`INSERT INTO kabiro.verification(id,change_id,commit_sha,pull_request_number,action_run_id,created_by,meta)
            VALUES(${verificationID},${owned.changeID},${"a".repeat(40)},1,1,${owned.userID},
              ${JSON.stringify({ runnerUuid: crypto.randomUUID(), runnerToken: "owned-environment-runner-token", runnerJobHandle: "owned-environment-job" })}::jsonb)`;
          await sql`UPDATE kabiro.runtime_attempt SET state='stopped' WHERE id=${developmentAttempt}`;
          native = await nativeJobsFixture(database, owned.projectID);
          const verificationAttempt = await native.startVerification(verificationID, owned.userID);
          expect(await recordRuntimeEnvironmentIntent(sql, verificationAttempt)).toMatchObject({
            environment: "development",
            version: 2,
          });
          const verificationActorUID = (
            await sql<{ actorUid: string }[]>`
              SELECT actor_uid AS "actorUid" FROM kabiro.runtime_attempt WHERE id=${verificationAttempt}`
          )[0]?.actorUid;
          if (!verificationActorUID) throw new Error("Verification actor UID missing");
          connectedAttempts.add(verificationAttempt);
          expect((await fetchEnv(verificationActorUID, "wrong")).status).toBe(401);
          const verified = await (await fetchEnv(verificationActorUID)).json();
          expect(
            verified.environment.bundle.variables.map((v: { name: string }) => v.name),
          ).toEqual(["TEST_TOKEN"]);
          expect(verified.environment.bundle).not.toHaveProperty("registries");
          await controller.save(owned.projectID, owned.userID, "main-preview", {
            commandID: crypto.randomUUID(),
            version: 0,
            variables: [variable("PREVIEW_ONLY", false)],
          });
          await sql`UPDATE kabiro.project SET staging_preview=${JSON.stringify({ state: "pending", revision: "a".repeat(40), runtimeAttemptId: null })}::jsonb WHERE id=${owned.projectID}`;
          const stagingAttempt = await native.startStaging(owned.userID);
          expect(await recordRuntimeEnvironmentIntent(sql, stagingAttempt)).toMatchObject({
            environment: "main-preview",
            version: 1,
          });
          const stagingActorUID = (
            await sql<{ actorUid: string }[]>`
              SELECT actor_uid AS "actorUid" FROM kabiro.runtime_attempt WHERE id=${stagingAttempt}`
          )[0]?.actorUid;
          if (!stagingActorUID) throw new Error("Staging actor UID missing");
          connectedAttempts.add(stagingAttempt);
          expect(
            (await (await fetchEnv(stagingActorUID)).json()).environment.bundle.variables.map(
              (v: { name: string }) => v.name,
            ),
          ).toEqual(["PREVIEW_ONLY"]);
          await sql`UPDATE kabiro.runtime_attempt SET state='stopping' WHERE id=${verificationAttempt}`;
          expect((await fetchEnv(verificationActorUID)).status).toBe(404);
          expect((await fetchEnv(actorUID)).status).toBe(404);
          expect(
            JSON.stringify(
              await sql`SELECT meta->'environmentIntent' AS env FROM kabiro.runtime_attempt WHERE NULLIF(meta->'environmentIntent', 'null'::jsonb) IS NOT NULL`,
            ),
          ).not.toContain("owned-PRIVATE_DEV");
        } finally {
          await native?.close();
        }
      }, "owned-runtime-environment-token"),
    60_000,
  );

  test(
    "retaining masked variables across version 1 -> 2 preserves runtime HMAC verification and optimistic concurrency",
    () =>
      withProcess(async ({ database, owned }) => {
        const sql = database.client;
        const token = "owned-masked-environment-token";
        const signingKey = "owned-masked-environment-key";
        await sql`UPDATE kabiro.project_membership SET manage_project=true WHERE project_id=${owned.projectID} AND user_id=${owned.userID}`;
        const values = new Map<string, StoredEnvironment>();
        const secrets = {
          configured: true,
          read: async (key: string) => values.get(key),
          create: async (key: string, value: StoredEnvironment) => void values.set(key, value),
        };
        const controller = createEnvironmentController(database, secrets, signingKey);
        await controller.save(owned.projectID, owned.userID, "development", {
          commandID: crypto.randomUUID(),
          version: 0,
          variables: [variable("PRIVATE_DEV", false), variable("TEST_TOKEN", true)],
        });

        const v2CommandID = crypto.randomUUID();
        const v2Input = {
          commandID: v2CommandID,
          version: 1,
          variables: [
            { name: "PRIVATE_DEV", runtime: true, verification: false },
            variable("NEW_VALUE", true),
          ],
        };
        const savedV2 = await controller.save(
          owned.projectID,
          owned.userID,
          "development",
          v2Input,
        );
        expect(savedV2.version).toBe(2);

        // Stale version saves conflict, whether identical or mutated.
        await expect(
          controller.save(owned.projectID, owned.userID, "development", v2Input),
        ).rejects.toMatchObject({ code: "conflict" });
        await expect(
          controller.save(owned.projectID, owned.userID, "development", {
            ...v2Input,
            variables: [
              { name: "PRIVATE_DEV", value: "tampered", runtime: true, verification: false },
              variable("NEW_VALUE", true),
            ],
          }),
        ).rejects.toMatchObject({ code: "conflict" });

        await sql`UPDATE kabiro.runtime_attempt SET state='stopped' WHERE id=${owned.attemptID}`;
        const attemptID = await recordUncreatedWorkspaceAttempt(database, {
          workspaceID: owned.workspaceID,
          generation: 2,
          createdBy: owned.userID,
          parentHash: hashConnectorToken(token),
          childHash: hashConnectorToken("owned-masked-child"),
          connectorURL: "wss://owned-build.kabiro.invalid/internal/runtime-connect",
          state: "create-intended",
        });
        await sql`UPDATE kabiro.change SET runtime_attempt_id=${attemptID} WHERE id=${owned.changeID}`;
        expect((await recordRuntimeEnvironmentIntent(sql, attemptID)).version).toBe(2);
        const actorUID = crypto.randomUUID();
        await sql`UPDATE kabiro.runtime_attempt
          SET state='starting', actor_uid=${actorUID}, provision_intent=${workProvisionIntent}::jsonb
          WHERE id=${attemptID}`;
        const endpoint = createRuntimeEnvironmentByActorEndpoint(database, secrets, signingKey, {
          sourceConnected: (id) => id === attemptID,
          sourceEpoch: (id) => (id === attemptID ? 1 : undefined),
        });
        const response = await makeActorEnvFetcher(
          endpoint,
          owned.projectID,
          runtimeProjectEntryTokenV2(signingKey, owned.projectID, "work"),
        )(actorUID);
        expect(response.status).toBe(200);
        expect((await response.json()).environment).toEqual({
          version: 2,
          bundle: {
            variables: [
              {
                name: "PRIVATE_DEV",
                value: "owned-PRIVATE_DEV",
                runtime: true,
                verification: false,
              },
              { name: "NEW_VALUE", value: "owned-NEW_VALUE", runtime: true, verification: true },
            ],
          },
        });
      }, "owned-masked-environment-token"),
    60_000,
  );

  describe("runtime App grants and process isolation", () => {
    test("App grants bind the exact declared App and expire obsolete path cookies on redemption", () =>
      withOwnedResource(fixture, async (owned) => {
        const sessionID = crypto.randomUUID();
        const revoked: string[] = [];
        const access = createRuntimeAccess(owned.database, (token) => revoked.push(token));
        await owned.database.client`INSERT INTO auth.session(id,token,user_id,expires_at)
          VALUES(${sessionID},${crypto.randomUUID()},${owned.userID},now()+interval '1 hour')`;
        const grant = {
          attemptID: owned.attemptID,
          channel: "app" as const,
          userID: owned.userID,
          sessionID,
          expires: Date.now() + 60_000,
          mode: "embedded" as const,
          appChannel: "app-forms",
        };
        await expect(access.issue({ ...grant, userID: crypto.randomUUID() })).rejects.toMatchObject(
          {
            code: "forbidden",
          },
        );
        for (const method of ["identity-test", "sso", "password"] as const) {
          await owned.database.client`UPDATE auth.session SET login_method=${method},
            authenticated_at=now()-interval '25 hours',
            expires_at=CASE WHEN ${method === "password"} THEN now()-interval '1 second' ELSE now()+interval '1 hour' END
            WHERE id=${sessionID}`;
          await expect(access.issue(grant)).rejects.toMatchObject({ code: "forbidden" });
        }
        await owned.database.client`UPDATE auth.session SET login_method='sso',
          authenticated_at=now(),expires_at=now()+interval '1 hour' WHERE id=${sessionID}`;
        const ssoGrant = await access.issue(grant);
        access.revoke(ssoGrant);
        // Password sessions keep their normal expiry policy, not the SSO freshness window.
        await owned.database.client`UPDATE auth.session SET login_method='password',
          authenticated_at=now()-interval '25 hours' WHERE id=${sessionID}`;
        const token = await access.issue(grant);
        const origin = appRuntimeOrigin("https://kabiro.example", owned.attemptID, "app-forms");
        const destination = new URL(
          `${origin}/runtime/${owned.attemptID}/preview/app-forms/?kabiro-grant=${token}`,
        );
        expect(
          await access.redeem(new URL(destination), owned.attemptID, "app", "/", "app"),
        ).toBeUndefined();
        expect(access.has(token)).toBe(true);
        const response = fixtureValue(
          await access.redeem(destination, owned.attemptID, "app", "/", "app-forms"),
          "redeemed App response",
        );
        expect(response.status).toBe(302);
        const cookies = response.headers.getSetCookie();
        expect(cookies[0]).toContain("Path=/; HttpOnly; SameSite=None; Secure; Partitioned");
        expect(cookies.filter((cookie) => cookie.includes("Max-Age=0"))).toHaveLength(2);
        expect(
          cookies
            .slice(1)
            .every((cookie) => cookie.startsWith("kabiro_runtime_access=; Path=/runtime/")),
        ).toBe(true);
        expect(response.headers.get("location")).not.toContain("kabiro-grant");
        expect(new URL(response.headers.get("location") ?? "").pathname).toBe("/");
        expect(access.has(token)).toBe(false);
        const cookie = fixtureValue(cookies.at(0), "App credential cookie").split(";")[0] ?? "";
        expect(cookie).not.toBe("");
        const request = new Request(`${origin}/api/session`, { headers: { cookie } });
        const admitted = fixtureValue(
          await access.authorize(request, owned.attemptID, "app", "app-forms"),
          "App access token",
        );
        expect(await access.authorize(request, owned.attemptID, "app", "app")).toBeUndefined();
        expect(
          await access.authorize(request, owned.attemptID, "app", "app-other"),
        ).toBeUndefined();
        expect(await access.authorize(request, owned.attemptID, "ide")).toBeUndefined();
        const nestedToken = await access.issue(grant);
        const nested = fixtureValue(
          await access.redeem(
            new URL(
              `${origin}/runtime/${owned.attemptID}/preview/app-forms/drafts/owned?revision=1&route=%2Fforms%2F&kabiro-grant=${nestedToken}`,
            ),
            owned.attemptID,
            "app",
            "/",
            "app-forms",
          ),
          "nested App response",
        );
        const nestedLocation = new URL(nested.headers.get("location") ?? "");
        expect(nestedLocation.pathname).toBe("/drafts/owned");
        expect(nestedLocation.searchParams.get("revision")).toBe("1");
        expect(nestedLocation.searchParams.get("route")).toBe("/forms/");
        await owned.database.client`DELETE FROM auth.session WHERE id=${sessionID}`;
        expect(
          await access.authorize(request, owned.attemptID, "app", "app-forms"),
        ).toBeUndefined();
        expect(revoked).toContain(admitted);
      }));

    test(
      "isolated Kabiro grants stay on its listener and refuse disconnected Apps",
      () =>
        withOwnedResource(kabiroProcess, async (process) => {
          const database = process.connect();
          let native: Awaited<ReturnType<typeof nativeProcessProtocol>> | undefined;
          try {
            native = await nativeProcessProtocol(process, database);
            await process.start();
            const cookie = await process.signIn();
            const [administrator] = await database.client<{ id: string }[]>`
              SELECT user_id AS id FROM kabiro.account_access WHERE administrator_since IS NOT NULL`;
            if (!administrator) throw Error("Owned Kabiro administrator missing");
            const projectID = crypto.randomUUID();
            await seedProjectGraph(database.client, {
              existingUserId: administrator.id,
              projectId: projectID,
              projectSlug: `access-${projectID}`,
              projectName: "Owned runtime access",
              repositoryUrl: "https://example.invalid/fixture.git",
              membership: { role: "developer", manageProject: false },
            });
            // Retained source revision avoids any real Forge/Git/network dependency.
            const workspaceID = personalWorkspaceIdentity(projectID, administrator.id).workspaceID;
            await database.client`INSERT INTO kabiro.development_workspace(id,project_id,kind,owner_user_id,source_branch,source_revision,created_by)
              VALUES(${workspaceID},${projectID},'personal',${administrator.id},'main',${"a".repeat(40)},${administrator.id})`;
            const attemptID = await native.startWorkspace(projectID, administrator.id, {
              version: 1,
              primaryApp: "forms-preview",
              apps: [
                {
                  id: "forms-preview",
                  label: "Owned forms",
                  command: ["node", "web.js"],
                  port: 4321,
                  healthPath: "/",
                },
              ],
            });
            const owned = { attemptID };
            const [binding] = await database.client<{ actorUID: string; actorName: string }[]>`
              SELECT actor_uid AS "actorUID",meta->>'actorName' AS "actorName"
              FROM kabiro.runtime_attempt WHERE id=${attemptID}`;
            expect(binding).toMatchObject({
              actorUID: expect.any(String),
              actorName: expect.stringMatching(/^runtime-/),
            });
            const creates = native.calls.filter((call) => call.method.startsWith("Create"));
            // Deliberately stale saved readiness must not substitute for transport.
            await database.client`UPDATE kabiro.runtime_attempt SET state='ready',ready_at=now() WHERE id=${attemptID}`;
            try {
              const path = `/runtime/${owned.attemptID}/preview/app/forms-preview/drafts/owned?revision=1&route=%2Fforms%2F`;
              const appOrigin = appRuntimeOrigin(process.base, owned.attemptID, "app");
              const navigation = await fetch(`${process.base}${path}`, {
                headers: {
                  host: new URL(appOrigin).host,
                  "sec-fetch-mode": "navigate",
                  "sec-fetch-dest": "document",
                },
                redirect: "manual",
              });
              expect(navigation.status).toBe(302);
              const issuer = new URL(navigation.headers.get("location") ?? "");
              expect(issuer.origin).toBe(process.base);
              expect(issuer.pathname).toBe("/api/runtime-access");
              expect(issuer.searchParams.get("path")).toBe(path);
              const anonymous = await fetch(issuer, { redirect: "manual" });
              expect(anonymous.status).toBe(401);
              expect(anonymous.headers.get("location")).toBeNull();
              const disconnected = await fetch(issuer, {
                headers: { cookie },
                redirect: "manual",
              });
              expect(disconnected.status).toBe(409);
              expect(disconnected.headers.get("location")).toBeNull();
              // The protocol peer reports a RUNNING original Actor, but has no Parent
              // or Child transport. Native observation alone must not issue an App grant.
              const app = await fetch(
                `${process.base}/api/runtime-access?${new URLSearchParams({ path: `/runtime/${owned.attemptID}/app/` })}`,
                { headers: { cookie }, redirect: "manual" },
              );
              expect(app.status).toBe(409);
              expect(await app.json()).toEqual({ error: "Runtime is not ready" });
              expect(app.headers.get("location")).toBeNull();
              expect(native.calls.some((call) => call.method === "GetActor")).toBe(true);
              expect(native.calls.filter((call) => call.method.startsWith("Create"))).toEqual(
                creates,
              );
            } finally {
              await process.shutdown();
            }
          } finally {
            await process.shutdown();
            await native?.close();
            await database.client.end({ timeout: 1 });
          }
        }),
      30_000,
    );
  });
});

describe("identity policy enforcement for runtime and SSH grants", () => {
  let owned: Awaited<ReturnType<typeof fixture>>;
  let regularKey: { id: string; fingerprint: string };
  let emergencyKey: { id: string; fingerprint: string };

  beforeAll(async () => {
    owned = await fixture();
    const sql = owned.database.client;
    await seedEmergencyAdmin(sql, owned.projectID, owned.userID, "emergency@kabiro.local");
    await sql`UPDATE kabiro.runtime_attempt SET state='ready', ready_at=now() WHERE id=${owned.attemptID}`;

    const seedKey = async (userID: string, suffix: string) => {
      const id = crypto.randomUUID();
      const fingerprint = `SHA256:policytest${suffix}`;
      await sql`INSERT INTO kabiro.user_ssh_key(id, user_id, title, key_type, public_key, fingerprint)
        VALUES (${id}, ${userID}, ${`Key ${suffix}`}, 'ssh-ed25519', ${`ssh-ed25519 AAAA${suffix}`}, ${fingerprint})`;
      return { id, fingerprint };
    };
    regularKey = await seedKey(owned.userID, "regular");
    emergencyKey = await seedKey(emergencyAdministratorID, "emergency");
  }, 30_000);

  afterAll(async () => {
    await owned?.dispose();
  });

  test.each(SESSION_POLICY_CASES)(
    "runtimeAccess session grant: $label",
    async ({ actor, session, policy, allowed }) => {
      const userID = actor === "emergency" ? emergencyAdministratorID : owned.userID;
      const sessionID = fixtureValue(
        await seedAuthSession(owned.database.client, userID, session),
        "sessionID",
      );
      let currentPolicy: RuntimeIdentityPolicy = policy;
      const revoked: string[] = [];
      const access = createRuntimeAccess(owned.database, (token) => revoked.push(token), {
        policy: () => currentPolicy,
      });
      const grant = {
        attemptID: owned.attemptID,
        channel: "app" as const,
        userID,
        sessionID,
        expires: Date.now() + 60_000,
        mode: "embedded" as const,
      };

      if (!allowed) {
        await expect(access.issue(grant)).rejects.toMatchObject({ code: "forbidden" });
        return;
      }

      const token = await access.issue(grant);
      expect(access.has(token)).toBe(true);
      if (actor === "regular") {
        currentPolicy = { companySignIn: true, emergencyOnly: true };
        await access.sweep();
        expect(revoked).toContain(token);
        expect(access.has(token)).toBe(false);
      }
    },
  );

  test.each(SSH_POLICY_CASES)(
    "ssh-gateway & runtimeAccess SSH grant: $label",
    async ({ actor, session, policy, gatewayStatus, grantAllowed }) => {
      const userID = actor === "emergency" ? emergencyAdministratorID : owned.userID;
      const key = actor === "emergency" ? emergencyKey : regularKey;
      await seedAuthSession(owned.database.client, userID, session);

      const currentPolicy: RuntimeIdentityPolicy = policy;
      const revoked: string[] = [];
      const runtimeAccess = createRuntimeAccess(owned.database, (token) => revoked.push(token), {
        policy: () => currentPolicy,
      });
      const sshGateway = createWorkspaceSSHGateway({
        database: owned.database,
        sshKeys: createUserSSHKeys(owned.database),
        runtimeHub: { ready: () => true, sourceConnected: () => true },
        runtimeController: {
          start: async () => {
            throw new Error("Unexpected start");
          },
          startPersisted: async () => {
            throw new Error("Unexpected startPersisted");
          },
          resumeForSource: async () => {
            throw new Error("Unexpected resumeForSource");
          },
          get: async () => null,
        },
        runtimeAccess,
        kabiroOrigin: "https://kabiro.test",
        policy: () => currentPolicy,
      });

      const response = await sshGateway.authorize(
        new Request("http://127.0.0.1/internal/ssh-gateway/authorize", {
          method: "POST",
          headers: { "x-kabiro-ssh-gateway-secret": sshGateway.secret },
          body: JSON.stringify({
            username: workspaceSSHUsername(owned.workspaceID),
            fingerprint: key.fingerprint,
          }),
        }),
      );
      expect(response.status).toBe(gatewayStatus);

      const sshGrant = {
        attemptID: owned.attemptID,
        channel: "ide" as const,
        userID,
        sshKeyID: key.id,
        expires: Date.now() + 60_000,
        mode: "top-level" as const,
      };
      if (!grantAllowed) {
        await expect(runtimeAccess.issue(sshGrant)).rejects.toMatchObject({ code: "forbidden" });
        await sshGateway.close();
        return;
      }

      const issued = await runtimeAccess.issue(sshGrant);
      expect(runtimeAccess.has(issued)).toBe(true);
      if (actor === "regular") {
        // Ending the SSO session tears down active SSH grants on sweep.
        await owned.database.client`DELETE FROM auth.session WHERE user_id=${userID}`;
        await runtimeAccess.sweep();
        expect(revoked).toContain(issued);
        expect(runtimeAccess.has(issued)).toBe(false);
      }
      await sshGateway.close();
    },
  );
});
