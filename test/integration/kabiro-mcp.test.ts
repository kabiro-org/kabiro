import { expect, test } from "bun:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { emergencyAdministratorID } from "#auth/policy";
import { personalWorkspaceIdentity } from "#domain/digests";
import { activeRuns } from "../../apps/kabiro/src/agents/active-runs";
import { createKabiroTools } from "../../apps/kabiro/src/agents/orchestrator/tools";
import { ownedMCPAuthorization } from "../fixtures/auth-providers";
import {
  admitTestTurn,
  seedMember,
  seedProjectGraph,
  seedUser,
  sha,
  uid,
  withTestDb,
} from "../fixtures/integration-helpers";
import { callRpc, unwrapRpc } from "../fixtures/rpc";
import { fixtureValue } from "../fixtures/value";

const must = <T>(v: T | undefined, label = "fixture") => fixtureValue(v, label);
const mcpVal = (res: Awaited<ReturnType<Client["callTool"]>>) => {
  const part = "content" in res ? res.content.find((p) => p.type === "text") : undefined;
  if (part?.type !== "text") throw new Error("Missing MCP text");
  return JSON.parse(part.text);
};

test(
  "orchestrator tools handle releases, planning mutations, ticket-scoped mode, and revocation",
  () =>
    withTestDb(async (database) => {
      const [mgr, author] = [
        await seedUser(database.client, { name: "Mgr", admin: true }),
        await seedUser(database.client, { name: "Author" }),
      ];
      const { projectId: projectID } = await seedProjectGraph(database.client, {
        existingUserId: mgr,
        projectName: "MCP",
        repositoryUrl: "https://example.invalid/mcp.git",
        membership: false,
      });
      await seedMember(database.client, projectID, author, {
        role: "product-contributor",
        updatedBy: mgr,
      });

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
        });
      const runOk = async (
        tools: ReturnType<typeof toolsFor>,
        name: string,
        args: Record<string, unknown> = {},
      ) => must(tools[name], name).execute(args) as Promise<Record<string, unknown>>;

      try {
        const turn = await admit();
        let mcp = toolsFor(turn);
        await database.client`INSERT INTO kabiro.project_release(id,project_id,version,commit_sha,notes,state,published_at,created_by) VALUES(${uid()},${projectID},'1.2.3',${sha("a")},'R','published','2026-11-19T12:00:00Z'::timestamptz,${author})`;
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
          await runOk(mcp, "assignEpic", { key: "a1", ticketId: ticket["id"], epicId: epic["id"] }),
        ).toMatchObject({ epicId: epic["id"] });
        activeRuns.finish(turn.id);
        await expect(mcp["createTicket"]?.execute({ key: "after", title: "No" })).rejects.toThrow(
          "Revoked",
        );

        const scoped = await admit(ticket["id"] as string, "requirements-interview");
        mcp = toolsFor(scoped);
        expect(mcp["createTicket"]).toBeUndefined();
        expect(mcp["readProjectReleases"]).toBeDefined();

        await database.client`DELETE FROM kabiro.project_membership WHERE project_id=${projectID} AND user_id=${author}`;
        await expect(mcp["readProjectReleases"]?.execute({})).rejects.toThrow("Revoked");
      } finally {
        activeRuns.clearProject(projectID);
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
          const { tools } = await readC.listTools();
          const ticketTool = tools.find((t) => t.name === "ticket");
          expect(ticketTool?.inputSchema).toMatchObject({ type: "object" });
          expect("oneOf" in (ticketTool?.inputSchema ?? {})).toBe(false);
          expect(
            (
              ticketTool?.inputSchema?.properties as Record<string, { enum?: string[] }> | undefined
            )?.["action"]?.enum,
          ).toContain("saveRequirements");
          const invalidCall = await readC.callTool({
            name: "ticket",
            arguments: { action: "get" },
          });
          expect(invalidCall.isError).toBe(true);
          expect(mcpVal(invalidCall)).toMatchObject({ error: { code: "invalid" } });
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
              await unwrapRpc(callRpc(proc.base, "listAccessTokens", undefined, { cookie })),
            ),
          ).not.toContain(readG.accessToken);
          await unwrapRpc(callRpc(proc.base, "revokeAccessToken", readG.tokenID, { cookie }));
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
