import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { MCPAssignment } from "#domain/skills-and-mcp";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/agent/turn-store";
import { createMCPConnections } from "../../apps/kabiro/src/integrations/mcp/connections";
import {
  decodeMCPTools,
  mcpDigest,
} from "../../apps/kabiro/src/integrations/mcp/controller-library";
import { createMCPLibrary } from "../../apps/kabiro/src/integrations/mcp/library-service";
import type { MCPSecret } from "../../apps/kabiro/src/integrations/mcp/secrets";
import { seedProjectGraph, withOwnedResource } from "../fixtures/integration-helpers";
import { kabiroProcess } from "../fixtures/kabiro-process";
import { fixtureValue } from "../fixtures/value";

const must = <T>(v: T | undefined, label = "fixture") => fixtureValue(v, label);
type Db = ReturnType<Awaited<ReturnType<typeof kabiroProcess>>["connect"]>;

async function withMcpDb<T>(run: (db: Db) => Promise<T>) {
  return withOwnedResource(kabiroProcess, async (f) => {
    const db = f.connect();
    try {
      return await run(db);
    } finally {
      await db.client.end();
    }
  });
}

async function addUser(db: Db, admin = false, domain = "mcp.test") {
  const id = crypto.randomUUID();
  await db.client`INSERT INTO auth."user"(id,name,email,email_verified) VALUES(${id},'MCP user',${`${id}@${domain}`},true)`;
  if (admin)
    await db.client`UPDATE kabiro.account_access SET administrator_since=COALESCE(administrator_since,now()) WHERE user_id=${id}`;
  return id;
}

async function addProject(db: Db, prefix: string, owner: string) {
  const id = crypto.randomUUID();
  await seedProjectGraph(db.client, {
    existingUserId: owner,
    projectId: id,
    projectSlug: `${prefix}-${id}`,
    projectName: "MCP Project",
    repositoryUrl: "https://example.invalid/owned.git",
    membership: false,
  });
  return id;
}

const makeReadToolHandler = (name: string, responseText: string, onCall?: () => void) =>
  createMcpHandler(() => {
    const server = new McpServer({ name, version: "1" });
    server.registerTool(
      "read",
      { inputSchema: z.object({}), annotations: { readOnlyHint: true } },
      async () => {
        onCall?.();
        return { content: [{ type: "text", text: responseText }] };
      },
    );
    return server;
  });

