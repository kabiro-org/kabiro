import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { MCPAssignment } from "#domain/skills-and-mcp";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/turn-authority/api";
import { createMCPConnections } from "../../apps/kabiro/src/integrations/mcp/connections";
import { type MCPSecret, mcpSecretKey } from "../../apps/kabiro/src/integrations/mcp/secrets";
import {
  createMemorySecrets,
  createMockMcpToolHandler,
  seedMcpSource,
  seedMember,
  seedProjectGraph,
  seedUser,
  uid,
  withTestDb,
} from "../fixtures/integration-helpers";
import { fixtureValue } from "../fixtures/value";

const must = <T>(v: T | undefined, label = "fixture") => fixtureValue(v, label);

describe("mcp library", () => {
  test("saves, scoping, tool review, project grants, private visibility, and disconnect fencing", () =>
    withTestDb(async (db) => {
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
        db,
        createMemorySecrets(stored),
        "https://kabiro.example",
        async (url, init) => handler.fetch(new Request(url, init)),
      );
      const lib = conns.library;
      try {
        const [mgr, author, reader] = [
          await seedUser(db.client, { name: "Mgr", admin: true }),
          await seedUser(db.client, { name: "Author" }),
          await seedUser(db.client, { name: "Reader" }),
        ];
        const [{ projectId: pid }, { projectId: foreign }] = [
          await seedProjectGraph(db.client, {
            existingUserId: mgr,
            projectName: "MCP",
            membership: false,
          }),
          await seedProjectGraph(db.client, {
            existingUserId: mgr,
            projectName: "MCP",
            membership: false,
          }),
        ];
        for (const proj of [pid, foreign])
          for (const u of [author, reader])
            await seedMember(db.client, proj, u, {
              role: "product-contributor",
              manageProject: false,
              updatedBy: mgr,
            });

        const personalContent = {
          name: "Revision source",
          description: "Read issues",
          endpoint: "https://source.example/mcp",
          provider: "custom" as const,
          authentication: "none" as const,
          roles: ["planning" as const],
        };
        const [personalId, personalRev] = [uid(), uid()];
        const personalInput = {
          libraryId: personalId,
          revisionId: personalRev,
          expectedRevision: 0,
          scope: "personal" as const,
          content: personalContent,
        };
        await lib.save(personalInput, author);
        expect([
          (await lib.view(author)).entries.length,
          (await lib.view(reader)).entries.length,
        ]).toEqual([1, 0]);
        await expect(lib.save({ ...personalInput, scope: "system" }, author)).rejects.toThrow(
          "Manager",
        );
        await expect(
          lib.save(
            {
              ...personalInput,
              revisionId: uid(),
              content: { ...personalContent, endpoint: "http://unsafe.example" },
            },
            author,
          ),
        ).rejects.toThrow();

        const parallel = await Promise.allSettled(
          ["First", "Second"].map((name) =>
            lib.save(
              {
                ...personalInput,
                revisionId: uid(),
                expectedRevision: 1,
                content: { ...personalContent, name },
              },
              author,
            ),
          ),
        );
        const personalEntry = must((await lib.view(author)).entries[0]);
        expect([parallel.map((r) => r.status).sort(), personalEntry.current.revision]).toEqual([
          ["fulfilled", "rejected"],
          2,
        ]);
        expect(personalEntry.current.digest).toMatch(/^[a-f0-9]{64}$/);

        const { id: projMcpId, revisionId: projMcpRev } = await seedMcpSource(db, conns, mgr, {
          scope: "project",
          projectId: pid,
          name: "Project MCP",
          roles: ["planning"],
          reviewFirst: false,
        });
        const readerView = await lib.view(reader, pid);
        expect(readerView.entries.find((e) => e.id === personalId)).toBeUndefined();
        expect(JSON.stringify(readerView)).not.toContain(personalRev);
        const sharedEntry = must(readerView.entries.find((e) => e.id === projMcpId));
        expect(sharedEntry).toMatchObject({
          editable: false,
          connection: { revisionId: projMcpRev, editable: false },
        });
        expect(sharedEntry.connection).not.toHaveProperty("credentialEpoch");
        expect(sharedEntry.connection).not.toHaveProperty("secretKey");

        const {
          id: libId,
          revisionId: revId,
          full,
        } = await seedMcpSource(db, conns, mgr, {
          scope: "system",
          name: "Shared source",
          endpoint: "https://mcp.example/mcp",
          authentication: "bearer",
          token: "secret-bearer-token",
          reviewFirst: false,
        });
        expect([full.state, [...full.allowedTools].sort(), [...stored.keys()]]).toEqual([
          "ready",
          ["delete_issue", "read_issue"],
          [mcpSecretKey(libId)],
        ]);
        const read = must(full.tools.find((t) => t.name === "read_issue"));
        await lib.review(libId, mgr, [read.name]);

        const asgn: MCPAssignment = {
          connectionId: libId,
          revisionId: revId,
          tools: [read],
          required: true,
        };
        const invoke = (name = "read_issue") =>
          conns.call(asgn, name, { id: "42" }, async () => {}, new AbortController().signal);
        await expect(conns.resolveAssignment(asgn, pid, author)).rejects.toThrow(
          "not been granted",
        );
        await lib.grant(libId, pid, mgr, true);
        const conv = uid();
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
        const admitted = await createAgentTurnStore(db, {
          admitMcpIn: (_db, tx, turnId, projectId, userId, role, personal) =>
            lib.admitIn(tx, turnId, projectId, userId, role, personal),
        }).admit(
          {
            kind: "project-message",
            commandId: uid(),
            projectId: pid,
            ticketId: null,
            conversationId: conv,
            createdBy: author,
            text: "Read 42",
          },
          { mode: "plan", conversationVersion: 1, modelId: "no-inference" },
        );
        expect(await lib.assignments(admitted.turn.id)).toMatchObject([
          { required: true, tools: asgn.tools },
        ]);
        expect(await invoke()).toEqual({ content: "Issue 42", isError: false });
        await expect(invoke("delete_issue")).rejects.toThrow("not admitted");
        expect([
          calls,
          JSON.stringify(await lib.view(author, pid)).includes("secret-bearer-token"),
          (await lib.view(author, foreign)).entries.find((e) => e.id === libId)?.connection,
        ]).toEqual([1, false, null]);

        await lib.disconnect(libId, mgr);
        expect(stored.size).toBe(0);
        await expect(conns.resolveAssignment(asgn, pid, author)).rejects.toThrow("Reconnect");
      } finally {
        await handler.close();
      }
    }));

  test.each(["initialize", "tools/call"] as const)(
    "calls propagate cancellation through %s without later dispatch",
    (phase) =>
      withTestDb(async (database) => {
        const controller = new AbortController();
        const [entered, release] = [
          Promise.withResolvers<Request>(),
          Promise.withResolvers<Response>(),
        ];
        let [blocking, calls] = [false, 0];
        const handler = await createMockMcpToolHandler("Cancel source", {
          respond: () => {
            calls++;
            return "Owned read";
          },
        });
        const connections = createMCPConnections(
          database,
          {
            configured: false,
            read: async () => undefined,
            put: async () => {
              throw new Error("No");
            },
          },
          "https://kabiro.example",
          async (input, init) => {
            const req = new Request(input, init);
            if (blocking && req.method === "POST" && (await req.clone().json()).method === phase) {
              entered.resolve(req);
              req.signal.addEventListener("abort", () => release.reject(req.signal.reason), {
                once: true,
              });
              return release.promise;
            }
            return handler.fetch(req);
          },
        );
        let work: Promise<unknown> | undefined;
        try {
          const { userId, projectId } = await seedProjectGraph(database.client, {
            admin: true,
            membership: false,
          });
          const { id, revisionId, full } = await seedMcpSource(database, connections, userId, {
            scope: "project",
            projectId,
            name: "Cancel",
            roles: ["planning"],
          });
          const tool = must(full.tools[0], "tool");
          const call = (signal: AbortSignal, authorize: () => Promise<void> = async () => {}) =>
            connections.call(
              { connectionId: id, revisionId, tools: [tool], required: true },
              "read",
              {},
              authorize,
              signal,
            );

          blocking = true;
          work = call(controller.signal);
          void work.catch(() => {});
          const req = await entered.promise;
          controller.abort(new Error("Stopped"));
          expect(req.signal.aborted).toBe(true);
          await expect(work).rejects.toThrow();
          expect([
            calls,
            (await database.db.transaction((tx) => connections.library.connectionIn(tx, id))).state,
          ]).toEqual([0, "ready"]);

          blocking = false;
          await expect(call(controller.signal)).rejects.toThrow();
          const duringAuth = new AbortController();
          await expect(call(duringAuth.signal, async () => duringAuth.abort())).rejects.toThrow();
          expect(calls).toBe(0);
          expect([await call(new AbortController().signal), calls]).toEqual([
            { content: "Owned read", isError: false },
            1,
          ]);
        } finally {
          release.reject(new Error("Released"));
          await work?.catch(() => {});
          await handler.close();
        }
      }),
    60_000,
  );

  test("OAuth enforces PKCE, session-bound single-use callbacks, token refresh rotation, and scope safety", () =>
    withTestDb(async (database) => {
      const [id, revisionId] = [uid(), uid()];
      const secret = new Map<string, MCPSecret>();
      let [exchanges, refreshes, expired, broadenScope, challenge, now] = [
        0,
        0,
        false,
        false,
        "",
        Date.now(),
      ];
      const handler = await createMockMcpToolHandler("OAuth source", {
        respond: () => "OAuth read",
      });
      const connections = createMCPConnections(
        database,
        createMemorySecrets(secret),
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
            return Response.json({ ...((await req.json()) as object), client_id: "oauth-client" });
          if (pathname === "/token") {
            const body = new URLSearchParams(await req.text());
            if (body.get("grant_type") === "authorization_code") {
              exchanges++;
              expect([body.get("redirect_uri"), body.get("resource")]).toEqual([
                "https://kabiro.example/api/mcp/oauth/callback",
                "https://source.example/mcp",
              ]);
              expect(
                createHash("sha256")
                  .update(must(body.get("code_verifier") ?? undefined, "verifier"))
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
          if (pathname === "/mcp") {
            const expected = refreshes ? `Bearer oauth-access-${refreshes}` : "Bearer oauth-access";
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
      const conn = () => database.db.transaction((tx) => connections.library.connectionIn(tx, id));
      try {
        const [manager, other] = [
          await seedUser(database.client, { admin: true }),
          await seedUser(database.client),
        ];
        const startFlow = async () => {
          const res = await connections.connect(id, manager, {
            commandId: uid(),
            revisionId,
            expectedVersion: 0,
          });
          const redirect = new URL(must(res.authorizationUrl ?? undefined, "authorizationUrl"));
          expect(redirect.searchParams.get("code_challenge_method")).toBe("S256");
          challenge = must(redirect.searchParams.get("code_challenge") ?? undefined, "challenge");
          return new URLSearchParams({
            state: must(redirect.searchParams.get("state") ?? undefined, "state"),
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
              description: "F",
              endpoint: "https://source.example/mcp",
              provider: "custom",
              authentication: "oauth",
              roles: ["planning"],
            },
          },
          manager,
        );

        const expiredParams = await startFlow();
        await expect(connections.callback(other, expiredParams)).rejects.toThrow("another session");
        now += 10 * 60_000 + 1_000;
        await expect(connections.callback(manager, expiredParams)).rejects.toThrow("expired");
        expect(exchanges).toBe(0);

        const validParams = await startFlow();
        expect([await connections.callback(manager, validParams), exchanges]).toEqual([
          { connected: true },
          1,
        ]);
        await expect(connections.callback(manager, validParams)).rejects.toThrow();
        const view = await connections.library.view(manager);
        expect([
          view.entries[0]?.connection?.state,
          JSON.stringify(view).includes("oauth-access"),
          JSON.stringify(view).includes("oauth-refresh"),
        ]).toEqual(["ready", false, false]);

        const tool = must((await conn()).tools[0], "tool");
        await connections.library.review(id, manager, [tool.name]);
        expect([...secret.keys()]).toEqual([mcpSecretKey(id)]);
        const read = () =>
          connections.call(
            { connectionId: id, revisionId, tools: [tool], required: true },
            "read",
            {},
            async () => {},
            new AbortController().signal,
          );

        expired = true;
        expect([await read(), refreshes, (await conn()).state]).toEqual([
          { content: "OAuth read", isError: false },
          1,
          "ready",
        ]);
        expired = true;
        broadenScope = true;
        await expect(read()).rejects.toThrow();
        expect([refreshes, (await conn()).state]).toEqual([2, "reconnect"]);
        await expect(read()).rejects.toThrow();
        expect(refreshes).toBe(2);
      } finally {
        await handler.close();
      }
    }));
});
