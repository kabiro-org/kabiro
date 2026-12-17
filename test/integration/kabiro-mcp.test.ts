import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { kabiroMCPResource } from "#auth/mcp-registration";
import { emergencyAdministratorID } from "#auth/policy";
import { createKabiroAuth } from "#auth/server";
import { personalWorkspaceIdentity } from "#domain/digests";
import { workspaceSSHUsername } from "#domain/workspace";
import type { SubstrateCall } from "#runtime-kubernetes/substrate-control";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import type { AgentTurnRecord } from "../../apps/kabiro/src/agents/agent/turn-record";
import {
  projectResearchTools,
  readResearch,
  searchResearch,
} from "../../apps/kabiro/src/agents/orchestrator/research-service";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/turn-authority/api";
import { createRuntimeController } from "../../apps/kabiro/src/coding/runtime/controller";
import {
  removeRuntimeRepository,
  runtimeSourcePath,
} from "../../apps/kabiro/src/coding/runtime/git-http";
import type { SubstrateInstallationConfiguration } from "../../apps/kabiro/src/coding/runtime/substrate-workspaces";
import { createWorkspaceSourceController } from "../../apps/kabiro/src/coding/workspace/source-controller";
import { createMCPConnections } from "../../apps/kabiro/src/integrations/mcp/connections";
import { normalizeMCPTools } from "../../apps/kabiro/src/integrations/mcp/controller-library";
import { createExternalKabiroMCP } from "../../apps/kabiro/src/integrations/mcp/external";
import {
  connectKabiroMCP,
  createKabiroTicketCommand,
} from "../../apps/kabiro/src/integrations/mcp/kabiro";
import { createMCPLibrary } from "../../apps/kabiro/src/integrations/mcp/library-service";
import {
  createMCPSourceEndpoint,
  mcpSourceAlias,
} from "../../apps/kabiro/src/integrations/mcp/sources";
import { inputTicketAssignmentsIn } from "../../apps/kabiro/src/integrations/monitoring/authority";
import {
  scanRepositoryAdoption,
  validateAdoptionFiles,
} from "../../apps/kabiro/src/platform/setup/configuration";
import { ownedMCPAuthorization } from "../fixtures/auth-providers";
import { buildModelID, fixture as changeFixture } from "../fixtures/change-agent-turns";
import { envForgejoClient } from "../fixtures/forge";
import {
  admitTestTurn,
  initGitRepo,
  type SqlExecutor,
  seedKnowledgePage,
  seedMember,
  seedProjectGraph,
  seedSetupReadinessTask,
  seedUser,
  sha,
  signInCookie,
  uid,
  withEnv,
  withOwnedResource,
  withTestDb,
} from "../fixtures/integration-helpers";
import { eventually } from "../fixtures/kabiro-process";
import { nativeProjectTemplate } from "../fixtures/native-project";
import {
  createMockSubstrateStore,
  substrateFixture,
  substrateInstallConfig,
} from "../fixtures/substrate";

