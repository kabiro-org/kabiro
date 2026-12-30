import { expect, spyOn, test } from "bun:test";
import * as dns from "node:dns/promises";
import { EventEmitter } from "node:events";
import type { ClientRequest, IncomingMessage } from "node:http";
import * as https from "node:https";
import { PassThrough } from "node:stream";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { emergencyAdministratorID } from "#auth/policy";
import { personalWorkspaceIdentity } from "#domain/digests";
import { runtimeKabiroMcpToken } from "#domain/runtime";
import { recommendedMCPs } from "#domain/skills-and-mcp";
import { activeRuns } from "../../apps/kabiro/src/agents/active-runs";
import { createKabiroTools } from "../../apps/kabiro/src/agents/orchestrator/tools";
import { createSkillController } from "../../apps/kabiro/src/agents/skills/controller";
import * as mcpConnections from "../../apps/kabiro/src/integrations/mcp/controller";
import { createMCPController } from "../../apps/kabiro/src/integrations/mcp/controller";
import { createExternalKabiroMCP } from "../../apps/kabiro/src/integrations/mcp/external";
import {
  confinedMCPURL,
  proxyRuntimeMCP,
  runtimeMCPAuthority,
  validRuntimeMCPCall,
  validRuntimeMCPRequest,
} from "../../apps/kabiro/src/integrations/mcp/runtime";
import {
  admitTestTurn,
  seedMember,
  seedProjectGraph,
  seedTicket,
  seedTicketWorkspace,
  seedUser,
  sha,
  uid,
  withTestDb,
} from "../fixtures/integration-helpers";
import { callRpc, unwrapRpc } from "../fixtures/rpc";
import { fixtureValue } from "../fixtures/value";

test.each(["system", "project", "personal"] as const)(
  "lean MCP CRUD and secret isolation in %s scope",
  (scope) =>
    withTestDb(async (database) => {
      const owner = await seedUser(database.client, { name: "MCP Owner", admin: true });
      const outsider = await seedUser(database.client, { name: "MCP Outsider" });
      const { projectId } = await seedProjectGraph(database.client, { existingUserId: owner });
      const stored = new Map<string, { secret: string }>();
      const secrets = {
        read: async (key: string) => stored.get(key),
        create: async (key: string, value: { secret: string }) => {
          stored.set(key, value);
        },
        delete: async (key: string) => {
          stored.delete(key);
        },
      };
      const controller = createMCPController(database, secrets);
      const libraryId = uid();
      const content = { ...must(recommendedMCPs[0]), endpoint: "https://example.com/mcp" };
      const input = { libraryId, scope, projectId, content };
      await expect(
        controller.save(owner, { ...input, libraryId: "faca0001-0000-4000-8000-000000000001" }),
      ).rejects.toThrow("built-in Skill");
      await controller.save(owner, { ...input, secret: "never-in-a-view" });
      await controller.save(owner, input);
      const view = await controller.list(owner, projectId);
      expect(view.entries.find((e) => e.id === libraryId)?.hasSecret).toBe(true);
      expect(JSON.stringify(view)).not.toContain("never-in-a-view");
      expect(JSON.stringify(view)).not.toContain("secretKey");
      expect(
        (await createSkillController(database).view(owner, projectId)).entries.some(
          (e) => e.id === libraryId,
        ),
      ).toBe(false);
      await expect(controller.save(outsider, input)).rejects.toThrow();
      await controller.choose(owner, {
        libraryId,
        scope: "system" === scope ? "system" : "personal",
        projectId,
        role: "build",
        state: "enable",
      });
      const assigned = await controller.resolveAssignment("build", database.db, {
        projectID: projectId,
        userID: owner,
        personal: true,
      });
      expect(assigned.find((e) => e.id === libraryId)?.headers).toEqual({
        Authorization: "Bearer never-in-a-view",
      });
      await controller.choose(owner, {
        libraryId,
        scope: "system" === scope ? "system" : "personal",
        projectId,
        role: "build",
        state: "disable",
      });
      expect(
        await controller.resolveAssignment("build", database.db, {
          projectID: projectId,
          userID: owner,
        }),
      ).toEqual([]);
      await controller.save(owner, { ...input, secret: null });
      expect(
        (await controller.list(owner, projectId)).entries.find((e) => e.id === libraryId)
          ?.hasSecret,
      ).toBe(false);
      await controller.remove(owner, libraryId, projectId);
      expect((await controller.list(owner, projectId)).entries).toEqual([]);
    }),
  60000,
);