describe("mcp library", () => {
  test("MCP saves enforce digests, scoping, HTTPS and concurrent revision fencing", async () => {
    await withMcpDb(async (db) => {
      const lib = createMCPLibrary(db);
      const author = await addUser(db);
      const other = await addUser(db);
      const content = {
        name: "Revision source",
        description: "Read issues",
        endpoint: "https://source.example/mcp",
        provider: "custom",
        authentication: "none",
        roles: ["planning"],
      };
      const input = {
        libraryId: crypto.randomUUID(),
        revisionId: crypto.randomUUID(),
        expectedRevision: 0,
        scope: "personal",
        content,
      };
      await lib.save(input, author);
      expect((await lib.view(author)).entries).toHaveLength(1);
      expect((await lib.view(other)).entries).toHaveLength(0);
      await expect(lib.save({ ...input, scope: "system" }, author)).rejects.toThrow("Manager");
      await expect(
        lib.save(
          {
            ...input,
            revisionId: crypto.randomUUID(),
            content: { ...content, endpoint: "http://unsafe.example" },
          },
          author,
        ),
      ).rejects.toThrow();

      const parallel = await Promise.allSettled(
        ["First", "Second"].map((name) =>
          lib.save(
            {
              ...input,
              revisionId: crypto.randomUUID(),
              expectedRevision: 1,
              content: { ...content, name },
            },
            author,
          ),
        ),
      );
      expect(parallel.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(parallel.filter((r) => r.status === "rejected")).toHaveLength(1);
      const entry = must((await lib.view(author)).entries[0]);
      expect(entry.revisions.map((r) => r.revision)).toEqual([2, 1]);
      for (const r of entry.revisions) expect(r.digest).toBe(mcpDigest(r.content));
    });
  });

  test("MCP connections enforce tool review, project grants, schema-drift blocking, credential CAS and disconnect fencing", async () => {
    await withMcpDb(async (db) => {
      const stored = new Map<string, MCPSecret>();
      let calls = 0;
      let changed = false;
      let onSecretCreate: (() => Promise<void>) | undefined;
      const handler = createMcpHandler(() => {
        const server = new McpServer({ name: "MCP fixture", version: "1.0.0" });
        server.registerTool(
          "read_issue",
          {
            description: changed ? "Changed schema contract" : "Read an issue",
            inputSchema: z.object({ id: z.string() }),
            annotations: { readOnlyHint: true },
          },
          async ({ id }) => {
            calls++;
            return { content: [{ type: "text", text: `Issue ${id}` }] };
          },
        );
        server.registerTool(
          "delete_issue",
          { description: "Delete an issue", inputSchema: z.object({ id: z.string() }) },
          async () => {
            throw new Error("Write tool must never run");
          },
        );
        return server;
      });
      const conns = createMCPConnections(
        db,
        {
          configured: true,
          read: async (k) => stored.get(k),
          create: async (k, v) => {
            stored.set(k, v);
            await onSecretCreate?.();
          },
        },
        "mcp-hmac-key",
        "https://kabiro.example",
        async (url, init) => handler.fetch(new Request(url, init)),
      );
      const lib = conns.library;
      const conn = (id: string) => db.client.begin((sql) => lib.connectionIn(sql, id));
      try {
        const mgr = await addUser(db, true);
        const author = await addUser(db);
        const pid = await addProject(db, "mcp", mgr);
        const foreign = await addProject(db, "mcp", mgr);
        for (const id of [pid, foreign])
          await db.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,manage_project,updated_by) VALUES(${id},${author},'product-contributor',false,${mgr})`;

        const libId = crypto.randomUUID();
        const revId = crypto.randomUUID();
        await lib.save(
          {
            libraryId: libId,
            revisionId: revId,
            expectedRevision: 0,
            scope: "system",
            content: {
              name: "Shared source",
              description: "Read our issues",
              endpoint: "https://mcp.example/mcp",
              authentication: "bearer",
              provider: "custom",
              roles: ["planning", "build"],
            },
          },
          mgr,
        );

        // Connect directly to ready with all discovered tools enabled, optionally narrow tools, grant project, and admit on turn.
        expect(
          await conns.connect(libId, mgr, {
            commandId: crypto.randomUUID(),
            revisionId: revId,
            expectedVersion: 0,
            token: "secret-bearer-token",
          }),
        ).toEqual({ authorizationUrl: null });
        const full = await conn(libId);
        expect(full.state).toBe("ready");
        expect(full.allowedTools.map((t) => t.name).sort()).toEqual(["delete_issue", "read_issue"]);
        const read = must((await decodeMCPTools(full.tools)).find((t) => t.name === "read_issue"));
        await expect(
          lib.review(libId, mgr, full.version, [{ name: "read_issue", digest: "wrong" }]),
        ).rejects.toThrow();
        await lib.review(libId, mgr, full.version, [{ name: read.name, digest: read.digest }]);

        let asgn: MCPAssignment = {
          connectionId: libId,
          credentialEpoch: full.credentialEpoch,
          revisionId: revId,
          policyVersion: full.version + 1,
          tools: [read],
          required: true,
        };
        const invoke = (name = "read_issue") =>
          conns.call(
            asgn,
            pid,
            author,
            name,
            { id: "42" },
            async () => {},
            new AbortController().signal,
          );

        await expect(invoke()).rejects.toThrow("not been granted");
        await lib.grant(libId, pid, mgr, true, full.version + 1);
        const conv = crypto.randomUUID();
        await db.client`INSERT INTO kabiro.ticket_conversation(id,project_id,mode,created_by) VALUES(${conv},${pid},'plan',${author})`;
        await lib.choose(
          {
            libraryId: libId,
            revisionId: revId,
            scope: "project",
            projectId: pid,
            role: "planning",
            state: "required",
            expectedVersion: 0,
          },
          mgr,
        );
        const admitted = await createAgentTurnStore(db).admit(
          {
            kind: "project-message",
            commandId: crypto.randomUUID(),
            projectId: pid,
            ticketId: null,
            conversationId: conv,
            createdBy: author,
            text: "Read issue 42",
          },
          { mode: "plan", conversationVersion: 1, modelId: "no-inference" },
        );
        expect(await lib.assignments(admitted.turn.id)).toMatchObject([
          { required: true, tools: asgn.tools },
        ]);
        expect(await invoke()).toEqual({ content: "Issue 42", isError: false });
        await expect(invoke("delete_issue")).rejects.toThrow("not admitted");
        expect(calls).toBe(1);
        expect(JSON.stringify(await lib.view(author, pid))).not.toContain("secret-bearer-token");
        expect(
          (await lib.view(author, foreign)).entries.find((e) => e.id === libId)?.connection,
        ).toBeNull();

        // Reconnecting clears grants and invalidates old epoch; minor description changes stay working; disconnect revokes.
        const beforeReconnect = await conn(libId);
        await conns.connect(libId, mgr, {
          commandId: crypto.randomUUID(),
          revisionId: revId,
          expectedVersion: beforeReconnect.version,
          token: "new-bearer-token",
        });
        const reconnected = await conn(libId);
        await lib.review(libId, mgr, reconnected.version, [
          { name: read.name, digest: read.digest },
        ]);
        await lib.grant(libId, pid, mgr, true, reconnected.version + 1);
        await expect(invoke()).rejects.toThrow("changed or revoked");
        asgn = {
          ...asgn,
          credentialEpoch: reconnected.credentialEpoch,
          policyVersion: reconnected.version + 1,
        };
        changed = true;
        expect(await invoke()).toEqual({ content: "Issue 42", isError: false });
        changed = false;
        await lib.disconnect(libId, mgr);
        await expect(invoke()).rejects.toThrow("Reconnect");

        // Credential write CAS rejects stale writes if epoch changes mid-connect.
        const casLib = crypto.randomUUID();
        const casRev = crypto.randomUUID();
        await lib.save(
          {
            libraryId: casLib,
            revisionId: casRev,
            expectedRevision: 0,
            scope: "personal",
            content: {
              name: "CAS source",
              description: "Reject stale write",
              endpoint: "https://mcp.example/mcp",
              authentication: "bearer",
              provider: "custom",
              roles: ["planning"],
            },
          },
          author,
        );
        onSecretCreate = async () => {
          await db.client`UPDATE kabiro.library_item SET credential_epoch=${crypto.randomUUID()} WHERE kind='mcp' AND id=${casLib}`;
        };
        await expect(
          conns.connect(casLib, author, {
            commandId: crypto.randomUUID(),
            revisionId: casRev,
            expectedVersion: 0,
            token: "stale-token",
          }),
        ).rejects.toThrow("Could not connect");
        const [casRow] = await db.client<
          Array<{ secret_key: string | null }>
        >`SELECT secret_key FROM kabiro.library_item WHERE kind='mcp' AND id=${casLib}`;
        expect(casRow?.secret_key).toBeNull();
      } finally {
        await handler.close();
      }
    });
  });

  test("private MCP definitions stay hidden from other Project members while shared revisions remain visible", async () => {
    await withMcpDb(async (db) => {
      const handler = createMcpHandler(() => {
        const server = new McpServer({ name: "Scope fixture", version: "1.0.0" });
        server.registerTool(
          "read_issue",
          { inputSchema: z.object({}), annotations: { readOnlyHint: true } },
          async () => ({ content: [{ type: "text", text: "ok" }] }),
        );
        return server;
      });
      const conns = createMCPConnections(
        db,
        { configured: false, read: async () => undefined, create: async () => {} },
        "scope-hmac-key",
        "https://kabiro.example",
        async (url, init) => handler.fetch(new Request(url, init)),
      );
      const lib = conns.library;
      try {
        const mgr = await addUser(db);
        const author = await addUser(db);
        const reader = await addUser(db);
        const pid = await addProject(db, "scope", mgr);
        for (const id of [mgr, author, reader])
          await db.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,manage_project,updated_by) VALUES(${pid},${id},'product-contributor',${id === mgr},${mgr})`;

        const personalId = crypto.randomUUID();
        const personalRev = crypto.randomUUID();
        await lib.save(
          {
            libraryId: personalId,
            revisionId: personalRev,
            expectedRevision: 0,
            scope: "personal",
            content: {
              name: "Personal MCP",
              description: "Private",
              endpoint: "https://personal.example/mcp",
              authentication: "none",
              provider: "custom",
              roles: ["planning"],
            },
          },
          author,
        );
        const sharedId = crypto.randomUUID();
        const sharedRev = crypto.randomUUID();
        await lib.save(
          {
            libraryId: sharedId,
            revisionId: sharedRev,
            expectedRevision: 0,
            scope: "project",
            projectId: pid,
            content: {
              name: "Project MCP",
              description: "Shared",
              endpoint: "https://project.example/mcp",
              authentication: "none",
              provider: "custom",
              roles: ["planning"],
            },
          },
          mgr,
        );
        await conns.connect(sharedId, mgr, {
          commandId: crypto.randomUUID(),
          revisionId: sharedRev,
          expectedVersion: 0,
        });
        const readerView = await lib.view(reader, pid);
        expect(readerView.entries.find((e) => e.id === personalId)).toBeUndefined();
        expect(JSON.stringify(readerView)).not.toContain(personalRev);
        const sharedEntry = must(readerView.entries.find((e) => e.id === sharedId));
        expect(sharedEntry.editable).toBe(false);
        expect(sharedEntry.connection).toMatchObject({ revisionId: sharedRev, editable: false });
        expect(sharedEntry.connection).not.toHaveProperty("credentialEpoch");
        expect(sharedEntry.connection).not.toHaveProperty("secretKey");
      } finally {
        await handler.close();
      }
    });
  });
});