type ConnectedMcp = Awaited<ReturnType<typeof connectKabiroMCP>>;
const toolOf = (mcp: ConnectedMcp, name: string) => {
  const tool = mcp.tools.find((i) => i.name === name);
  if (!tool) throw new Error(`Expected ${name}`);
  return tool;
};
const runOk = async <T = Record<string, unknown>>(
  mcp: ConnectedMcp,
  name: string,
  args: Record<string, unknown> = {},
) => {
  const res = await toolOf(mcp, name).run(args);
  expect(res.isError).toBe(false);
  return JSON.parse(res.content) as T;
};
const mcpVal = (res: Awaited<ReturnType<Client["callTool"]>>) => {
  const part = "content" in res ? res.content.find((p) => p.type === "text") : undefined;
  if (part?.type !== "text") throw new Error("Missing MCP text");
  return JSON.parse(part.text);
};
const callOk = async (c: Client, name: string, args: Record<string, unknown> = {}) => {
  const res = await c.callTool({ name, arguments: args });
  expect(res.isError, JSON.stringify(res)).not.toBe(true);
  return mcpVal(res);
};
const callErr = async (c: Client, name: string, args: Record<string, unknown>, code?: string) => {
  const res = await c.callTool({ name, arguments: args });
  expect(res.isError, JSON.stringify(res)).toBe(true);
  const val = mcpVal(res);
  if (code) expect(val.error.code).toBe(code);
  return val;
};
async function connectMcp(origin: string, headers: Record<string, string>, clients: Client[]) {
  const client = new Client({ name: "owned-mcp", version: "1.0.0" });
  clients.push(client);
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${origin}/api/mcp`), { requestInit: { headers } }),
  );
  return client;
}
async function addActor(
  sql: SqlExecutor,
  name: string,
  projectID?: string,
  role?: "developer" | "product-contributor",
  updatedBy?: string,
) {
  const id = uid();
  await seedUser(sql, { id, name, email: `${id}@kabiro.invalid` });
  if (projectID && role && updatedBy) await seedMember(sql, projectID, id, { role, updatedBy });
  return id;
}

async function externalMcpFixture(kind: "personal" | "ticket" = "personal") {
  const f = await substrateFixture(sha("a"), kind);
  const [sql, dir, clients] = [
    f.database.client,
    await mkdtemp(join(tmpdir(), "kabiro-mcp-")),
    [] as Client[],
  ];
  let server: ReturnType<typeof Bun.serve> | undefined;
  const workspaceSources = createWorkspaceSourceController(f.database, f.hub);
  const dispose = async () => {
    for (const c of clients) await c.close();
    await server?.stop(true);
    await workspaceSources.close();
    await removeRuntimeRepository(f.attemptID);
    await f.dispose();
    await rm(dir, { recursive: true, force: true });
  };
  try {
    await sql`DELETE FROM kabiro.development_workspace WHERE id=${f.workspaceID}`;
    const [repo, ca] = [join(dir, "repo"), join(dir, "ca.pem")];
    await writeFile(ca, "-----BEGIN CERTIFICATE-----\nowned\n-----END CERTIFICATE-----\n");
    await initGitRepo(repo, {
      ".kabiro/system.json":
        '{"version":1,"primaryApp":"web","apps":[{"id":"web","label":"Owned","command":["node","s.mjs"],"port":4300,"healthPath":"/"}]}',
      [nativeProjectTemplate.path]: nativeProjectTemplate.content,
    });
    await sql`UPDATE kabiro.project SET repository_url=${`file://${repo}`} WHERE id=${f.projectID}`;
    const configuration: SubstrateInstallationConfiguration = {
      ...substrateInstallConfig(f, ca, "fresh-workspaces"),
      provisioner: { ...f.config.connection, tokenFile: "/unused/owner-token" },
    };
    const probe = { calls: [] as string[], creates: new Map<string, number>(), lose: "" };
    const store = createMockSubstrateStore(f.config.runtime, {
      shouldLose: (m) => {
        if (probe.lose !== m) return undefined;
        probe.lose = "";
        return "lost reply";
      },
    });
    probe.creates = store.creates;
    const call: SubstrateCall = async (m, input) => {
      probe.calls.push(m);
      return store.call(m, input);
    };
    const runtimeController = createRuntimeController(f.database, f.hub, "owned-native-secret", {
      configuration,
      call,
      provisionerCall: call,
      forge: envForgejoClient(),
    });
    const principals = new Map<string, { userID: string; scopes: string[] }>();
    const handler = createExternalKabiroMCP({
      database: f.database,
      kabiroOrigin: "http://127.0.0.1",
      kabiroAuth: {
        async mcpSession(req: Request) {
          const p = principals.get(req.headers.get("x-p") ?? "");
          if (!p) throw new Error("Unknown");
          return p;
        },
      },
      setup: {
        readiness: async () => ({ ready: true }),
        scanAdoption: scanRepositoryAdoption,
        validateFiles: validateAdoptionFiles,
      },
      workspaceSources,
      runtimeAccess: {
        async issue() {
          return "grant";
        },
      },
      runtimeController,
      runtimeHub: f.hub,
    } as unknown as Parameters<typeof createExternalKabiroMCP>[0]);
    server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => handler(req) });
    const origin = `http://127.0.0.1:${server.port}`;
    const connect = (userID = f.userID, work = true) => {
      const p = uid();
      principals.set(p, {
        userID,
        scopes: work ? ["kabiro:read", "kabiro:work"] : ["kabiro:read"],
      });
      return connectMcp(origin, { "x-p": p }, clients);
    };
    return { ...f, sql, probe, connect, client: await connect(), dispose };
  } catch (cause) {
    await dispose();
    throw cause;
  }
}