test.each(["missing", "wrong", "other-workspace", "browser", "valid"] as const)(
  "workspace MCP authentication rejects %s",
  (kind) => {
    const id = uid();
    const secret = "workspace-runtime-signing-secret";
    const token = runtimeKabiroMcpToken(secret, kind === "other-workspace" ? uid() : id);
    const headers = new Headers();
    if (kind !== "missing")
      headers.set("Authorization", `Bearer ${kind === "wrong" ? "wrong" : token}`);
    if (kind === "browser") headers.set("Origin", "https://kabiro.example");
    expect(
      validRuntimeMCPRequest(
        new Request(`https://kabiro.example/internal/kabiro-mcp/${id}`, { headers }),
        secret,
        id,
      ),
    ).toBe(kind === "valid");
  },
);

test(
  "runtime MCP authority remains bound to concurrent Plan and Build sessions",
  () =>
    withTestDb(async (database) => {
      const owner = await seedUser(database.client, { name: "MCP Coder" });
      const { projectId } = await seedProjectGraph(database.client, { existingUserId: owner });
      const workspaceID = uid();
      await database.client`INSERT INTO kabiro.workspace(id,project_id,kind,owner_user_id,branch,revision,atespace,actor_name,actor_uid,created_by) VALUES(${workspaceID},${projectId},'personal',${owner},'main',${sha("a")},'mcp-test','mcp-test',${uid()},${owner})`;
      for (const mode of ["plan", "build"] as const) {
        const admission = {
          id: uid(),
          commandId: uid(),
          kind: "build",
          mode,
          userId: owner,
          modelId: "model",
          skillRevisionIds: [],
        };
        await database.client`INSERT INTO kabiro.workspace_coding_session(id,workspace_id,opencode_session_id,admission) VALUES(${uid()},${workspaceID},${`ses_${mode}`},${database.client.json(admission)})`;
      }
      expect(await runtimeMCPAuthority(database, workspaceID, "ses_plan")).toMatchObject({
        userID: owner,
        projectID: projectId,
        plan: true,
      });
      expect(await runtimeMCPAuthority(database, workspaceID, "ses_build")).toMatchObject({
        userID: owner,
        projectID: projectId,
        plan: false,
      });
      expect(await runtimeMCPAuthority(database, workspaceID, "ses_unknown")).toBeNull();
      const secret = "runtime-mcp-test-signing-secret";
      const request = new Request(
        `https://kabiro.example/internal/mcp-proxy/${workspaceID}/${uid()}`,
        {
          method: "POST",
          body: JSON.stringify({
            method: "tools/call",
            params: { name: "read", _meta: { "ai.opencode/sessionID": "ses_plan" } },
          }),
          headers: {
            Authorization: `Bearer ${runtimeKabiroMcpToken(secret, workspaceID)}`,
          },
        },
      );
      expect((await proxyRuntimeMCP(request, database, secret, workspaceID, uid())).status).toBe(
        403,
      );
      const libraryId = uid();
      const controller = createMCPController(database, {
        read: async () => ({ secret: "external-secret" }),
        create: async () => {},
        delete: async () => {},
      });
      await controller.save(owner, {
        libraryId,
        scope: "personal",
        projectId,
        content: { ...must(recommendedMCPs[0]), endpoint: "https://example.com/mcp" },
        secret: "external-secret",
      });
      await controller.choose(owner, {
        libraryId,
        scope: "personal",
        projectId,
        role: "build",
        state: "enable",
      });
      const forward = spyOn(mcpConnections, "mcpFetch").mockImplementation(
        async (_endpoint, init) => {
          const headers = new Headers(init?.headers);
          expect(headers.get("authorization")).toBe("Bearer external-secret");
          expect(headers.get("cookie")).toBeNull();
          expect(headers.get("x-forwarded-host")).toBeNull();
          return Response.json({ jsonrpc: "2.0", id: 1, result: { tools: [] } });
        },
      );
      try {
        const proxyRequest = new Request(
          `https://kabiro.example/internal/mcp-proxy/${workspaceID}/${libraryId}`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${runtimeKabiroMcpToken(secret, workspaceID)}`,
              Cookie: "human-cookie",
              "x-forwarded-host": "injected.invalid",
            },
            body: JSON.stringify({
              method: "tools/call",
              params: { name: "read", _meta: { "ai.opencode/sessionID": "ses_build" } },
            }),
          },
        );
        const response = await proxyRuntimeMCP(
          proxyRequest,
          database,
          secret,
          workspaceID,
          libraryId,
          controller,
        );
        expect(response.status).toBe(200);
        expect(await response.text()).not.toContain("external-secret");
        expect(forward).toHaveBeenCalledTimes(1);
        for (const remotePath of ["/admin/delete", "/mcp/../admin", "/messages"]) {
          const url = new URL(proxyRequest.url);
          url.searchParams.set("remotePath", remotePath);
          const denied = new Request(url, { headers: proxyRequest.headers });
          expect(
            (await proxyRuntimeMCP(denied, database, secret, workspaceID, libraryId, controller))
              .status,
          ).toBe(403);
        }
        expect(forward).toHaveBeenCalledTimes(1);
        forward.mockImplementationOnce(
          async () =>
            new Response("event: endpoint\ndata: /messages?session=abc\n\n", {
              headers: { "content-type": "text/event-stream" },
            }),
        );
        const stream = await proxyRuntimeMCP(
          new Request(proxyRequest.url, { headers: proxyRequest.headers }),
          database,
          secret,
          workspaceID,
          libraryId,
          controller,
        );
        const body = await stream.text();
        const messageURL = must(body.match(/data: (.+)/)?.[1]);
        expect(new URL(messageURL).searchParams.get("transport")).toMatch(/^[0-9a-f]{64}$/);
        const message = await proxyRuntimeMCP(
          new Request(messageURL, { headers: proxyRequest.headers }),
          database,
          secret,
          workspaceID,
          libraryId,
          controller,
        );
        expect(message.status).toBe(200);
        expect(forward.mock.calls.at(-1)?.[0]).toBe("https://example.com/messages?session=abc");
      } finally {
        forward.mockRestore();
      }
      await database.client`UPDATE kabiro.workspace_coding_session SET admission = NULL WHERE workspace_id=${workspaceID} AND admission->>'mode'='build'`;
      const resolve = spyOn(controller, "resolveAssignment");
      const blockedForward = spyOn(mcpConnections, "mcpFetch");
      try {
        for (const method of ["GET", "POST", "DELETE"]) {
          const planRequest = new Request(
            `https://kabiro.example/internal/mcp-proxy/${workspaceID}/${libraryId}`,
            {
              method,
              headers: { Authorization: `Bearer ${runtimeKabiroMcpToken(secret, workspaceID)}` },
              ...(method === "POST" ? { body: JSON.stringify({ method: "initialize" }) } : {}),
            },
          );
          expect(
            (
              await proxyRuntimeMCP(
                planRequest,
                database,
                secret,
                workspaceID,
                libraryId,
                controller,
              )
            ).status,
          ).toBe(403);
        }
        expect(resolve).not.toHaveBeenCalled();
        expect(blockedForward).not.toHaveBeenCalled();
      } finally {
        resolve.mockRestore();
        blockedForward.mockRestore();
      }
    }),
  60000,
);

