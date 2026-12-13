import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { kabiroMCPResource } from "#auth/mcp-registration";
import { emergencyAdministratorID } from "#auth/policy";
import { createKabiroAuth } from "#auth/server";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import type { AgentTurnRecord } from "../../apps/kabiro/src/agents/agent/turn-record";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/agent/turn-store";
import {
  appendConversationEntry,
  ensureConversationIn,
} from "../../apps/kabiro/src/agents/conversations/store";
import { createProjectAgentController } from "../../apps/kabiro/src/agents/orchestrator/controller";
import {
  projectResearchTools,
  readResearch,
  searchResearch,
} from "../../apps/kabiro/src/agents/orchestrator/research-service";
import { createMCPConnections } from "../../apps/kabiro/src/integrations/mcp/connections";
import {
  decodeMCPTools,
  mcpDigest,
} from "../../apps/kabiro/src/integrations/mcp/controller-library";
import {
  connectKabiroMCP,
  createKabiroTicketCommand,
} from "../../apps/kabiro/src/integrations/mcp/kabiro";
import {
  createMCPSourceEndpoint,
  mcpSourceAlias,
} from "../../apps/kabiro/src/integrations/mcp/sources";
import { buildModelID, fixture as changeFixture } from "../fixtures/change-agent-turns";
import {
  seedProjectGraph,
  withEnv,
  withMockHttpServer,
  withOwnedResource,
} from "../fixtures/integration-helpers";
import { kabiroProcess } from "../fixtures/kabiro-process";
import { seedMonitoringDelegation } from "../fixtures/monitoring";

const uid = () => crypto.randomUUID();

type ConnectedMcp = Awaited<ReturnType<typeof connectKabiroMCP>>;
type McpTool = ConnectedMcp["tools"][number];

function toolOf(mcp: ConnectedMcp, name: string): McpTool {
  const tool = mcp.tools.find((item) => item.name === name);
  if (!tool) throw new Error(`Expected MCP tool ${name}`);
  return tool;
}

async function runOk<T = Record<string, unknown>>(
  tool: McpTool,
  args: Record<string, unknown> = {},
): Promise<T> {
  const res = await tool.run(args);
  expect(res.isError).toBe(false);
  return JSON.parse(res.content) as T;
}

async function createKabiroMcpFixture() {
  const host = await kabiroProcess();
  const database = host.connect();
  let userID: string;
  let projectID: string;
  try {
    const seeded = await seedProjectGraph(database.client, {
      userName: "MCP contributor",
      projectName: "Kabiro MCP",
      repositoryUrl: "https://example.invalid/mcp.git",
      membership: { role: "product-contributor", manageProject: false },
    });
    userID = seeded.userId;
    projectID = seeded.projectId;
  } catch (cause) {
    await database.client.end();
    await host.dispose();
    throw cause;
  }
  const controller = createProjectAgentController(database);
  const store = createAgentTurnStore(database);
  async function admitted(ticketId: string | null = null, intent?: "requirements-interview") {
    const conversation = await database.client.begin((sql) =>
      ensureConversationIn(sql, projectID, ticketId ?? undefined, userID),
    );
    const command = {
      kind: "project-message" as const,
      commandId: uid(),
      projectId: projectID,
      ticketId,
      conversationId: conversation.id,
      createdBy: userID,
      text: "Create a ticket for keyboard navigation.",
      ...(intent ? { intent } : {}),
    };
    const { turn } = await store.admit(
      command,
      { mode: "plan", conversationVersion: conversation.version, modelId: "owned-kabiro-mcp" },
      async (sql, record) => {
        await appendConversationEntry(sql, conversation.id, {
          kind: "user-message",
          actor: "user",
          mode: "plan",
          body: command.text,
          payload: { commandId: command.commandId, turnId: record.id },
          citations: [],
          inReplyToEntryId: null,
          requirementRevisionId: null,
          createdBy: userID,
        });
      },
    );
    const owner = await store.claimPending(turn.id);
    if (!owner?.ownerToken) throw new Error("Owned turn missing");
    await store.beginDispatch(turn.id, owner.ownerToken);
    return owner as AgentTurnRecord & { ownerToken: string };
  }
  function connect(turn: AgentTurnRecord & { ownerToken: string }) {
    return connectKabiroMCP({
      database,
      turn,
      ownerToken: turn.ownerToken,
      signal: AbortSignal.timeout(20_000),
      authorize: async () => {
        if (!(await store.validateExecution(turn.id, turn.ownerToken))) throw new Error("Revoked");
      },
      search: ({ query, source }) => searchResearch(database, projectID, userID, query, source),
      read: ({ source, id, offset, expectedVersion }) =>
        readResearch(database, projectID, userID, source, id, offset, expectedVersion),
    });
  }
  return {
    host,
    database,
    userID,
    projectID,
    store,
    controller,
    admitted,
    connect,
    async dispose() {
      await database.client.end();
      await host.dispose();
    },
  };
}

const withMcpFixture = <T>(
  run: (f: Awaited<ReturnType<typeof createKabiroMcpFixture>>) => Promise<T>,
) => withOwnedResource(createKabiroMcpFixture, run);

