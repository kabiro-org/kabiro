import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { emergencyAdministratorID } from "#auth/policy";
import { personalWorkspaceIdentity } from "#domain/digests";
import type { MCPAssignment } from "#domain/skills-and-mcp";
import { activeRuns } from "../../apps/kabiro/src/agents/active-runs";
import { prepareBuildRun } from "../../apps/kabiro/src/agents/agent/prepare-run";
import {
  projectResearchTools,
  readResearch,
  searchResearch,
} from "../../apps/kabiro/src/agents/orchestrator/research-service";
import { createMCPConnections } from "../../apps/kabiro/src/integrations/mcp/connections";
import {
  createKabiroTicketCommand,
  createKabiroTools,
} from "../../apps/kabiro/src/integrations/mcp/kabiro";
import { createMCPLibrary } from "../../apps/kabiro/src/integrations/mcp/library-service";
import { type MCPSecret, mcpSecretKey } from "../../apps/kabiro/src/integrations/mcp/secrets";
import {
  createMCPSourceEndpoint,
  mcpSourceAlias,
} from "../../apps/kabiro/src/integrations/mcp/sources";
import { ownedMCPAuthorization } from "../fixtures/auth-providers";
import { buildModelID, fixture as changeFixture } from "../fixtures/change-agent-turns";
import {
  admitTestTurn,
  createMemorySecrets,
  createMockMcpToolHandler,
  seedMcpSource,
  seedMember,
  seedProjectGraph,
  seedUser,
  sha,
  uid,
  withOwnedResource,
  withTestDb,
} from "../fixtures/integration-helpers";
import { callKabiroFunction, serverCall } from "../fixtures/server-functions";
import { fixtureValue } from "../fixtures/value";

const must = <T>(v: T | undefined, label = "fixture") => fixtureValue(v, label);
const mcpVal = (res: Awaited<ReturnType<Client["callTool"]>>) => {
  const part = "content" in res ? res.content.find((p) => p.type === "text") : undefined;
  if (part?.type !== "text") throw new Error("Missing MCP text");
  return JSON.parse(part.text);
};