const must = <T>(v: T | undefined, label = "fixture") => fixtureValue(v, label);
test.each([
  ["/api/mcp", false, true],
  ["/api/mcp?session=1", false, true],
  ["/admin/delete", false, false],
  ["/api/messages", false, false],
  ["/api/messages?session=1", true, true],
  ["/admin/delete", true, false],
  ["/api/../admin", true, false],
  ["/api/%2e%2e/admin", true, false],
  ["/api/%252e%252e/admin", true, false],
  ["https://other.example/api/mcp", true, false],
  ["/api\\messages", true, false],
] as const)("MCP confines path %s (SSE=%s)", (path, sse, allowed) => {
  const run = () => confinedMCPURL("https://example.com/api/mcp", path, sse);
  if (allowed) expect(run().origin).toBe("https://example.com");
  else expect(run).toThrow();
});

test.each(["2606:4700:4700::1111", "::1", "fc00::1", "fe80::1"])(
  "MCP IPv6 literals are unbracketed and public-only: %s",
  async (address) => {
    const lookup = spyOn(dns, "lookup");
    let pinned = "";
    const request = spyOn(https, "request").mockImplementation(((...args: unknown[]) => {
      const options = args[1] as {
        lookup: (
          host: string,
          opts: { all: boolean },
          callback: (err: unknown, values: Array<{ address: string }>) => void,
        ) => void;
      };
      options.lookup(address, { all: true }, (_err, values) => {
        pinned = values[0]?.address ?? "";
      });
      const response = Object.assign(new PassThrough(), {
        statusCode: 200,
        headers: { "content-type": "application/json" },
      });
      const callback = args[2] as (response: IncomingMessage) => void;
      return Object.assign(new EventEmitter(), {
        end: () => {
          callback(response as unknown as IncomingMessage);
          response.end("{}");
        },
      }) as unknown as ClientRequest;
    }) as typeof https.request);
    try {
      if (address === "2606:4700:4700::1111") {
        const response = await mcpConnections.mcpFetch(`https://[${address}]/mcp`);
        expect(await response.text()).toBe("{}");
        expect(pinned).toBe(address);
        expect(request).toHaveBeenCalledTimes(1);
      } else {
        await expect(mcpConnections.mcpFetch(`https://[${address}]/mcp`)).rejects.toThrow();
        expect(request).not.toHaveBeenCalled();
      }
      expect(lookup).not.toHaveBeenCalled();
    } finally {
      lookup.mockRestore();
      request.mockRestore();
    }
  },
);