const withConnectedMcp = <T>(
  run: (
    f: Awaited<ReturnType<typeof createKabiroMcpFixture>>,
    turn: AgentTurnRecord & { ownerToken: string },
    mcp: ConnectedMcp,
  ) => Promise<T>,
) =>
  withMcpFixture(async (f) => {
    const turn = await f.admitted();
    const mcp = await f.connect(turn);
    try {
      return await run(f, turn, mcp);
    } finally {
      await mcp.close();
    }
  });

describe("kabiro mcp", () => {
  test("actual MCP discovery and calls create one retained Ticket with atomic, idempotent receipts", () =>
    withConnectedMcp(async (f, turn, mcp) => {
      const sql = f.database.client;
      expect(mcp.tools.map((tool) => tool.name)).toEqual([
        "searchProject",
        "readProject",
        "readWorkerStatus",
        "readProjectReleases",
        "createTicket",
        "createEpic",
        "assignEpic",
        "updateTicket",
        "openView",
      ]);
      const releases = toolOf(mcp, "readProjectReleases");
      expect(await runOk(releases)).toMatchObject({
        projectId: f.projectID,
        lastPublishedVersion: null,
        suggestions: { patch: "0.0.1", minor: "0.1.0", major: "1.0.0" },
        releases: [],
        humanConfirmationRequired: true,
      });
      for (const [version, state] of [
        ["1.2.3", "published"],
        ["9.0.0", "failed"],
      ] as const)
        await sql`INSERT INTO kabiro.project_release
          (id,project_id,command_id,version,commit_sha,notes,state,published_at,created_by)
          VALUES(${uid()},${f.projectID},${uid()},${version},${"a".repeat(40)},
            'Owned retained release',${state},${state === "published" ? "2026-11-19T12:00:00Z" : null}::timestamptz,${f.userID})`;
      const history = await runOk<{ releases: Array<{ version: string; publishedAt: string }> }>(
        releases,
      );
      expect(history).toMatchObject({
        lastPublishedVersion: "1.2.3",
        suggestions: { patch: "1.2.4", minor: "1.3.0", major: "2.0.0" },
        humanConfirmationRequired: true,
      });
      expect(history.releases).toHaveLength(2);
      expect(history.releases.find((r) => r.version === "1.2.3")?.publishedAt).toBe(
        "2026-11-19 12:00:00+00",
      );
      expect((await releases.run({ projectId: uid() })).isError).toBe(true);

      const create = toolOf(mcp, "createTicket");
      const input = {
        key: "keyboard-navigation",
        title: "Keyboard navigation",
        description: "All controls work using the keyboard.",
      };
      const [saved, retry] = await Promise.all([
        runOk<{ id: string }>(create, input),
        runOk<{ id: string }>(create, input),
      ]);
      expect(retry).toEqual(saved);
      expect(saved).toMatchObject({ projectId: f.projectID, title: input.title, state: "ready" });
      expect(await sql`SELECT id FROM kabiro.ticket WHERE project_id=${f.projectID}`).toHaveLength(
        1,
      );
      const entries = await sql<
        { payload: { kabiroAction: { result: { id: string } } } }[]
      >`SELECT payload FROM kabiro.conversation_entry WHERE payload ? 'kabiroAction'`;
      expect(entries).toHaveLength(1);
      expect(entries[0]?.payload.kabiroAction.result.id).toBe(saved.id);
      const conflict = await create.run({ ...input, title: "Another title" });
      expect(conflict.isError).toBe(true);
      expect(conflict.content).toContain("different Ticket");
      expect((await create.run({ ...input, key: "foreign", projectId: uid() })).isError).toBe(true);
      expect(
        (await toolOf(mcp, "readProject").run({ source: "ticket", id: saved.id })).content,
      ).toContain(input.description);
      const count = async (table: string, where = "") =>
        (await sql.unsafe(`SELECT id FROM kabiro.${table}${where ? ` WHERE ${where}` : ""}`))
          .length;
      expect(await count("change")).toBe(0);
      expect(await count("ticket", "approved_requirement_revision_id IS NOT NULL")).toBe(0);
      expect(await count("ticket_revision", "kind='requirement'")).toBe(0);
      expect(await count("runtime_attempt")).toBe(0);
      await f.store.settle(
        turn.id,
        turn.ownerToken,
        "failed",
        "Owned provider failed after creation",
      );
      expect(await count("ticket")).toBe(1);
      expect(await count("conversation_entry", "payload ? 'kabiroAction'")).toBe(1);
      await expect(create.run({ ...input, key: "after-finish" })).rejects.toThrow("Revoked");
      await expect(releases.run({})).rejects.toThrow("Revoked");
    }));

  test("ticket-scoped interviews do not advertise creation, and stale or revoked authority cannot write", async () => {
    await withMcpFixture(async (f) => {
      let mcp: ConnectedMcp | undefined;
      try {
        const ticketId = uid();
        await f.database
          .client`INSERT INTO kabiro.ticket(id,project_id,title,description,created_by)
          VALUES(${ticketId},${f.projectID},'Scoped ticket','',${f.userID})`;
        const scopedTurn = await f.admitted(ticketId, "requirements-interview");
        mcp = await f.connect(scopedTurn);
        expect(mcp.tools.map((tool) => tool.name)).toEqual([
          "searchProject",
          "readProject",
          "readWorkerStatus",
          "readProjectReleases",
        ]);
        await expect(
          createKabiroTicketCommand(f.database)(
            scopedTurn.id,
            scopedTurn.ownerToken,
            { key: "forbidden", title: "No" },
            AbortSignal.timeout(5000),
          ),
        ).rejects.toThrow("personal Project chat");
        await f.store.settle(
          scopedTurn.id,
          scopedTurn.ownerToken,
          "completed",
          "Owned scoped request",
        );
        await mcp.close();
        mcp = undefined;
        const turn = await f.admitted();
        mcp = await f.connect(turn);
        await f.database
          .client`DELETE FROM kabiro.project_membership WHERE project_id=${f.projectID} AND user_id=${f.userID}`;
        await expect(
          toolOf(mcp, "createTicket").run({ key: "revoked", title: "No" }),
        ).rejects.toThrow("Revoked");
        await expect(
          createKabiroTicketCommand(f.database)(
            turn.id,
            turn.ownerToken,
            { key: "revoked", title: "No" },
            AbortSignal.timeout(5000),
          ),
        ).rejects.toThrow("no longer owns");
        expect(
          await f.database.client`SELECT id FROM kabiro.ticket WHERE id <> ${ticketId}`,
        ).toHaveLength(0);
      } finally {
        await mcp?.close();
      }
    });
  });

  test("ownership expiry while a planning write waits rolls back both Ticket and receipt", async () => {
    await withMcpFixture(async (f) => {
      const [locked, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      let blocker: Promise<unknown> | undefined;
      try {
        const turn = await f.admitted();
        blocker = f.database.client.begin(async (sql) => {
          await sql`SELECT id FROM kabiro.project WHERE id=${f.projectID} FOR UPDATE`;
          locked.resolve();
          await release.promise;
        });
        await locked.promise;
        await f.database
          .client`UPDATE kabiro.agent_turn SET owner_expires_at=clock_timestamp()+interval '1 second' WHERE id=${turn.id}`;
        const outcome = createKabiroTicketCommand(f.database)(
          turn.id,
          turn.ownerToken,
          { key: "expired-while-waiting", title: "Must not commit" },
          AbortSignal.timeout(5000),
        ).then(
          () => null,
          (error: unknown) => error,
        );
        await Bun.sleep(1100);
        release.resolve();
        await blocker;
        expect(String(await outcome)).toContain("expired before commit");
        expect(await f.database.client`SELECT id FROM kabiro.ticket`).toHaveLength(0);
        expect(
          await f.database
            .client`SELECT id FROM kabiro.conversation_entry WHERE payload ? 'kabiroAction'`,
        ).toHaveLength(0);
      } finally {
        release.resolve();
        await blocker?.catch(() => {});
      }
    });
  });

  test("the Project Chat uses MCP tools through the real Mastra loop and does not create again on command replay", async () => {
    await withMcpFixture(async (f) => {
      let requests = 0;
      let tools: string[] = [];
      await withMockHttpServer(
        async (request) => {
          const body = await request.json();
          requests++;
          tools = body.tools.map((tool: { function: { name: string } }) => tool.function.name);
          const creating = requests === 1;
          const callSpec = {
            id: "kabiro-create",
            type: "function",
            function: {
              name: "createTicket",
              arguments: JSON.stringify({
                key: "keyboard-navigation",
                title: "Keyboard navigation",
              }),
            },
          };
          const content = JSON.stringify({
            output: {
              kind: "answer",
              message: "The Ticket is saved in Requirements.",
              citations: [],
            },
          });
          const common = { id: `owned-mcp-${requests}`, created: 1, model: "owned-kabiro-mcp" };
          const usage = { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 };
          const finish_reason = creating ? "tool_calls" : "stop";
          if (body.stream) {
            const delta = creating
              ? { role: "assistant", content: null, tool_calls: [{ index: 0, ...callSpec }] }
              : { role: "assistant", content };
            const chunk = (d: object, fr: string | null, u?: object) =>
              `data: ${JSON.stringify({ ...common, object: "chat.completion.chunk", choices: [{ index: 0, delta: d, finish_reason: fr }], ...(u ? { usage: u } : {}) })}`;
            return new Response(
              `${chunk(delta, null)}\n\n${chunk({}, finish_reason, usage)}\n\ndata: [DONE]\n\n`,
              {
                headers: { "content-type": "text/event-stream" },
              },
            );
          }
          const message = creating
            ? { role: "assistant", content: null, tool_calls: [callSpec] }
            : { role: "assistant", content };
          return Response.json({
            ...common,
            object: "chat.completion",
            choices: [{ index: 0, message, finish_reason }],
            usage,
          });
        },
        ({ url }) =>
          withEnv(
            {
              KABIRO_PLANNING_MODEL_BASE_URL: "",
              KABIRO_PLANNING_MODEL_API_KEY: "",
              KABIRO_MODEL_BASE_URL: `${url}/v1`,
              KABIRO_MODEL_API_KEY: "owned-model",
              KABIRO_PROJECT_AGENT_MODEL: "owned-kabiro-mcp",
            },
            async () => {
              const controller = createProjectAgentController(f.database);
              const command = uid();
              const response = await controller.message(
                f.projectID,
                undefined,
                "Create a Ticket for keyboard navigation.",
                f.userID,
                command,
              );
              expect(tools).toContain("createTicket");
              expect(response?.entries.some((entry) => entry.payload["kabiroAction"])).toBe(true);
              expect(response?.entries.at(-1)?.body).toBe("The Ticket is saved in Requirements.");
              expect(await f.database.client`SELECT id FROM kabiro.ticket`).toHaveLength(1);
              await controller.message(
                f.projectID,
                undefined,
                "Create a Ticket for keyboard navigation.",
                f.userID,
                command,
              );
              expect(requests).toBe(2);
              expect(await f.database.client`SELECT id FROM kabiro.ticket`).toHaveLength(1);
            },
          ),
      );
    });
  });

  test("createEpic, assignEpic, updateTicket and openView commit idempotent receipts and enforce planning boundaries", () =>
    withConnectedMcp(async (f, _turn, mcp) => {
      const [createEpic, createTicket, assignEpic, updateTicket, openView] = [
        "createEpic",
        "createTicket",
        "assignEpic",
        "updateTicket",
        "openView",
      ].map((name) => toolOf(mcp, name)) as [McpTool, McpTool, McpTool, McpTool, McpTool];

      const epicInput = {
        key: "oauth-epic",
        title: "OAuth Sign-in",
        description: "Enterprise SSO",
      };
      const [savedEpic, epicRetry] = await Promise.all([
        runOk<{ id: string; title: string }>(createEpic, epicInput),
        runOk<{ id: string; title: string }>(createEpic, epicInput),
      ]);
      expect(epicRetry).toEqual(savedEpic);

      const savedTicket = await runOk<{ id: string; state: string }>(createTicket, {
        key: "oauth-callback",
        title: "OAuth callback",
        description: "Handle OIDC callback.",
        stage: "ideas",
      });
      expect(savedTicket.state).toBe("inbox");

      expect(
        await runOk(assignEpic, {
          key: "assign-oauth",
          ticketId: savedTicket.id,
          epicId: savedEpic.id,
        }),
      ).toMatchObject({
        ticketId: savedTicket.id,
        epicId: savedEpic.id,
        epicTitle: "OAuth Sign-in",
      });

      expect(
        await runOk(updateTicket, {
          key: "promote-oauth",
          ticketId: savedTicket.id,
          title: "OAuth OIDC callback",
          stage: "requirements",
        }),
      ).toMatchObject({ id: savedTicket.id, title: "OAuth OIDC callback", state: "ready" });

      const doneTicketID = uid();
      await f.database
        .client`INSERT INTO kabiro.ticket(id,project_id,title,description,state,created_by) VALUES(${doneTicketID},${f.projectID},'Already shipped','','done',${f.userID})`;
      const rejected = await updateTicket.run({
        key: "edit-shipped",
        ticketId: doneTicketID,
        title: "Mutated shipped",
      });
      expect(rejected.isError).toBe(true);
      expect(rejected.content).toContain("Only planning Tickets");

      expect(
        await runOk(openView, { key: "open-created-epic", target: "epic", id: savedEpic.id }),
      ).toEqual({ target: "epic", id: savedEpic.id });
      expect(
        (await openView.run({ key: "open-missing", target: "ticket", id: uid() })).isError,
      ).toBe(true);
    }));
});

async function registerMcpClient(base: string, clientName: string, callback: string) {
  const res = await fetch(`${base}/api/auth/mcp/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: clientName,
      redirect_uris: [callback],
      token_endpoint_auth_method: "none",
    }),
  });
  expect(res.status).toBe(201);
  return (await res.json()) as {
    client_id: string;
    client_secret?: string;
    require_pkce?: boolean;
  };
}

async function signInCookie(base: string, email: string, password: string) {
  const login = await fetch(`${base}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { origin: base, "content-type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  expect(login.status).toBe(200);
  return login.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
}

function buildMcpAuthorizeUrl(
  base: string,
  clientId: string,
  callback: string,
  verifier: string,
  state: string,
) {
  const url = new URL(`${base}/api/auth/oauth2/authorize`);
  for (const [key, value] of Object.entries({
    client_id: clientId,
    response_type: "code",
    redirect_uri: callback,
    scope: "kabiro:read kabiro:work offline_access",
    resource: kabiroMCPResource(base),
    state,
    code_challenge_method: "S256",
    code_challenge: new Bun.CryptoHasher("sha256").update(verifier).digest("base64url"),
  }))
    url.searchParams.set(key, value);
  return url;
}

async function exchangeMcpCode(
  base: string,
  clientId: string,
  code: string,
  verifier: string,
  callback: string,
) {
  const exchange = await fetch(`${base}/api/auth/oauth2/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      code_verifier: verifier,
      redirect_uri: callback,
      resource: kabiroMCPResource(base),
    }),
  });
  expect(exchange.status).toBe(200);
  return (await exchange.json()) as { access_token: string; refresh_token: string };
}

async function seedMcpDeveloper(
  identity: ReturnType<typeof createKabiroAuth>,
  database: ReturnType<Awaited<ReturnType<typeof kabiroProcess>>["connect"]>,
  opts: { name: string; emailDomain: string; password: string; projectName: string },
) {
  const user = await identity.createManagedUser({
    name: opts.name,
    email: `${uid()}@${opts.emailDomain}`,
    password: opts.password,
  });
  if (!user) throw new Error(`${opts.name} creation failed`);
  await seedProjectGraph(database.client, {
    existingUserId: user.id,
    projectName: opts.projectName,
    repositoryUrl: "https://example.invalid/project.git",
    membership: { role: "developer", manageProject: false },
  });
  return user;
}

async function completeMcpOAuthGrant(
  identity: ReturnType<typeof createKabiroAuth>,
  base: string,
  clientId: string,
  callback: string,
  cookie: string,
  state: string = uid(),
  authorization?: URL,
  verifier: string = uid() + uid(),
) {
  const authUrl = authorization ?? buildMcpAuthorizeUrl(base, clientId, callback, verifier, state);
  const prompted = await fetch(authUrl, { headers: { cookie }, redirect: "manual" });
  expect(prompted.status).toBe(302);
  const consentURL = new URL(prompted.headers.get("location") ?? "", base);
  expect(consentURL.origin).toBe(base);
  const req = new Request(base, { headers: { cookie } });
  const consent = await identity.mcpConsent(req, consentURL.search.slice(1), true, true);
  const result = new URL(consent.url);
  expect(result.searchParams.get("state")).toBe(state);
  const code = result.searchParams.get("code");
  if (!code) throw new Error("No authorization code from consent");
  return exchangeMcpCode(base, clientId, code, verifier, callback);
}

describe("kabiro mcp auth", () => {
  test("native MCP OAuth registers a public PKCE client without changing the Forgejo identity", async () => {
    await withOwnedResource(kabiroProcess, async (proc) => {
      const database = proc.connect();
      const backchannel = `https://${uid()}.keys.kabiro.invalid`;
      const networkFetch = globalThis.fetch;
      let server: ReturnType<typeof Bun.serve> | undefined;
      try {
        await withEnv(
          { KABIRO_BASE_URL: proc.base, KABIRO_AUTH_BACKCHANNEL_URL: backchannel },
          async () => {
            const identity = createKabiroAuth(database);
            await identity.bootstrap();
            server = Bun.serve({
              hostname: "127.0.0.1",
              port: Number(new URL(proc.base).port),
              fetch: (request) => identity.auth.handler(request),
            });
            const callback = "http://127.0.0.1:39999/callback";
            const client = await registerMcpClient(proc.base, "Owned MCP client", callback);
            expect(client.client_id).toStartWith("kabiro-mcp-");
            expect(client.client_secret).toBeUndefined();
            const [record] = await database.client<
              { pkce: boolean | null; method: string }[]
            >`SELECT "requirePKCE" AS pkce,"tokenEndpointAuthMethod" AS method FROM auth."oauthClient" WHERE "clientId"=${client.client_id}`;
            expect(record?.method).toBe("none");
            // Native public-client policy requires PKCE even when the optional stored flag is NULL.
            expect(record?.pkce).not.toBe(false);
            for (const [path, body, status] of [
              ["/api/auth/oauth2/register", {}, 404],
              [
                "/api/auth/mcp/register",
                {
                  redirect_uris: ["http://169.254.169.254/callback"],
                  token_endpoint_auth_method: "none",
                },
                400,
              ],
            ] as const) {
              const res = await fetch(`${proc.base}${path}`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(body),
              });
              expect(res.status).toBe(status);
            }
            const password = "owned-mcp-developer-password";
            const user = await seedMcpDeveloper(identity, database, {
              name: "Owned MCP developer",
              emailDomain: "kabiro.invalid",
              password,
              projectName: "Owned MCP OAuth",
            });
            const cookie = await signInCookie(proc.base, user.email, password);
            const verifier = uid() + uid();
            const authorization = buildMcpAuthorizeUrl(
              proc.base,
              client.client_id,
              callback,
              verifier,
              "owned-mcp-state",
            );
            const consentRequest = new Request(proc.base, { headers: { cookie } });
            const consentQuery = authorization.search.slice(1);
            expect(await identity.mcpConsentDetails(consentRequest, consentQuery)).toMatchObject({
              clientID: client.client_id,
              name: "Owned MCP client",
              scopes: ["kabiro:read", "kabiro:work", "offline_access"],
            });
            await database.client`UPDATE auth."oauthClient" SET name=NULL WHERE "clientId"=${client.client_id}`;
            expect(await identity.mcpConsentDetails(consentRequest, consentQuery)).toMatchObject({
              name: "MCP client",
            });
            for (const disabled of [true, null]) {
              await database.client`UPDATE auth."oauthClient" SET disabled=${disabled} WHERE "clientId"=${client.client_id}`;
              await expect(
                identity.mcpConsentDetails(consentRequest, consentQuery),
              ).rejects.toThrow();
            }
            await database.client`UPDATE auth."oauthClient" SET disabled=false,"tokenEndpointAuthMethod"=NULL
              WHERE "clientId"=${client.client_id}`;
            await expect(
              identity.mcpConsentDetails(consentRequest, consentQuery),
            ).rejects.toThrow();
            await database.client`UPDATE auth."oauthClient" SET name='Owned MCP client',"tokenEndpointAuthMethod"='none'
              WHERE "clientId"=${client.client_id}`;
            const missingPKCE = new URL(authorization);
            missingPKCE.searchParams.delete("code_challenge");
            missingPKCE.searchParams.delete("code_challenge_method");
            const rejected = await fetch(missingPKCE, { headers: { cookie }, redirect: "manual" });
            expect([302, 400]).toContain(rejected.status);
            if (rejected.status === 302) {
              const redirect = new URL(rejected.headers.get("location") ?? "", proc.base);
              expect(redirect.searchParams.get("error")).toBe("invalid_request");
              expect(redirect.searchParams.get("code")).toBeNull();
            } else {
              const failure = (await rejected.json()) as { error?: string };
              expect(failure.error).toBe("invalid_request");
            }
            const token = await completeMcpOAuthGrant(
              identity,
              proc.base,
              client.client_id,
              callback,
              cookie,
              "owned-mcp-state",
              authorization,
              verifier,
            );
            expect(typeof token.refresh_token).toBe("string");
            const request = new Request(kabiroMCPResource(proc.base), {
              headers: { authorization: `Bearer ${token.access_token}` },
            });
            const keyRequests: string[] = [];
            globalThis.fetch = Object.assign(
              async (input: string | URL | Request, init?: RequestInit) => {
                const url = new URL(input instanceof Request ? input.url : input);
                if (url.pathname === "/api/auth/jwks") {
                  keyRequests.push(url.href);
                  if (url.origin === backchannel)
                    return identity.auth.handler(new Request(`${proc.base}${url.pathname}`, init));
                  if (url.origin === proc.base)
                    return Response.json(
                      { error: "Public key transport is unavailable" },
                      { status: 503 },
                    );
                }
                return networkFetch(input, init);
              },
              { preconnect: networkFetch.preconnect },
            );
            const authenticated = await identity.mcpSession(request);
            expect(keyRequests).toEqual([`${backchannel}/api/auth/jwks`]);
            expect(authenticated.userID).toBe(user.id);
            expect(authenticated.clientID).toBe(client.client_id);
            expect(authenticated.scopes).toContain("kabiro:work");
            const [header, payload, signature] = token.access_token.split(".");
            const altered = `${header}.${payload}.${signature?.startsWith("A") ? "B" : "A"}${signature?.slice(1)}`;
            await expect(
              identity.mcpSession(
                new Request(kabiroMCPResource(proc.base), {
                  headers: { authorization: `Bearer ${altered}` },
                }),
              ),
            ).rejects.toThrow("invalid access token");
            await database.client`UPDATE auth."oauthConsent" SET scopes=ARRAY['kabiro:read']::text[] WHERE "clientId"=${client.client_id} AND "userId"=${user.id}`;
            expect((await identity.mcpSession(request)).scopes).not.toContain("kabiro:work");
            await database.client`DELETE FROM auth."oauthConsent" WHERE "clientId"=${client.client_id} AND "userId"=${user.id}`;
            await expect(identity.mcpSession(request)).rejects.toThrow("revoked");
          },
        );
      } finally {
        globalThis.fetch = networkFetch;
        await server?.stop(true);
        await database.client.end({ timeout: 2 });
      }
    });
  }, 60_000);

  describe("MCP session and refresh enforce active SSO session policy", () => {
    type Grant = {
      userID: string;
      sessionID: string;
      accessToken: string;
      refreshToken: string;
    };
    let proc: Awaited<ReturnType<typeof kabiroProcess>> | undefined;
    let database: ReturnType<Awaited<ReturnType<typeof kabiroProcess>>["connect"]> | undefined;
    let server: ReturnType<typeof Bun.serve> | undefined;
    let previousBase: string | undefined;
    let ssoIdentity: ReturnType<typeof createKabiroAuth> | undefined;
    let clientID = "";
    const grants: Record<"developer" | "emergency", Grant | undefined> = {
      developer: undefined,
      emergency: undefined,
    };

    beforeAll(async () => {
      proc = await kabiroProcess();
      database = proc.connect();
      previousBase = process.env["KABIRO_BASE_URL"];
      process.env["KABIRO_BASE_URL"] = proc.base;
      const localIdentity = createKabiroAuth(database);
      await localIdentity.bootstrap();
      ssoIdentity = createKabiroAuth(database, {
        sessionDays: 7,
        provider: {
          providerId: "company",
          domain: "company.test",
          oidcConfig: {
            issuer: "https://identity.example.test",
            discoveryEndpoint: "https://identity.example.test/.well-known/openid-configuration",
            clientId: "kabiro-sso-mcp",
            clientSecret: "kabiro-sso-secret",
            pkce: true,
            scopes: ["openid", "profile", "email"],
          },
        },
      });
      let currentHandler = localIdentity.auth.handler;
      server = Bun.serve({
        hostname: "127.0.0.1",
        port: Number(new URL(proc.base).port),
        fetch: (request) => currentHandler(request),
      });

      const callback = "http://127.0.0.1:39998/callback";
      clientID = (await registerMcpClient(proc.base, "Owned SSO MCP client", callback)).client_id;

      const devPassword = "owned-sso-mcp-developer-password";
      const devUser = await seedMcpDeveloper(localIdentity, database, {
        name: "Owned SSO MCP developer",
        emailDomain: "company.test",
        password: devPassword,
        projectName: "Owned SSO MCP",
      });

      async function issueGrant(email: string, password: string): Promise<Grant> {
        if (!proc) throw new Error("Fixture missing");
        const cookie = await signInCookie(proc.base, email, password);
        const session = await localIdentity.session(
          new Request(proc.base, { headers: { cookie } }),
        );
        if (!session) throw new Error("Issued local session missing");
        const tokens = await completeMcpOAuthGrant(
          localIdentity,
          proc.base,
          clientID,
          callback,
          cookie,
        );
        return {
          userID: session.user.id,
          sessionID: session.session.id,
          accessToken: tokens.access_token,
          refreshToken: tokens.refresh_token,
        };
      }

      grants.developer = await issueGrant(devUser.email, devPassword);
      grants.emergency = await issueGrant(
        process.env["KABIRO_ADMIN_EMAIL"] ?? "admin@kabiro.local",
        process.env["KABIRO_ADMIN_PASSWORD"] ?? "kabiro-local-password",
      );
      expect(grants.emergency.userID).toBe(emergencyAdministratorID);
      currentHandler = ssoIdentity.auth.handler;
    }, 60_000);

    afterAll(async () => {
      await server?.stop(true);
      await database?.client.end({ timeout: 2 });
      await proc?.dispose();
      if (previousBase === undefined) delete process.env["KABIRO_BASE_URL"];
      else process.env["KABIRO_BASE_URL"] = previousBase;
    });

    test.each(
      (
        [
          [
            "rejects non-emergency password session under active SSO",
            "developer",
            "password",
            0,
            false,
          ],
          ["rejects expired SSO session under active SSO", "developer", "sso", 25, false],
          [
            "rejects identity-test session under active SSO",
            "developer",
            "identity-test",
            0,
            false,
          ],
          ["allows fresh SSO session under active SSO", "developer", "sso", 1, true],
          [
            "allows emergency administrator password session under active SSO",
            "emergency",
            "password",
            0,
            true,
          ],
        ] as const
      ).map(([name, account, loginMethod, ageHours, allowed]) => ({
        name,
        account,
        loginMethod,
        ageHours,
        allowed,
      })),
    )("$name", async ({ account, loginMethod, ageHours, allowed }) => {
      if (!proc || !database || !ssoIdentity) throw new Error("Fixture not initialized");
      const grant = grants[account];
      if (!grant) throw new Error(`Grant missing for ${account}`);
      await database.client`
        UPDATE auth.session
        SET login_method=${loginMethod},
            authenticated_at=now() - (${ageHours} * interval '1 hour'),
            expires_at=now() + interval '1 day'
        WHERE id=${grant.sessionID}`;

      const request = new Request(kabiroMCPResource(proc.base), {
        headers: { authorization: `Bearer ${grant.accessToken}` },
      });
      if (allowed) {
        const session = await ssoIdentity.mcpSession(request);
        expect(session.userID).toBe(grant.userID);
        expect(session.sessionID).toBe(grant.sessionID);
      } else {
        await expect(ssoIdentity.mcpSession(request)).rejects.toThrow("revoked");
      }

      const refreshed = await fetch(`${proc.base}/api/auth/oauth2/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          client_id: clientID,
          refresh_token: grant.refreshToken,
          resource: kabiroMCPResource(proc.base),
        }),
      });
      if (allowed) {
        expect(refreshed.status).toBe(200);
        const next = (await refreshed.json()) as { access_token: string; refresh_token?: string };
        expect(typeof next.access_token).toBe("string");
        grant.accessToken = next.access_token;
        if (next.refresh_token) grant.refreshToken = next.refresh_token;
      } else {
        expect(refreshed.status).toBe(401);
      }
    });
  });
});

describe("mcp build admission", () => {
  const noSecrets = {
    configured: false,
    read: async () => undefined,
    create: async () => {
      throw new Error("No credentials configured");
    },
  };

  async function setupBuildMcpSource(
    f: Awaited<ReturnType<typeof changeFixture>>,
    connections: ReturnType<typeof createMCPConnections>,
    id: string,
    revisionId: string,
    managerId: string,
  ) {
    await connections.library.save(
      {
        libraryId: id,
        revisionId,
        expectedRevision: 0,
        scope: "system",
        content: {
          name: "Owned frozen source",
          description: "Owned admission proof",
          endpoint: "https://source.example/mcp",
          provider: "custom",
          authentication: "none",
          roles: ["build"],
        },
      },
      managerId,
    );
    await connections.connect(id, managerId, {
      commandId: uid(),
      revisionId,
      expectedVersion: 0,
    });
    const connection = await f.database.client.begin((sql) =>
      connections.library.connectionIn(sql, id),
    );
    const tool = (await decodeMCPTools(connection.tools))[0];
    if (!tool) throw new Error("Owned source tool missing");
    await connections.library.review(id, managerId, connection.version, [
      { name: tool.name, digest: tool.digest },
    ]);
    await connections.library.grant(id, f.projectID, managerId, true, connection.version + 1);
    await connections.library.choose(
      {
        libraryId: id,
        revisionId,
        projectId: f.projectID,
        scope: "project",
        role: "build",
        state: "required",
        expectedVersion: 0,
      },
      managerId,
    );
  }

  test("a human-approved Build retains the prepared Input's exact shared sources independently of hook activation", async () => {
    await withOwnedResource(
      () => changeFixture(),
      async (f) => {
        const seeded = await f.database.client.begin((sql) =>
          seedMonitoringDelegation(sql, {
            userID: f.userID,
            projectID: f.projectID,
            ticketID: f.ticketID,
          }),
        );
        await f.database
          .client`UPDATE kabiro.monitoring_incident SET state='prepared' WHERE id=${seeded.incidentID}`;
        await f.database
          .client`UPDATE kabiro.monitoring_hook SET enabled=false WHERE id=${seeded.hookID}`;
        const first = await createChangeAdmission(f.database, buildModelID).admit(
          f.changeID,
          f.userID,
          { kind: "change-start", commandId: uid() },
        );
        const library = createMCPConnections(
          f.database,
          noSecrets,
          "owned-input-admission",
          "https://kabiro.example",
        ).library;
        expect((await library.assignments(first.turn.id)).map((s) => s.connectionId)).toEqual([
          seeded.connectionID,
        ]);
        expect(first.turn.authority.mode).toBe("build");
      },
    );
  });

  test.each([true, false])(
    "Build corrections retain the initial MCP selection, including an empty selection: %s",
    async (initiallyEnabled) => {
      await withOwnedResource(
        () => changeFixture(),
        async (f) => {
          const turns = createAgentTurnStore(f.database);
          const admission = createChangeAdmission(f.database, buildModelID);
          const [id, revisionId] = [uid(), uid()];
          const [manager] = await f.database.client<Array<{ id: string }>>`
            SELECT user_id AS id FROM kabiro.account_access WHERE administrator_since IS NOT NULL LIMIT 1`;
          if (!manager) throw new Error("Owned fixture manager missing");
          const managerId = manager.id;
          const handler = createMcpHandler(() => {
            const server = new McpServer({ name: "Owned admission source", version: "1" });
            server.registerTool(
              "read",
              { inputSchema: z.object({}), annotations: { readOnlyHint: true } },
              async () => ({ content: [{ type: "text", text: "Owned read" }] }),
            );
            return server;
          });
          const connections = createMCPConnections(
            f.database,
            noSecrets,
            "owned-build-mcp-key",
            "https://kabiro.example",
            async (url, init) => handler.fetch(new Request(url, init)),
          );
          try {
            if (initiallyEnabled)
              await setupBuildMcpSource(f, connections, id, revisionId, managerId);
            const first = await admission.admit(f.changeID, f.userID, {
              kind: "change-start",
              commandId: uid(),
            });
            const original = await connections.library.assignments(first.turn.id);
            expect(original).toHaveLength(initiallyEnabled ? 1 : 0);
            const owner = await turns.claimPending(first.turn.id);
            if (!owner?.ownerToken) throw new Error("Owned first turn lease missing");
            await turns.beginDispatch(first.turn.id, owner.ownerToken);
            if (initiallyEnabled) {
              const token = owner.ownerToken;
              const facade = createMCPSourceEndpoint(
                f.database,
                connections,
                {
                  authorizeRuntime: async (attemptID, turnID, authorization) =>
                    attemptID === f.attemptID &&
                    turnID === owner.id &&
                    authorization === "Bearer owned-source-capability" &&
                    (await turns.validateExecution(owner.id, token))
                      ? {
                          ownerToken: token,
                          session: {
                            id: uid(),
                            ordinal: 1,
                            turnID: owner.id,
                            changeID: f.changeID,
                            attemptID: f.attemptID,
                            generation: 1,
                            agentSessionID: f.sessionID,
                            ownerID: f.userID,
                            state: "intended",
                          },
                        }
                      : null,
                },
                projectResearchTools,
              );
              const response = await facade(
                new Request("https://kabiro.example/internal/source-proof", {
                  method: "POST",
                  headers: {
                    authorization: "Bearer owned-source-capability",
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
              expect(response.status).toBe(200);
              expect(await response.text()).toContain("Owned read");
              const [turnRow] = await f.database.client<{ observations: unknown[] }[]>`
                SELECT COALESCE(meta->'mcpObservations', '[]'::jsonb) AS observations
                FROM kabiro.agent_turn WHERE id=${owner.id}`;
              const observations = turnRow?.observations ?? [];
              expect(observations).toHaveLength(1);
              expect(observations[0]).toEqual({
                connectionId: id,
                toolName: "read",
                toolDigest: original[0]?.tools[0]?.digest,
                resultDigest: mcpDigest("Owned read"),
                isError: false,
              });
              expect(JSON.stringify(observations)).not.toContain("Owned read");
            }
            await turns.settle(
              first.turn.id,
              owner.ownerToken,
              "completed",
              "Owned admission-only proof",
            );
            if (initiallyEnabled)
              await connections.library.choose(
                {
                  libraryId: id,
                  revisionId,
                  projectId: f.projectID,
                  scope: "project",
                  role: "build",
                  state: "disable",
                  expectedVersion: 1,
                },
                managerId,
              );
            else await setupBuildMcpSource(f, connections, id, revisionId, managerId);
            const correction = await admission.admit(f.changeID, f.userID, {
              kind: "change-prompt",
              commandId: uid(),
              text: "Correct the same approved work",
            });
            expect(await connections.library.assignments(correction.turn.id)).toEqual(original);
          } finally {
            await handler.close();
          }
        },
      );
    },
  );
});