test(
  "orchestrator MCP handles releases, planning mutations, ticket-scoped mode, revocation, and library scopes/CAS/OAuth",
  () =>
    withTestDb(async (database) => {
      const [mgr, author, reader] = [
        await seedUser(database.client, { name: "Mgr", admin: true }),
        await seedUser(database.client, { name: "Author" }),
        await seedUser(database.client, { name: "Reader" }),
      ];
      const { projectId: projectID } = await seedProjectGraph(database.client, {
        existingUserId: mgr,
        projectName: "MCP",
        repositoryUrl: "https://example.invalid/mcp.git",
        membership: false,
      });
      for (const u of [author, reader])
        await seedMember(database.client, projectID, u, {
          role: "product-contributor",
          updatedBy: mgr,
        });

      // 1. Orchestrator tools & ticket-scoped mode.
      const admit = async (ticketId: string | null = null, intent?: "requirements-interview") => {
        const { owner } = await admitTestTurn(database, {
          projectId: projectID,
          userId: author,
          text: "T.",
          modelId: "m",
          ticketId,
          ...(intent && { intent }),
          claimAndDispatch: true,
        });
        return must(owner, "Turn missing");
      };
      const toolsFor = (turn: Awaited<ReturnType<typeof admit>>) =>
        createKabiroTools({
          database,
          turn,
          signal: AbortSignal.timeout(20_000),
          authorize: async () => {
            if (!activeRuns.get(turn.id)) throw new Error("Revoked");
            const [member] =
              await database.client`SELECT 1 FROM kabiro.project_membership WHERE project_id=${projectID} AND user_id=${author}`;
            if (!member) throw new Error("Revoked");
          },
          search: ({ query, source }) => searchResearch(database, projectID, author, query, source),
          read: ({ source, id, offset, expectedVersion }) =>
            readResearch(database, projectID, author, source, id, offset, expectedVersion),
        });
      const runOk = async (
        tools: ReturnType<typeof toolsFor>,
        name: string,
        args: Record<string, unknown> = {},
      ) => {
        const res = await must(
          tools.find((t) => t.name === name),
          name,
        ).run(args);
        expect(res.isError).toBe(false);
        return JSON.parse(res.content);
      };

      const turn = await admit();
      let mcp = toolsFor(turn);
      await database.client`INSERT INTO kabiro.project_release(id,project_id,command_id,version,commit_sha,notes,state,published_at,created_by) VALUES(${uid()},${projectID},${uid()},'1.2.3',${sha("a")},'R','published','2026-11-19T12:00:00Z'::timestamptz,${author})`;
      expect(await runOk(mcp, "readProjectReleases")).toMatchObject({
        lastPublishedVersion: "1.2.3",
      });
      const epic = await runOk(mcp, "createEpic", {
        key: "e1",
        title: "OAuth",
        description: "SSO",
      });
      const ticket = await runOk(mcp, "createTicket", {
        key: "t1",
        title: "Callback",
        description: "OIDC",
        stage: "ideas",
      });
      expect(
        await runOk(mcp, "assignEpic", { key: "a1", ticketId: ticket.id, epicId: epic.id }),
      ).toMatchObject({ epicId: epic.id });
      activeRuns.finish(turn.id);
      await expect(
        mcp.find((t) => t.name === "createTicket")?.run({ key: "after", title: "No" }),
      ).rejects.toThrow("Revoked");

      const scoped = await admit(ticket.id, "requirements-interview");
      mcp = toolsFor(scoped);
      await expect(
        createKabiroTicketCommand(database)(
          scoped.id,
          { key: "x", title: "No" },
          AbortSignal.timeout(5000),
        ),
      ).rejects.toThrow("personal Project chat");

      // 2. MCP library saves, CAS, tool review, grants, disconnect fencing.
      const stored = new Map<string, MCPSecret>();
      let calls = 0;
      const handler = await createMockMcpToolHandler("MCP fixture", {
        withWrite: true,
        respond: (args) => {
          calls++;
          return `Issue ${args["id"]}`;
        },
      });
      const conns = createMCPConnections(
        database,
        createMemorySecrets(stored),
        "https://kabiro.example",
        async (url, init) => handler.fetch(new Request(url, init)),
      );
      const lib = conns.library;
      try {
        const personalContent = {
          name: "Rev",
          description: "Read",
          endpoint: "https://source.example/mcp",
          provider: "custom" as const,
          authentication: "none" as const,
          roles: ["planning" as const],
        };
        const pIn = {
          libraryId: uid(),
          revisionId: uid(),
          expectedRevision: 0,
          scope: "personal" as const,
          content: personalContent,
        };
        await lib.save(pIn, author);
        expect([
          (await lib.view(author)).entries.length,
          (await lib.view(reader)).entries.length,
        ]).toEqual([1, 0]);
        await expect(lib.save({ ...pIn, scope: "system" }, author)).rejects.toThrow("Manager");
        const race = await Promise.allSettled(
          ["A", "B"].map((name) =>
            lib.save(
              {
                ...pIn,
                revisionId: uid(),
                expectedRevision: 1,
                content: { ...personalContent, name },
              },
              author,
            ),
          ),
        );
        expect(race.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);

        const {
          id: libId,
          revisionId: revId,
          full,
        } = await seedMcpSource(database, conns, mgr, {
          scope: "system",
          name: "Shared",
          endpoint: "https://mcp.example/mcp",
          authentication: "bearer",
          token: "secret-bearer-token",
          reviewFirst: false,
        });
        expect([full.state, [...stored.keys()]]).toEqual(["ready", [mcpSecretKey(libId)]]);
        const read = must(full.tools.find((t) => t.name === "read_issue"));
        await lib.review(libId, mgr, [read.name]);
        const asgn: MCPAssignment = {
          connectionId: libId,
          revisionId: revId,
          tools: [read],
          required: true,
        };
        await expect(conns.resolveAssignment(asgn, projectID, author)).rejects.toThrow(
          "not been granted",
        );
        await lib.grant(libId, projectID, mgr, true);
        expect(
          await conns.call(
            asgn,
            "read_issue",
            { id: "42" },
            async () => {},
            new AbortController().signal,
          ),
        ).toEqual({ content: "Issue 42", isError: false });
        await expect(
          conns.call(
            asgn,
            "delete_issue",
            { id: "42" },
            async () => {},
            new AbortController().signal,
          ),
        ).rejects.toThrow("not admitted");
        expect([
          calls,
          JSON.stringify(await lib.view(author, projectID)).includes("secret-bearer-token"),
        ]).toEqual([1, false]);
        await lib.disconnect(libId, mgr);
        expect(stored.size).toBe(0);
        await expect(conns.resolveAssignment(asgn, projectID, author)).rejects.toThrow("Reconnect");

        // 3. OAuth PKCE, session-bound callbacks, refresh rotation, scope safety.
        const [oid, orev] = [uid(), uid()];
        const osec = new Map<string, MCPSecret>();
        let [exchanges, refreshes, expired, broadenScope, challenge, now] = [
          0,
          0,
          false,
          false,
          "",
          Date.now(),
        ];
        const oconns = createMCPConnections(
          database,
          createMemorySecrets(osec),
          "https://kabiro.example",
          async (input, init) => {
            const req = new Request(input, init);
            const { pathname } = new URL(req.url);
            if (pathname.includes("oauth-protected-resource"))
              return Response.json({
                resource: "https://source.example",
                authorization_servers: ["https://auth.source.example"],
              });
            if (pathname.includes("oauth-authorization-server"))
              return Response.json({
                issuer: "https://auth.source.example",
                authorization_endpoint: "https://auth.source.example/authorize",
                token_endpoint: "https://auth.source.example/token",
                registration_endpoint: "https://auth.source.example/register",
                response_types_supported: ["code"],
                grant_types_supported: ["authorization_code", "refresh_token"],
                token_endpoint_auth_methods_supported: ["none"],
                code_challenge_methods_supported: ["S256"],
                authorization_response_iss_parameter_supported: true,
              });
            if (pathname === "/register")
              return Response.json({
                ...((await req.json()) as object),
                client_id: "oauth-client",
              });
            if (pathname === "/token") {
              const body = new URLSearchParams(await req.text());
              if (body.get("grant_type") === "authorization_code") {
                exchanges++;
                expect(
                  createHash("sha256")
                    .update(must(body.get("code_verifier") ?? undefined))
                    .digest("base64url"),
                ).toBe(challenge);
                return Response.json({
                  access_token: "oauth-access",
                  token_type: "Bearer",
                  refresh_token: "oauth-refresh",
                  expires_in: 3600,
                  scope: "read",
                });
              }
              refreshes++;
              expired = false;
              return Response.json({
                access_token: `oauth-access-${refreshes}`,
                token_type: "Bearer",
                refresh_token: `oauth-refresh-${refreshes}`,
                expires_in: 3600,
                scope: broadenScope ? "read write" : "read",
              });
            }
            if (pathname === "/mcp") {
              const expected = refreshes
                ? `Bearer oauth-access-${refreshes}`
                : "Bearer oauth-access";
              if (expired || req.headers.get("authorization") !== expected)
                return new Response(null, {
                  status: 401,
                  headers: {
                    "www-authenticate":
                      'Bearer resource_metadata="https://source.example/.well-known/oauth-protected-resource"',
                  },
                });
              return handler.fetch(req);
            }
            return new Response(null, { status: 404 });
          },
          () => now,
        );
        const conn = () => database.db.transaction((tx) => oconns.library.connectionIn(tx, oid));
        await oconns.library.save(
          {
            libraryId: oid,
            revisionId: orev,
            expectedRevision: 0,
            scope: "personal",
            content: {
              name: "OAuth MCP",
              description: "F",
              endpoint: "https://source.example/mcp",
              provider: "custom",
              authentication: "oauth",
              roles: ["planning"],
            },
          },
          mgr,
        );
        const startFlow = async () => {
          const res = await oconns.connect(oid, mgr, {
            commandId: uid(),
            revisionId: orev,
            expectedVersion: 0,
          });
          const redirect = new URL(must(res.authorizationUrl ?? undefined, "authorizationUrl"));
          challenge = must(redirect.searchParams.get("code_challenge") ?? undefined, "challenge");
          return new URLSearchParams({
            state: must(redirect.searchParams.get("state") ?? undefined, "state"),
            code: "oauth-code",
            iss: "https://auth.source.example",
          });
        };
        const expiredParams = await startFlow();
        await expect(oconns.callback(reader, expiredParams)).rejects.toThrow("another session");
        now += 10 * 60_000 + 1_000;
        await expect(oconns.callback(mgr, expiredParams)).rejects.toThrow("expired");
        const validParams = await startFlow();
        expect([await oconns.callback(mgr, validParams), exchanges]).toEqual([
          { connected: true },
          1,
        ]);
        await expect(oconns.callback(mgr, validParams)).rejects.toThrow();
        const otool = must(
          (await conn()).tools.find((t) => t.name === "read_issue"),
          "tool",
        );
        await oconns.library.review(oid, mgr, [otool.name]);
        const oread = () =>
          oconns.call(
            { connectionId: oid, revisionId: orev, tools: [otool], required: true },
            "read_issue",
            { id: "7" },
            async () => {},
            new AbortController().signal,
          );
        expired = true;
        expect([await oread(), refreshes, (await conn()).state]).toEqual([
          { content: "Issue 7", isError: false },
          1,
          "ready",
        ]);
        expired = true;
        broadenScope = true;
        await expect(oread()).rejects.toThrow();
        expect([refreshes, (await conn()).state]).toEqual([2, "reconnect"]);

        await database.client`DELETE FROM kabiro.project_membership WHERE project_id=${projectID} AND user_id=${author}`;
        await expect(mcp.find((t) => t.name === "readProjectReleases")?.run({})).rejects.toThrow(
          "Revoked",
        );
      } finally {
        activeRuns.clearProject(projectID);
        await handler.close();
      }
    }),
  60_000,
);