test(
  "orchestrator MCP handles releases, planning mutations, ticket-scoped mode, and revocation",
  () =>
    withTestDb(async (database) => {
      const { userId: userID, projectId: projectID } = await seedProjectGraph(database.client, {
        userName: "MCP",
        projectName: "MCP",
        repositoryUrl: "https://example.invalid/mcp.git",
        membership: { role: "product-contributor", manageProject: false },
      });
      const store = createAgentTurnStore(database);
      const admit = async (ticketId: string | null = null, intent?: "requirements-interview") => {
        const { owner } = await admitTestTurn(database, {
          projectId: projectID,
          userId: userID,
          text: "T.",
          modelId: "m",
          ticketId,
          ...(intent ? { intent } : {}),
          claimAndDispatch: true,
        });
        if (!owner) throw new Error("Turn missing");
        return owner;
      };
      const connect = (turn: AgentTurnRecord & { ownerToken: string }) =>
        connectKabiroMCP({
          database,
          turn,
          ownerToken: turn.ownerToken,
          signal: AbortSignal.timeout(20_000),
          authorize: async () => {
            if (!(await store.validateExecution(turn.id, turn.ownerToken)))
              throw new Error("Revoked");
          },
          search: ({ query, source }) => searchResearch(database, projectID, userID, query, source),
          read: ({ source, id, offset, expectedVersion }) =>
            readResearch(database, projectID, userID, source, id, offset, expectedVersion),
        });

      const turn = await admit();
      let mcp = await connect(turn);
      try {
        expect(mcp.tools.map((t) => t.name).join(",")).toBe(
          "searchProject,readProject,readWorkerStatus,readProjectReleases,createTicket,createEpic,assignEpic,updateTicket,openView",
        );
        await database.client`INSERT INTO kabiro.project_release(id,project_id,command_id,version,commit_sha,notes,state,published_at,created_by)
          VALUES(${uid()},${projectID},${uid()},'1.2.3',${"a".repeat(40)},'R','published','2026-11-19T12:00:00Z'::timestamptz,${userID})`;
        expect(await runOk(mcp, "readProjectReleases")).toMatchObject({
          lastPublishedVersion: "1.2.3",
          suggestions: { patch: "1.2.4", minor: "1.3.0", major: "2.0.0" },
        });
        const epic = await runOk<{ id: string }>(mcp, "createEpic", {
          key: "e1",
          title: "OAuth",
          description: "SSO",
        });
        const ticket = await runOk<{ id: string }>(mcp, "createTicket", {
          key: "t1",
          title: "Callback",
          description: "OIDC",
          stage: "ideas",
        });
        expect(
          await runOk(mcp, "assignEpic", { key: "a1", ticketId: ticket.id, epicId: epic.id }),
        ).toMatchObject({ epicId: epic.id });
        expect(
          await runOk(mcp, "updateTicket", {
            key: "u1",
            ticketId: ticket.id,
            title: "OIDC",
            stage: "requirements",
          }),
        ).toMatchObject({ state: "ready" });
        expect(await runOk(mcp, "openView", { key: "o1", target: "epic", id: epic.id })).toEqual({
          target: "epic",
          id: epic.id,
        });
        await store.settle(turn.id, turn.ownerToken, "failed", "Ended");
        await expect(
          toolOf(mcp, "createTicket").run({ key: "after", title: "No" }),
        ).rejects.toThrow("Revoked");
        await mcp.close();

        const scoped = await admit(ticket.id, "requirements-interview");
        mcp = await connect(scoped);
        expect(mcp.tools.map((t) => t.name).join(",")).toBe(
          "searchProject,readProject,readWorkerStatus,readProjectReleases",
        );
        await expect(
          createKabiroTicketCommand(database)(
            scoped.id,
            scoped.ownerToken,
            { key: "x", title: "No" },
            AbortSignal.timeout(5000),
          ),
        ).rejects.toThrow("personal Project chat");
        await database.client`DELETE FROM kabiro.project_membership WHERE project_id=${projectID} AND user_id=${userID}`;
        await expect(toolOf(mcp, "readProjectReleases").run({})).rejects.toThrow("Revoked");
      } finally {
        await mcp.close();
      }
    }),
  60_000,
);

