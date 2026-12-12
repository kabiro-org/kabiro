import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { createMCPConnections } from "../../apps/kabiro/src/integrations/mcp/connections";
import { decodeMCPTools } from "../../apps/kabiro/src/integrations/mcp/controller-library";
import type { MCPSecret } from "../../apps/kabiro/src/integrations/mcp/secrets";
import { kabiroProcess } from "../fixtures/kabiro-process";
import { fixtureValue } from "../fixtures/value";

const uid = () => crypto.randomUUID();

test("MCP OAuth enforces PKCE, session-bound single-use callbacks, token refresh rotation and scope safety", async () => {
  const fixture = await kabiroProcess();
  const database = fixture.connect();
  const [manager, other, id, revisionId, project] = [uid(), uid(), uid(), uid(), uid()];
  const secret = new Map<string, MCPSecret>();
  let exchanges = 0;
  let refreshes = 0;
  let expired = false;
  let broadenScope = false;
  let challenge = "";
  let now = Date.now();
  const handler = createMcpHandler(() => {
    const server = new McpServer({ name: "OAuth source", version: "1" });
    server.registerTool(
      "read",
      { inputSchema: z.object({}), annotations: { readOnlyHint: true } },
      async () => ({ content: [{ type: "text", text: "OAuth read" }] }),
    );
    return server;
  });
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
        return Response.json({ ...((await request.json()) as object), client_id: "oauth-client" });
      if (url.pathname === "/token") {
        const body = new URLSearchParams(await request.text());
        if (body.get("grant_type") === "authorization_code") {
          exchanges++;
          expect(body.get("redirect_uri")).toBe("https://kabiro.example/api/mcp/oauth/callback");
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
  const startFlow = async () => {
    const res = await connections.connect(id, manager, {
      commandId: uid(),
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
  try {
    for (const userId of [manager, other])
      await database.client`INSERT INTO auth."user"(id,name,email,email_verified) VALUES(${userId},'OAuth user',${`${userId}@oauth.test`},true)`;
    await database.client`UPDATE kabiro.account_access SET administrator_since=COALESCE(administrator_since,now()) WHERE user_id=${manager}`;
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
    await database.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
      VALUES(${project},${`oauth-${project}`},'OAuth Project','https://example.invalid/owned.git','main','.kabiro/actor-template.json',${manager})`;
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
    await database.client.end();
    await fixture.dispose();
  }
});