test(
  "external MCP PAT scopes, revocation, and unauthenticated 401",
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
          await database.client`INSERT INTO kabiro.workspace(id,project_id,kind,owner_user_id,branch,revision,state,atespace,actor_name,created_by) VALUES(${wsID},${project},'personal',${owner},'main',${sha("a")},'stopped',${`proj-${project.replaceAll("-", "")}`},${`runtime-${wsID.replaceAll("-", "")}`},${owner})`;
          const [workG, readG] = await Promise.all([
            ownedMCPAuthorization(proc.base, cookie),
            ownedMCPAuthorization(proc.base, cookie, false),
          ]);
          const connect = async (token: string) => {
            const client = new Client({ name: "owned-mcp", version: "1.0.0" });
            clients.push(client);
            await client.connect(
              new StreamableHTTPClientTransport(new URL(`${proc.base}/api/mcp`), {
                requestInit: { headers: { authorization: `Bearer ${token}` } },
              }),
            );
            return client;
          };
          const [workC, readC] = await Promise.all([
            connect(workG.accessToken),
            connect(readG.accessToken),
          ]);
          expect(
            (
              await readC.callTool({
                name: "ticket",
                arguments: { action: "create", projectID: project, title: "Blocked" },
              })
            ).isError,
          ).toBe(true);
          expect(
            mcpVal(
              await workC.callTool({
                name: "ticket",
                arguments: { action: "create", projectID: project, title: "Created" },
              }),
            ).ticket.title,
          ).toBe("Created");
          const initBody = '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}';
          expect(
            (
              await fetch(`${proc.base}/api/mcp`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: initBody,
              })
            ).status,
          ).toBe(401);
          expect(
            JSON.stringify(
              await serverCall(
                callKabiroFunction(proc.base, "listAccessTokens", undefined, { cookie }),
              ),
            ),
          ).not.toContain(readG.accessToken);
          await serverCall(
            callKabiroFunction(proc.base, "revokeAccessToken", readG.tokenID, { cookie }),
          );
          expect(
            (
              await fetch(`${proc.base}/api/mcp`, {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  authorization: `Bearer ${readG.accessToken}`,
                },
                body: initBody,
              })
            ).status,
          ).toBe(401);
        } finally {
          for (const c of clients) await c.close();
        }
      },
      { endTimeout: 2 },
    ),
  60_000,
);