test(
  "MCP OAuth PKCE registration, active SSO session policy, discovery, and read/work scopes",
  () =>
    withTestDb(
      async (database, proc) => {
        const clients: Client[] = [];
        try {
          await proc.start();
          const cookie = await proc.signIn();
          const owner = emergencyAdministratorID;
          const { projectId: project } = await seedProjectGraph(database.client, {
            existingUserId: owner,
            projectName: "MCP",
            repositoryUrl: "https://github.com/example/project",
            membership: false,
          });
          const wsID = personalWorkspaceIdentity(project, owner).workspaceID;
          await database.client`INSERT INTO kabiro.development_workspace(id,project_id,kind,owner_user_id,source_branch,source_revision,created_by) VALUES(${wsID},${project},'personal',${owner},'main',${sha("a")},${owner})`;
          const [workG, readG] = await Promise.all([
            ownedMCPAuthorization(proc.base, cookie),
            ownedMCPAuthorization(proc.base, cookie, false),
          ]);
          const [workC, readC] = await Promise.all([
            connectMcp(proc.base, { authorization: `Bearer ${workG.accessToken}` }, clients),
            connectMcp(proc.base, { authorization: `Bearer ${readG.accessToken}` }, clients),
          ]);
          expect((await workC.listTools()).tools.map((t) => t.name).sort()).toEqual([
            "agents",
            "conversations",
            "delivery",
            "projects",
            "releases",
            "setup",
            "system",
            "ticket",
            "wiki",
            "workspace",
          ]);
          await callErr(
            readC,
            "workspace",
            { action: "exec", workspaceID: wsID, command: "echo nope" },
            "forbidden",
          );
          await callErr(
            readC,
            "ticket",
            { action: "create", projectID: project, title: "Blocked" },
            "forbidden",
          );
          expect(
            (
              await callOk(workC, "ticket", {
                action: "create",
                projectID: project,
                title: "Created",
              })
            ).ticket.title,
          ).toBe("Created");
          expect(
            (
              await fetch(`${proc.base}/api/mcp`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}',
              })
            ).status,
          ).toBe(401);
          expect(
            (
              await (
                await fetch(`${proc.base}/.well-known/oauth-protected-resource/api/mcp`)
              ).json()
            ).resource,
          ).toBe(`${proc.base}/api/mcp`);

          // SSRF redirect rejection & active SSO session policy on MCP tokens
          expect(
            (
              await fetch(`${proc.base}/api/auth/mcp/register`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                  redirect_uris: ["http://169.254.169.254/cb"],
                  token_endpoint_auth_method: "none",
                }),
              })
            ).status,
          ).toBe(400);
          await withEnv({ KABIRO_BASE_URL: proc.base }, async () => {
            const local = createKabiroAuth(database);
            const dev = await local.createManagedUser({
              name: "SSO Dev",
              email: `${uid()}@company.test`,
              password: "owned-sso-dev-password",
            });
            if (!dev) throw new Error("User missing");
            await seedMember(database.client, project, dev.id, {
              role: "developer",
              updatedBy: owner,
            });
            const devCookie = await signInCookie(proc.base, dev.email, "owned-sso-dev-password");
            const devGrant = await ownedMCPAuthorization(proc.base, devCookie);
            const sso = createKabiroAuth(database, {
              sessionDays: 7,
              provider: {
                providerId: "company",
                domain: "company.test",
                oidcConfig: {
                  issuer: "https://id.test",
                  discoveryEndpoint: "https://id.test/.well-known/openid-configuration",
                  clientId: "sso",
                  clientSecret: "sec",
                  pkce: true,
                  scopes: ["openid", "profile", "email"],
                },
              },
            });
            const resource = kabiroMCPResource(proc.base);
            const [sessRow] = await database.client<
              { id: string }[]
            >`SELECT id FROM auth.session WHERE user_id=${dev.id} LIMIT 1`;
            if (!sessRow) throw new Error("Session missing");
            for (const [method, age, allowed] of [
              ["password", 0, false],
              ["sso", 25, false],
              ["sso", 1, true],
            ] as const) {
              await database.client`UPDATE auth.session SET login_method=${method}, authenticated_at=now()-(${age}*interval '1 hour'), expires_at=now()+interval '1 day' WHERE id=${sessRow.id}`;
              const req = new Request(resource, {
                headers: { authorization: `Bearer ${devGrant.accessToken}` },
              });
              if (allowed) expect(await sso.mcpSession(req)).toMatchObject({ userID: dev.id });
              else await expect(sso.mcpSession(req)).rejects.toThrow("revoked");
            }
          });
        } finally {
          for (const c of clients) await c.close();
        }
      },
      { endTimeout: 2 },
    ),
  60_000,
);