describe("mcp cancellation", () => {
  test.each(["initialize", "tools/call"] as const)(
    "MCP calls propagate cancellation through %s without later dispatch",
    async (phase) => {
      await withMcpDb(async (database) => {
        const [id, revisionId] = [crypto.randomUUID(), crypto.randomUUID()];
        const controller = new AbortController();
        const entered = Promise.withResolvers<Request>();
        const release = Promise.withResolvers<Response>();
        let blocking = false;
        let calls = 0;
        const handler = makeReadToolHandler("Owned cancellation source", "Owned read", () => {
          calls++;
        });
        const connections = createMCPConnections(
          database,
          {
            configured: false,
            read: async () => undefined,
            create: async () => {
              throw new Error("The owned cancellation source has no credentials");
            },
          },
          "owned-cancellation-key",
          "https://kabiro.example",
          async (input, init) => {
            const request = new Request(input, init);
            if (
              blocking &&
              request.method === "POST" &&
              (await request.clone().json()).method === phase
            ) {
              entered.resolve(request);
              request.signal.addEventListener(
                "abort",
                () => release.reject(request.signal.reason),
                {
                  once: true,
                },
              );
              return release.promise;
            }
            return handler.fetch(request);
          },
        );
        let work: Promise<unknown> | undefined;
        try {
          const userId = await addUser(database, true, "cancellation.test");
          const projectId = await addProject(database, "owned-cancellation", userId);
          await connections.library.save(
            {
              libraryId: id,
              revisionId,
              expectedRevision: 0,
              scope: "project",
              projectId,
              content: {
                name: "Owned cancellation source",
                description: "Owned controlled transport",
                endpoint: "https://source.example/mcp",
                provider: "custom",
                authentication: "none",
                roles: ["planning"],
              },
            },
            userId,
          );
          await connections.connect(id, userId, {
            commandId: crypto.randomUUID(),
            revisionId,
            expectedVersion: 0,
          });
          const full = await database.client.begin((sql) =>
            connections.library.connectionIn(sql, id),
          );
          const tool = (await decodeMCPTools(full.tools))[0];
          if (!tool) throw new Error("Owned read tool missing");
          await connections.library.review(id, userId, full.version, [
            { name: tool.name, digest: tool.digest },
          ]);
          const assignment: MCPAssignment = {
            connectionId: id,
            revisionId,
            credentialEpoch: full.credentialEpoch,
            policyVersion: full.version + 1,
            tools: [tool],
            required: true,
          };
          const call = (signal: AbortSignal, authorize: () => Promise<void> = async () => {}) =>
            connections.call(assignment, projectId, userId, "read", {}, authorize, signal);

          blocking = true;
          work = call(controller.signal);
          void work.catch(() => {});
          const request = await entered.promise;
          controller.abort(new Error("Owned caller stopped"));
          expect(request.signal.aborted).toBe(true);
          await expect(work).rejects.toThrow();
          expect(calls).toBe(0);
          expect(
            (await database.client.begin((sql) => connections.library.connectionIn(sql, id))).state,
          ).toBe("ready");

          blocking = false;
          await expect(call(controller.signal)).rejects.toThrow();
          expect(calls).toBe(0);
          const duringAuth = new AbortController();
          await expect(call(duringAuth.signal, async () => duringAuth.abort())).rejects.toThrow();
          expect(calls).toBe(0);
          expect(await call(new AbortController().signal)).toEqual({
            content: "Owned read",
            isError: false,
          });
          expect(calls).toBe(1);
        } finally {
          release.reject(new Error("Owned fixture released"));
          await work?.catch(() => {});
          await handler.close();
        }
      });
    },
    60_000,
  );
});