test(
  "Build admission freezes MCP source selection across corrections and serves runtime source facade",
  () =>
    withOwnedResource(changeFixture, async (f) => {
      const [mgr] = await f.database.client<
        { id: string }[]
      >`SELECT id FROM auth."user" WHERE administrator_since IS NOT NULL LIMIT 1`;
      if (!mgr) throw new Error("Manager missing");
      const handler = await createMockMcpToolHandler("Source");
      const conns = createMCPConnections(
        f.database,
        {
          configured: false,
          read: async () => undefined,
          put: async () => {
            throw new Error("No");
          },
        },
        "https://kabiro.example",
        async (url, init) => handler.fetch(new Request(url, init)),
      );
      try {
        const lib = conns.library;
        const { id, revisionId: revId } = await seedMcpSource(f.database, conns, mgr.id, {
          scope: "system",
          name: "Frozen",
          roles: ["build"],
        });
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
        await lib.grant(id, f.projectID, mgr.id, true);
        await choice("required", 0);
        const buildOpts = {
          model: buildModelID,
          mcpBinding: {
            admitMcpIn: (
              db: typeof f.database,
              tx: Parameters<ReturnType<typeof createMCPLibrary>["admitIn"]>[0],
              tid: string,
              pid: string,
              u: string,
              r: "planning" | "build",
              p: boolean,
            ) => createMCPLibrary(db).admitIn(tx, tid, pid, u, r, p),
          },
        };
        const first = await prepareBuildRun(
          f.database,
          f.changeID,
          f.userID,
          { kind: "change-start", commandId: uid() },
          buildOpts,
        );
        first.run.attemptId = f.attemptID;
        activeRuns.start(first.run);
        const original = await lib.assignments(first.run.id);
        expect(original.map((s) => s.connectionId)).toEqual([id]);
        const facade = createMCPSourceEndpoint(
          f.database,
          conns,
          {
            authorizeRuntime: async (a, t, auth) =>
              a === f.attemptID &&
              t === first.run.id &&
              auth === "Bearer cap" &&
              activeRuns.get(first.run.id)
                ? {
                    session: {
                      id: uid(),
                      ordinal: 1,
                      turnID: first.run.id,
                      changeID: f.changeID,
                      attemptID: f.attemptID,
                      generation: 1,
                      agentSessionID: f.sessionID,
                      ownerID: f.userID,
                      state: "active" as const,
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
          first.run.id,
        );
        expect([resp.status, (await resp.text()).includes("Owned read")]).toEqual([200, true]);
        // Disabling the source does not mutate the live run's frozen MCP assignments.
        await choice("disable", 1);
        expect(await lib.assignments(first.run.id)).toEqual(original);
        activeRuns.finish(first.run.id);
        // Subsequent turns resolve the updated choices.
        const correction = await prepareBuildRun(
          f.database,
          f.changeID,
          f.userID,
          { kind: "change-prompt", commandId: uid(), text: "Fix" },
          buildOpts,
        );
        expect(Object.keys(correction.run.admittedMcp)).toEqual([]);
      } finally {
        await handler.close();
      }
    }),
  60_000,
);