test(
  "External MCP workspace start, recovery, idempotency, and table-driven authority boundaries",
  () =>
    withOwnedResource(
      () => externalMcpFixture("personal"),
      async (f) => {
        const contrib = await addActor(
          f.sql,
          "Contrib",
          f.projectID,
          "product-contributor",
          f.userID,
        );
        const otherDev = await addActor(f.sql, "OtherDev", f.projectID, "developer", f.userID);
        for (const [u, work, code] of [
          [contrib, true, "forbidden"],
          [await addActor(f.sql, "Stranger"), true, "not-found"],
          [f.userID, false, "forbidden"],
        ] as const)
          await callErr(
            await f.connect(u, work),
            "workspace",
            { action: "start", projectID: f.projectID, requestID: uid() },
            code,
          );

        f.probe.lose = "CreateAtespace";
        await callErr(
          f.client,
          "workspace",
          { action: "start", projectID: f.projectID, requestID: uid() },
          "unavailable",
        );
        await eventually(
          () => readFile(join(runtimeSourcePath(f.attemptID), ".git/HEAD"), "utf8").catch(() => ""),
          (head) => /^[0-9a-f]{40}\s*$/.test(head),
          "Failed attempt checkout did not settle",
          5_000,
        );
        await callOk(f.client, "workspace", { action: "open", projectID: f.projectID });
        const reqID = uid();
        const started = await callOk(f.client, "workspace", {
          action: "start",
          projectID: f.projectID,
          requestID: reqID,
        });
        expect(started).toMatchObject({
          id: f.attemptID,
          workspaceId: f.workspaceID,
          native: { state: "ACTOR_STATE_RUNNING" },
        });
        expect(
          await callOk(f.client, "workspace", {
            action: "start",
            workspaceID: f.workspaceID,
            requestID: reqID,
          }),
        ).toEqual(started);
        expect([f.probe.creates.get("Atespace"), f.probe.creates.get("Actor")]).toEqual([1, 1]);
        await seedSetupReadinessTask(f.sql, f.projectID, f.userID, "configuration", "pending");
        expect(
          (
            await callOk(f.client, "workspace", {
              action: "start",
              projectID: f.projectID,
              requestID: uid(),
            })
          ).id,
        ).toBe(f.attemptID);
        await callErr(
          await f.connect(otherDev),
          "workspace",
          { action: "pause", workspaceID: f.workspaceID, requestID: uid() },
          "not-found",
        );
        await f.sql`UPDATE kabiro.project_membership SET role='product-contributor' WHERE project_id=${f.projectID} AND user_id=${f.userID}`;
        await callErr(
          f.client,
          "workspace",
          { action: "start", projectID: f.projectID, requestID: reqID },
          "forbidden",
        );
      },
    ),
  60_000,
);