test.each(["planning", "build"] as const)(
  "MCP admits at most eight servers before reading secrets: %s",
  (role) =>
    withTestDb(async (database) => {
      const owner = await seedUser(database.client, { name: "MCP Cap" });
      const { projectId } = await seedProjectGraph(database.client, { existingUserId: owner });
      for (let index = 0; index < 10; index++) {
        const id = uid();
        const content = {
          ...must(recommendedMCPs[0]),
          key: `server-${index}`,
          endpoint: "https://example.com/mcp",
          secretKey: `mcp/${id}/secret`,
        };
        await database.client`INSERT INTO kabiro.library_item(id,kind,scope,owner_id,latest_revision,current_content) VALUES(${id},'mcp','personal',${owner},1,${database.client.json(content)})`;
        await database.client`INSERT INTO kabiro.library_choice(id,item_id,scope,project_id,user_id,role,state) VALUES(${uid()},${id},'personal',${projectId},${owner},${role},'enable')`;
      }
      let reads = 0;
      const controller = createMCPController(database, {
        read: async () => {
          reads++;
          return { secret: "secret" };
        },
        create: async () => {},
        delete: async () => {},
      });
      expect(
        await controller.resolveAssignment(role, database.db, {
          projectID: projectId,
          userID: owner,
        }),
      ).toHaveLength(8);
      expect(reads).toBe(8);
      const view = await controller.list(owner, projectId);
      await expect(
        controller.choose(owner, {
          libraryId: must(view.entries[0]).id,
          scope: "personal",
          projectId,
          role,
          state: "enable",
        }),
      ).rejects.toThrow("At most 8");
    }),
  60000,
);
test.each([undefined, "", " ", "ses_plan"])(
  "MCP tool call metadata validates %j",
  async (sessionID) => {
    const request = new Request("https://kabiro.example/internal/kabiro-mcp/workspace", {
      method: "POST",
      body: JSON.stringify({
        method: "tools/call",
        params: { name: "read", _meta: { "ai.opencode/sessionID": sessionID } },
      }),
    });
    expect(await validRuntimeMCPCall(request)).toBe(sessionID === "ses_plan");
  },
);
test.each([
  [JSON.stringify([{ jsonrpc: "2.0", method: "tools/call", params: {} }]), 403],
  [JSON.stringify({ method: "initialize", padding: "x".repeat(256 << 10) }), 413],
] as const)("runtime proxy rejects invalid bounded body (%s)", async (body, status) => {
  const workspaceID = uid();
  const secret = "runtime-mcp-body-test";
  const request = new Request(`https://kabiro.example/internal/mcp-proxy/${workspaceID}/${uid()}`, {
    method: "POST",
    body,
    headers: { authorization: `Bearer ${runtimeKabiroMcpToken(secret, workspaceID)}` },
  });
  expect(
    (await proxyRuntimeMCP(request, {} as never, secret, workspaceID, uid(), {} as never)).status,
  ).toBe(status);
  expect(await validRuntimeMCPCall(new Request(request.url, { method: "POST", body }))).toBe(false);
});
const mcpVal = (res: Awaited<ReturnType<Client["callTool"]>>) => {
  const part = "content" in res ? res.content.find((p) => p.type === "text") : undefined;
  if (part?.type !== "text") throw new Error("Missing MCP text");
  return JSON.parse(part.text);
};
test(
  "runtime MCP workspace operations cannot escape the admitted Ticket workspace",
  () =>
    withTestDb(async (database) => {
      const f = await seedTicketWorkspace(database);
      const foreignTicket = await seedTicket(database.client, f.projectID, f.userID);
      const handler = createExternalKabiroMCP(
        {
          database,
          kabiroOrigin: "https://kabiro.example",
          kabiroAuth: {} as never,
          runtimeController: {} as never,
          runtimeHub: {} as never,
        },
        {
          userID: f.userID,
          projectID: f.projectID,
          workspaceID: f.attemptID,
          scopes: ["kabiro:read", "kabiro:work"],
        },
      );
      for (const args of [
        { action: "open", projectID: f.projectID },
        { action: "open", changeID: foreignTicket },
        { action: "start", projectID: f.projectID },
        { action: "resume", projectID: f.projectID },
        { action: "pause", workspaceID: uid() },
        { action: "ssh", workspaceID: uid() },
      ]) {
        const response = await handler(
          new Request("https://kabiro.example/internal/kabiro-mcp", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: { name: "workspace", arguments: args },
            }),
          }),
        );
        const text = await response.text();
        const value = JSON.parse(
          text.startsWith("event:")
            ? (text
                .split("\n")
                .find((line) => line.startsWith("data:"))
                ?.slice(5)
                .trim() ?? "{}")
            : text,
        );
        expect(value.result?.isError).toBe(true);
        expect(JSON.parse(value.result.content[0].text)).toMatchObject({
          error: { code: "forbidden" },
        });
      }
    }),
  60_000,
);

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
          await database.client`INSERT INTO kabiro.workspace(id,project_id,kind,owner_user_id,branch,revision,atespace,actor_name,created_by) VALUES(${wsID},${project},'personal',${owner},'main',${sha("a")},${`proj-${project.replaceAll("-", "")}`},${`runtime-${wsID.replaceAll("-", "")}`},${owner})`;
          const mintAuth = async (work: boolean) => {
            const created = await unwrapRpc(
              callRpc(
                proc.base,
                "createAccessToken",
                {
                  name: "Owned MCP proof",
                  scopes: work ? ["kabiro:read", "kabiro:work"] : ["kabiro:read"],
                },
                { cookie },
              ),
            );
            return { tokenID: created.id, accessToken: created.token };
          };
          const [workG, readG] = await Promise.all([mintAuth(true), mintAuth(false)]);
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