describe("mcp oauth", () => {
  test("MCP OAuth enforces PKCE, session-bound single-use callbacks, token refresh rotation and scope safety", async () => {
    await withMcpDb(async (database) => {
      const [id, revisionId] = [crypto.randomUUID(), crypto.randomUUID()];
      const secret = new Map<string, MCPSecret>();
      let exchanges = 0;
      let refreshes = 0;
      let expired = false;
      let broadenScope = false;
      let challenge = "";
      let now = Date.now();
      const handler = makeReadToolHandler("OAuth source", "OAuth read");
      const connections = createMCPConnections(
        database,
        {
          configured: true,
          read: async (k) => secret.get(k),
          create: async (k, v) => {
            secret.set(k, v);
          },
        },
        "oauth-hmac-key",
        "https://kabiro.example",
        async (input, init) => {
          const request = new Request(input, init);
          const url = new URL(request.url);
          if (url.pathname.includes("oauth-protected-resource"))
            return Response.json({
              resource: "https://source.example",
              authorization_servers: ["https://auth.source.example"],
            });
          if (url.pathname.includes("oauth-authorization-server"))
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
          if (url.pathname === "/register")
            return Response.json({
              ...((await request.json()) as object),
              client_id: "oauth-client",
            });
          if (url.pathname === "/token") {
            const body = new URLSearchParams(await request.text());
            if (body.get("grant_type") === "authorization_code") {
              exchanges++;
              expect(body.get("redirect_uri")).toBe(
                "https://kabiro.example/api/mcp/oauth/callback",
              );
              expect(body.get("resource")).toBe("https://source.example/mcp");
              expect(
                createHash("sha256")
                  .update(fixtureValue(body.get("code_verifier"), "code_verifier"))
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
            expect(body.get("refresh_token")).toBe(
              refreshes === 1 ? "oauth-refresh" : `oauth-refresh-${refreshes - 1}`,
            );
            expired = false;
            return Response.json({
              access_token: `oauth-access-${refreshes}`,
              token_type: "Bearer",
              refresh_token: `oauth-refresh-${refreshes}`,
              expires_in: 3600,
              scope: broadenScope ? "read write" : "read",
            });
          }
          if (url.pathname === "/mcp") {
            const expected = refreshes ? `Bearer oauth-access-${refreshes}` : "Bearer oauth-access";
            if (expired || request.headers.get("authorization") !== expected)
              return new Response(null, {
                status: 401,
                headers: {
                  "www-authenticate":
                    'Bearer resource_metadata="https://source.example/.well-known/oauth-protected-resource"',
                },
              });
            return handler.fetch(request);
          }
          return new Response(null, { status: 404 });
        },
        () => now,
      );
      const conn = () => database.client.begin((sql) => connections.library.connectionIn(sql, id));
      try {
        const manager = await addUser(database, true, "oauth.test");
        const other = await addUser(database, false, "oauth.test");
        const startFlow = async () => {
          const res = await connections.connect(id, manager, {
            commandId: crypto.randomUUID(),
            revisionId,
            expectedVersion: 0,
          });
          const redirect = new URL(fixtureValue(res.authorizationUrl, "authorizationUrl"));
          expect(redirect.searchParams.get("code_challenge_method")).toBe("S256");
          challenge = fixtureValue(redirect.searchParams.get("code_challenge"), "code_challenge");
          return new URLSearchParams({
            state: fixtureValue(redirect.searchParams.get("state"), "state"),
            code: "oauth-code",
            iss: "https://auth.source.example",
          });
        };
        await connections.library.save(
          {
            libraryId: id,
            revisionId,
            expectedRevision: 0,
            scope: "personal",
            content: {
              name: "OAuth MCP",
              description: "OAuth fixture",
              endpoint: "https://source.example/mcp",
              provider: "custom",
              authentication: "oauth",
              roles: ["planning"],
            },
          },
          manager,
        );

        // Wrong user and expired flow are rejected without exchanging tokens.
        const expiredParams = await startFlow();
        await expect(connections.callback(other, expiredParams)).rejects.toThrow("another session");
        now += 10 * 60_000 + 1_000;
        await expect(connections.callback(manager, expiredParams)).rejects.toThrow("expired");
        expect(exchanges).toBe(0);

        // Valid callback completes once and rejects replay; view masks tokens.
        const validParams = await startFlow();
        expect(await connections.callback(manager, validParams)).toEqual({ connected: true });
        expect(exchanges).toBe(1);
        await expect(connections.callback(manager, validParams)).rejects.toThrow();
        const view = await connections.library.view(manager);
        expect(view.entries[0]?.connection?.state).toBe("ready");
        expect(JSON.stringify(view)).not.toContain("oauth-access");
        expect(JSON.stringify(view)).not.toContain("oauth-refresh");

        // Review tools, verify transparent refresh rotation and scope-widening rejection.
        const project = await addProject(database, "oauth", manager);
        const connection = await conn();
        const tool = fixtureValue((await decodeMCPTools(connection.tools))[0], "tool");
        await connections.library.review(id, manager, connection.version, [
          { name: tool.name, digest: tool.digest },
        ]);
        const read = () =>
          connections.call(
            {
              connectionId: id,
              credentialEpoch: connection.credentialEpoch,
              revisionId,
              policyVersion: connection.version + 1,
              tools: [tool],
              required: true,
            },
            project,
            manager,
            "read",
            {},
            async () => {},
            new AbortController().signal,
          );

        expired = true;
        expect(await read()).toEqual({ content: "OAuth read", isError: false });
        expect(refreshes).toBe(1);
        expect((await conn()).state).toBe("ready");

        expired = true;
        broadenScope = true;
        await expect(read()).rejects.toThrow();
        expect(refreshes).toBe(2);
        expect((await conn()).state).toBe("reconnect");
        await expect(read()).rejects.toThrow();
        expect(refreshes).toBe(2);
      } finally {
        await handler.close();
      }
    });
  });
});