test(
  "Factory MCP read tools enforce table-driven authority boundaries without waking compute",
  () =>
    withOwnedResource(
      () => externalMcpFixture("ticket"),
      async (f) => {
        const { sql } = f;
        const [reqRow] = await sql<
          { id: string }[]
        >`SELECT id FROM kabiro.ticket_revision WHERE ticket_id=${f.ticketID} AND kind='requirement' ORDER BY ordinal DESC LIMIT 1`;
        if (!reqRow) throw new Error("Missing requirement");
        const design = "# Architecture";
        await sql`INSERT INTO kabiro.ticket_revision(id,ticket_id,kind,requirement_revision_id,ordinal,canonical_content,content_digest,meta,created_by,author_kind)
          VALUES(${uid()},${f.ticketID},'technical_design',${reqRow.id},1,${design},${createHash("sha256").update(design).digest("hex")},'{"sourceCommit":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","citations":[],"diagramRenders":[],"rendererVersion":"v1"}'::jsonb,${f.userID},'human')`;
        const pageID = await seedKnowledgePage(
          sql,
          f.projectID,
          f.userID,
          "arch",
          "Arch",
          "Substrate isolation.",
        );
        await sql`INSERT INTO kabiro.development_workspace(id,project_id,kind,ticket_id,change_id,source_branch,source_revision,created_by) SELECT ${f.workspaceID},project_id,'ticket',ticket_id,id,branch_name,base_sha,created_by FROM kabiro.change WHERE id=${f.changeID}`;
        const privConv = uid();
        await sql`INSERT INTO kabiro.ticket_conversation(id,project_id,space,mode,created_by) VALUES(${privConv},${f.projectID},'project','plan',${f.userID})`;

        const contribC = await f.connect(
          await addActor(sql, "Contrib", f.projectID, "product-contributor", f.userID),
          false,
        );
        const outsiderC = await f.connect(await addActor(sql, "Outsider"), true);
        for (const [tool, args, ok] of [
          ["projects", { action: "overview", projectID: f.projectID }, true],
          ["ticket", { action: "get", ticketID: f.ticketID }, true],
          ["wiki", { action: "read", projectID: f.projectID, pageID }, true],
          ["wiki", { action: "search", projectID: f.projectID, query: "Substrate" }, true],
          ["delivery", { action: "status", changeID: f.changeID }, true],
          ["conversations", { action: "list", projectID: f.projectID }, true],
          [
            "setup",
            {
              action: "scan",
              projectID: f.projectID,
              paths: ["package.json", "terraform/main.tf"],
            },
            false,
          ],
          ["workspace", { action: "ssh", workspaceID: f.workspaceID }, false],
        ] as Array<[string, Record<string, unknown>, boolean]>) {
          await callErr(outsiderC, tool, args, "not-found");
          if (ok) await callOk(contribC, tool, args);
          else await callErr(contribC, tool, args, "forbidden");
        }
        expect(
          (await callOk(contribC, "ticket", { action: "get", ticketID: f.ticketID }))
            .technicalDesign,
        ).toBeNull();
        expect(
          (await callOk(f.client, "ticket", { action: "get", ticketID: f.ticketID }))
            .technicalDesign?.canonicalContent,
        ).toBe(design);
        await callErr(
          contribC,
          "conversations",
          { action: "read", projectID: f.projectID, conversationID: privConv },
          "not-found",
        );
        expect(
          await callOk(f.client, "workspace", { action: "ssh", workspaceID: f.workspaceID }),
        ).toMatchObject({
          workspaceID: f.workspaceID,
          kind: "ticket",
          sshUser: workspaceSSHUsername(f.workspaceID),
        });
        expect(f.probe.calls).toHaveLength(0);
      },
    ),
  60_000,
);

