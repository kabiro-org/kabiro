import { expect, test } from "bun:test";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { kabiroMCPResource } from "#auth/mcp-registration";
import { createKabiroAuth } from "#auth/server";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import type { AgentTurnRecord } from "../../apps/kabiro/src/agents/agent/turn-record";
import {
  projectResearchTools,
  readResearch,
  searchResearch,
} from "../../apps/kabiro/src/agents/orchestrator/research-service";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/turn-authority/api";
import { createMCPConnections } from "../../apps/kabiro/src/integrations/mcp/connections";
import { normalizeMCPTools } from "../../apps/kabiro/src/integrations/mcp/controller-library";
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
import { buildModelID, fixture as changeFixture } from "../fixtures/change-agent-turns";
import {
  admitTestTurn,
  seedProjectGraph,
  signInCookie,
  uid,
  withEnv,
  withOwnedResource,
  withTestDb,
} from "../fixtures/integration-helpers";

type ConnectedMcp = Awaited<ReturnType<typeof connectKabiroMCP>>;
type McpTool = ConnectedMcp["tools"][number];

const toolOf = (mcp: ConnectedMcp, name: string): McpTool => {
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
        const run = <T = Record<string, unknown>>(
          name: string,
          args: Record<string, unknown> = {},
        ) => runOk<T>(mcp, name, args);
        expect(mcp.tools.map((t) => t.name).join(",")).toBe(
          "searchProject,readProject,readWorkerStatus,readProjectReleases,createTicket,createEpic,assignEpic,updateTicket,openView",
        );
        await database.client`INSERT INTO kabiro.project_release(id,project_id,command_id,version,commit_sha,notes,state,published_at,created_by) VALUES(${uid()},${projectID},${uid()},'1.2.3',${"a".repeat(40)},'R','published','2026-11-19T12:00:00Z'::timestamptz,${userID})`;
        expect(await run("readProjectReleases")).toMatchObject({
          lastPublishedVersion: "1.2.3",
          suggestions: { patch: "1.2.4", minor: "1.3.0", major: "2.0.0" },
        });

        const epic = await run<{ id: string }>("createEpic", {
          key: "e1",
          title: "OAuth",
          description: "SSO",
        });
        const ticket = await run<{ id: string }>("createTicket", {
          key: "t1",
          title: "Callback",
          description: "OIDC",
          stage: "ideas",
        });
        expect(
          await run("assignEpic", { key: "a1", ticketId: ticket.id, epicId: epic.id }),
        ).toMatchObject({ epicId: epic.id });
        expect(
          await run("updateTicket", {
            key: "u1",
            ticketId: ticket.id,
            title: "OIDC",
            stage: "requirements",
          }),
        ).toMatchObject({ state: "ready" });
        expect(await run("openView", { key: "o1", target: "epic", id: epic.id })).toEqual({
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
  "native MCP OAuth PKCE registration and active SSO session policy",
  () =>
    withTestDb(
      async (database, proc) => {
        let server: ReturnType<typeof Bun.serve> | undefined;
        try {
          await withEnv({ KABIRO_BASE_URL: proc.base }, async () => {
            const local = createKabiroAuth(database);
            await local.bootstrap();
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
            let handler = local.auth.handler;
            server = Bun.serve({
              hostname: "127.0.0.1",
              port: Number(new URL(proc.base).port),
              fetch: (req) => handler(req),
            });
            const cb = "http://127.0.0.1:39998/callback";
            const post = (p: string, b: unknown) =>
              fetch(`${proc.base}${p}`, {
                method: "POST",
                headers: {
                  "content-type":
                    typeof b === "string"
                      ? "application/x-www-form-urlencoded"
                      : "application/json",
                },
                body: typeof b === "string" ? b : JSON.stringify(b),
              });
            const reg = await post("/api/auth/mcp/register", {
              client_name: "Owned",
              redirect_uris: [cb],
              token_endpoint_auth_method: "none",
            });
            expect(reg.status).toBe(201);
            const clientID = ((await reg.json()) as { client_id: string }).client_id;
            expect(
              (
                await post("/api/auth/mcp/register", {
                  redirect_uris: ["http://169.254.169.254/cb"],
                  token_endpoint_auth_method: "none",
                })
              ).status,
            ).toBe(400);

            const dev = await local.createManagedUser({
              name: "SSO Dev",
              email: `${uid()}@company.test`,
              password: "owned-sso-dev-password",
            });
            if (!dev) throw new Error("User missing");
            await seedProjectGraph(database.client, {
              existingUserId: dev.id,
              projectName: "Owned SSO MCP",
              membership: { role: "developer", manageProject: false },
            });
            const cookie = await signInCookie(proc.base, dev.email, "owned-sso-dev-password");
            const sess = await local.session(new Request(proc.base, { headers: { cookie } }));
            if (!sess) throw new Error("Session missing");
            const [verifier, resource] = [uid() + uid(), kabiroMCPResource(proc.base)];
            const qs = new URLSearchParams({
              client_id: clientID,
              response_type: "code",
              redirect_uri: cb,
              scope: "kabiro:read kabiro:work offline_access",
              resource,
              state: uid(),
              code_challenge_method: "S256",
              code_challenge: new Bun.CryptoHasher("sha256").update(verifier).digest("base64url"),
            });
            const loc =
              (
                await fetch(`${proc.base}/api/auth/oauth2/authorize?${qs}`, {
                  headers: { cookie },
                  redirect: "manual",
                })
              ).headers.get("location") ?? "";
            const consent = await local.mcpConsent(
              new Request(proc.base, { headers: { cookie } }),
              new URL(loc, proc.base).search.slice(1),
              true,
              true,
            );
            const tokRes = await post(
              "/api/auth/oauth2/token",
              new URLSearchParams({
                grant_type: "authorization_code",
                client_id: clientID,
                code: new URL(consent.url).searchParams.get("code") ?? "",
                code_verifier: verifier,
                redirect_uri: cb,
                resource,
              }).toString(),
            );
            const { access_token: token } = (await tokRes.json()) as { access_token: string };
            handler = sso.auth.handler;

            for (const [method, age, allowed] of [
              ["password", 0, false],
              ["sso", 25, false],
              ["sso", 1, true],
            ] as const) {
              await database.client`UPDATE auth.session SET login_method=${method}, authenticated_at=now()-(${age}*interval '1 hour'), expires_at=now()+interval '1 day' WHERE id=${sess.session.id}`;
              const req = new Request(resource, { headers: { authorization: `Bearer ${token}` } });
              if (allowed)
                expect(await sso.mcpSession(req)).toMatchObject({ userID: sess.user.id });
              else await expect(sso.mcpSession(req)).rejects.toThrow("revoked");
            }
          });
        } finally {
          await server?.stop(true);
        }
      },
      { endTimeout: 2 },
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
          await lib.review(id, mgr.id, conn.version, [{ name: tool.name, digest: tool.digest }]);
          await lib.grant(id, f.projectID, mgr.id, true, conn.version + 1);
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
          const session = {
            id: uid(),
            ordinal: 1,
            turnID: owner.id,
            changeID: f.changeID,
            attemptID: f.attemptID,
            generation: 1,
            agentSessionID: f.sessionID,
            ownerID: f.userID,
            state: "intended" as const,
          };
          const facade = createMCPSourceEndpoint(
            f.database,
            conns,
            {
              authorizeRuntime: async (a, t, auth) =>
                a === f.attemptID &&
                t === owner.id &&
                auth === "Bearer cap" &&
                (await turns.validateExecution(owner.id, ownerToken))
                  ? { ownerToken, session }
                  : null,
            },
            projectResearchTools,
          );
          const rpc = {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: mcpSourceAlias(id, "read"), arguments: {} },
          };
          const resp = await facade(
            new Request("https://kabiro.example/internal/source-proof", {
              method: "POST",
              headers: {
                authorization: "Bearer cap",
                "content-type": "application/json",
                accept: "application/json, text/event-stream",
              },
              body: JSON.stringify(rpc),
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