test(
  "Build admission freezes MCP source selection across corrections and serves runtime source facade",
  () =>
    withOwnedResource(
      () => changeFixture(),
      async (f) => {
        const [id, revId] = [uid(), uid()];
        const [mgr] = await f.database.client<
          { id: string }[]
        >`SELECT id FROM auth."user" WHERE administrator_since IS NOT NULL LIMIT 1`;
        if (!mgr) throw new Error("Manager missing");
        const handler = createMcpHandler(() => {
          const srv = new McpServer({ name: "Source", version: "1" });
          srv.registerTool(
            "read",
            { inputSchema: z.object({}), annotations: { readOnlyHint: true } },
            async () => ({ content: [{ type: "text", text: "Owned read" }] }),
          );
          return srv;
        });
        const conns = createMCPConnections(
          f.database,
          {
            configured: false,
            read: async () => undefined,
            create: async () => {
              throw new Error("No");
            },
          },
          "k",
          "https://kabiro.example",
          async (url, init) => handler.fetch(new Request(url, init)),
        );
        try {
          const lib = conns.library;
          const choice = (state: "required" | "disable", expectedVersion: number) =>
            lib.choose(
              {
                libraryId: id,
                revisionId: revId,
                projectId: f.projectID,
                scope: "project",
                role: "build",
                state,
                expectedVersion,
              },
              mgr.id,
            );
          await lib.save(
            {
              libraryId: id,
              revisionId: revId,
              expectedRevision: 0,
              scope: "system",
              content: {
                name: "Frozen",
                description: "P",
                endpoint: "https://source.example/mcp",
                provider: "custom",
                authentication: "none",
                roles: ["build"],
              },
            },
            mgr.id,
          );
          await conns.connect(id, mgr.id, {
            commandId: uid(),
            revisionId: revId,
            expectedVersion: 0,
          });
          const conn = await f.database.client.begin((sql) => lib.connectionIn(sql, id));
          const tool = normalizeMCPTools(conn.tools)[0];
          if (!tool) throw new Error("Tool missing");
          await lib.review(id, mgr.id, [{ name: tool.name, digest: tool.digest }]);
          await lib.grant(id, f.projectID, mgr.id, true);
          await choice("required", 0);

          const admission = createChangeAdmission(f.database, buildModelID, undefined, {
            admitMcpIn: (db, tx, tid, pid, u, r, p) =>
              createMCPLibrary(db).admitIn(tx, tid, pid, u, r, p),
            inputTicketAssignmentsIn,
          });
          const turns = createAgentTurnStore(f.database);
          const first = await admission.admit(f.changeID, f.userID, {
            kind: "change-start",
            commandId: uid(),
          });
          const original = await lib.assignments(first.turn.id);
          expect(original.map((s) => s.connectionId)).toEqual([id]);
          const owner = await turns.claimPending(first.turn.id);
          const ownerToken = owner?.ownerToken;
          if (!owner || !ownerToken) throw new Error("Lease missing");
          await turns.beginDispatch(first.turn.id, ownerToken);
          const facade = createMCPSourceEndpoint(
            f.database,
            conns,
            {
              authorizeRuntime: async (a, t, auth) =>
                a === f.attemptID &&
                t === owner.id &&
                auth === "Bearer cap" &&
                (await turns.validateExecution(owner.id, ownerToken))
                  ? {
                      ownerToken,
                      session: {
                        id: uid(),
                        ordinal: 1,
                        turnID: owner.id,
                        changeID: f.changeID,
                        attemptID: f.attemptID,
                        generation: 1,
                        agentSessionID: f.sessionID,
                        ownerID: f.userID,
                        state: "intended" as const,
                      },
                    }
                  : null,
            },
            projectResearchTools,
          );
          const resp = await facade(
            new Request("https://kabiro.example/internal/source-proof", {
              method: "POST",
              headers: {
                authorization: "Bearer cap",
                "content-type": "application/json",
                accept: "application/json, text/event-stream",
              },
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "tools/call",
                params: { name: mcpSourceAlias(id, "read"), arguments: {} },
              }),
            }),
            f.attemptID,
            owner.id,
          );
          expect(resp.status).toBe(200);
          expect(await resp.text()).toContain("Owned read");
          await turns.settle(first.turn.id, ownerToken, "completed", "Done");
          await choice("disable", 1);
          const correction = await admission.admit(f.changeID, f.userID, {
            kind: "change-prompt",
            commandId: uid(),
            text: "Fix",
          });
          expect(await lib.assignments(correction.turn.id)).toEqual(original);
        } finally {
          await handler.close();
        }
      },
    ),
  60_000,
);
