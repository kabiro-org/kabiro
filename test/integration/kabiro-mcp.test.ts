import { expect, test } from "bun:test";
import type { AgentTurnRecord } from "../../apps/kabiro/src/agents/agent/turn-record";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/agent/turn-store";
import {
  appendConversationEntry,
  ensureConversationIn,
} from "../../apps/kabiro/src/agents/conversations/store";
import { createProjectAgentController } from "../../apps/kabiro/src/agents/orchestrator/controller";
import {
  readResearch,
  searchResearch,
} from "../../apps/kabiro/src/agents/orchestrator/research-service";
import {
  connectKabiroMCP,
  createKabiroTicketCommand,
} from "../../apps/kabiro/src/integrations/mcp/kabiro";
import { kabiroProcess } from "../fixtures/kabiro-process";

function toolOf(mcp: Awaited<ReturnType<typeof connectKabiroMCP>>, name: string) {
  const tool = mcp.tools.find((tool) => tool.name === name);
  if (!tool) throw new Error(`Expected MCP tool ${name}`);
  return tool;
}

async function fixture() {
  const host = await kabiroProcess();
  const database = host.connect();
  const userID = crypto.randomUUID();
  const projectID = crypto.randomUUID();
  try {
    await database.client`INSERT INTO auth."user"(id,name,email,email_verified)
    VALUES(${userID},'MCP contributor',${`${userID}@kabiro.local`},true)`;
    await database.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
    VALUES(${projectID},${`mcp-${projectID}`},'Kabiro MCP','https://example.invalid/mcp.git','main','.kabiro/actor-template.json',${userID})`;
    await database.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by)
    VALUES(${projectID},${userID},'product-contributor',${userID})`;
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
      commandId: crypto.randomUUID(),
      projectId: projectID,
      ticketId,
      conversationId: conversation.id,
      createdBy: userID,
      text: "Create a ticket for keyboard navigation.",
      ...(intent ? { intent } : {}),
    };
    const { turn } = await store.admit(
      command,
      {
        mode: "plan",
        conversationVersion: conversation.version,
        modelId: "owned-kabiro-mcp",
      },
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
  async function connect(turn: AgentTurnRecord & { ownerToken: string }) {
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

test("actual MCP discovery and calls create one retained Ticket with atomic, idempotent receipts", async () => {
  const f = await fixture();
  let mcp: Awaited<ReturnType<typeof f.connect>> | undefined;
  try {
    const turn = await f.admitted();
    mcp = await f.connect(turn);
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
    expect(JSON.parse((await releases.run({})).content)).toMatchObject({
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
      await f.database.client`INSERT INTO kabiro.project_release
        (id,project_id,command_id,version,commit_sha,notes,state,published_at,created_by)
        VALUES(${crypto.randomUUID()},${f.projectID},${crypto.randomUUID()},${version},${"a".repeat(40)},
          'Owned retained release',${state},${state === "published" ? "2026-11-19T12:00:00Z" : null}::timestamptz,${f.userID})`;
    const history = JSON.parse((await releases.run({})).content);
    expect(history).toMatchObject({
      lastPublishedVersion: "1.2.3",
      suggestions: { patch: "1.2.4", minor: "1.3.0", major: "2.0.0" },
      humanConfirmationRequired: true,
    });
    expect(history.releases).toHaveLength(2);
    expect(
      history.releases.find((release: { version: string }) => release.version === "1.2.3")
        .publishedAt,
    ).toBe("2026-11-19 12:00:00+00");
    expect((await releases.run({ projectId: crypto.randomUUID() })).isError).toBe(true);
    const create = toolOf(mcp, "createTicket");
    const input = {
      key: "keyboard-navigation",
      title: "Keyboard navigation",
      description: "All controls work using the keyboard.",
    };
    const [first, retry] = await Promise.all([create.run(input), create.run(input)]);
    expect(first.isError).toBe(false);
    expect(retry.isError).toBe(false);
    expect(JSON.parse(retry.content)).toEqual(JSON.parse(first.content));
    const saved = JSON.parse(first.content);
    expect(saved).toMatchObject({ projectId: f.projectID, title: input.title, state: "ready" });
    expect(
      await f.database.client`SELECT id FROM kabiro.ticket WHERE project_id=${f.projectID}`,
    ).toHaveLength(1);
    const entries = await f.database.client<
      { payload: { kabiroAction: { result: { id: string } } } }[]
    >`
      SELECT payload FROM kabiro.conversation_entry WHERE payload ? 'kabiroAction'`;
    expect(entries).toHaveLength(1);
    expect(entries[0]?.payload.kabiroAction.result.id).toBe(saved.id);
    const conflict = await create.run({ ...input, title: "Another title" });
    expect(conflict.isError).toBe(true);
    expect(conflict.content).toContain("different Ticket");
    const foreign = await create.run({ ...input, key: "foreign", projectId: crypto.randomUUID() });
    expect(foreign.isError).toBe(true);
    const read = await toolOf(mcp, "readProject").run({ source: "ticket", id: saved.id });
    expect(read.content).toContain(input.description);
    expect(await f.database.client`SELECT id FROM kabiro.change`).toHaveLength(0);
    expect(
      await f.database
        .client`SELECT approved_requirement_revision_id AS id FROM kabiro.ticket WHERE approved_requirement_revision_id IS NOT NULL`,
    ).toHaveLength(0);
    expect(
      await f.database.client`SELECT id FROM kabiro.ticket_revision WHERE kind='requirement'`,
    ).toHaveLength(0);
    expect(await f.database.client`SELECT id FROM kabiro.runtime_attempt`).toHaveLength(0);
    await f.store.settle(
      turn.id,
      turn.ownerToken,
      "failed",
      "Owned provider failed after creation",
    );
    expect(await f.database.client`SELECT id FROM kabiro.ticket`).toHaveLength(1);
    expect(
      await f.database
        .client`SELECT id FROM kabiro.conversation_entry WHERE payload ? 'kabiroAction'`,
    ).toHaveLength(1);
    await expect(create.run({ ...input, key: "after-finish" })).rejects.toThrow("Revoked");
    await expect(releases.run({})).rejects.toThrow("Revoked");
  } finally {
    await mcp?.close();
    await f.dispose();
  }
});

test("ticket-scoped interviews do not advertise creation, and stale or revoked authority cannot write", async () => {
  const f = await fixture();
  let mcp: Awaited<ReturnType<typeof f.connect>> | undefined;
  try {
    const ticketId = crypto.randomUUID();
    await f.database.client`INSERT INTO kabiro.ticket(id,project_id,title,description,created_by)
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
    await f.store.settle(scopedTurn.id, scopedTurn.ownerToken, "completed", "Owned scoped request");
    await mcp.close();
    mcp = undefined;
    const turn = await f.admitted();
    mcp = await f.connect(turn);
    await f.database
      .client`DELETE FROM kabiro.project_membership WHERE project_id=${f.projectID} AND user_id=${f.userID}`;
    const create = toolOf(mcp, "createTicket");
    await expect(create.run({ key: "revoked", title: "No" })).rejects.toThrow("Revoked");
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
    await f.dispose();
  }
});

test("ownership expiry while a planning write waits rolls back both Ticket and receipt", async () => {
  const f = await fixture();
  const locked = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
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
    const creating = createKabiroTicketCommand(f.database)(
      turn.id,
      turn.ownerToken,
      {
        key: "expired-while-waiting",
        title: "Must not commit",
      },
      AbortSignal.timeout(5000),
    );
    const outcome = creating.then(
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
    await f.dispose();
  }
});

test("the Project Chat uses MCP tools through the real Mastra loop and does not create again on command replay", async () => {
  const f = await fixture();
  let requests = 0;
  let tools: string[] = [];
  const model = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = await request.json();
      requests++;
      tools = body.tools.map((tool: { function: { name: string } }) => tool.function.name);
      const creating = requests === 1;
      const message = creating
        ? {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "kabiro-create",
                type: "function",
                function: {
                  name: "createTicket",
                  arguments: JSON.stringify({
                    key: "keyboard-navigation",
                    title: "Keyboard navigation",
                  }),
                },
              },
            ],
          }
        : {
            role: "assistant",
            content: JSON.stringify({
              output: {
                kind: "answer",
                message: "The Ticket is saved in Requirements.",
                citations: [],
              },
            }),
          };
      if (body.stream) {
        const common = {
          id: `owned-mcp-${requests}`,
          object: "chat.completion.chunk",
          created: 1,
          model: "owned-kabiro-mcp",
        };
        const delta = creating
          ? {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  index: 0,
                  id: "kabiro-create",
                  type: "function",
                  function: {
                    name: "createTicket",
                    arguments: JSON.stringify({
                      key: "keyboard-navigation",
                      title: "Keyboard navigation",
                    }),
                  },
                },
              ],
            }
          : {
              role: "assistant",
              content: JSON.stringify({
                output: {
                  kind: "answer",
                  message: "The Ticket is saved in Requirements.",
                  citations: [],
                },
              }),
            };
        const sse = [
          `data: ${JSON.stringify({ ...common, choices: [{ index: 0, delta, finish_reason: null }] })}`,
          `data: ${JSON.stringify({ ...common, choices: [{ index: 0, delta: {}, finish_reason: creating ? "tool_calls" : "stop" }], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } })}`,
          "data: [DONE]",
        ].join("\n\n");
        return new Response(`${sse}\n\n`, {
          headers: { "content-type": "text/event-stream" },
        });
      }
      return Response.json({
        id: `owned-mcp-${requests}`,
        object: "chat.completion",
        created: 1,
        model: "owned-kabiro-mcp",
        choices: [{ index: 0, message, finish_reason: creating ? "tool_calls" : "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
      });
    },
  });
  const environment = {
    KABIRO_PLANNING_MODEL_BASE_URL: "",
    KABIRO_PLANNING_MODEL_API_KEY: "",
    KABIRO_MODEL_BASE_URL: `http://127.0.0.1:${model.port}/v1`,
    KABIRO_MODEL_API_KEY: "owned-model",
    KABIRO_PROJECT_AGENT_MODEL: "owned-kabiro-mcp",
  };
  const previous = Object.keys(environment).map((key) => [key, process.env[key]] as const);
  for (const [key, value] of Object.entries(environment)) process.env[key] = value;
  try {
    const controller = createProjectAgentController(f.database);
    const command = crypto.randomUUID();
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
  } finally {
    await model.stop(true);
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await f.dispose();
  }
});

test("createEpic, assignEpic, updateTicket and openView commit idempotent receipts and enforce planning boundaries", async () => {
  const f = await fixture();
  let mcp: Awaited<ReturnType<typeof f.connect>> | undefined;
  try {
    const turn = await f.admitted();
    mcp = await f.connect(turn);
    const createEpic = toolOf(mcp, "createEpic");
    const createTicket = toolOf(mcp, "createTicket");
    const assignEpic = toolOf(mcp, "assignEpic");
    const updateTicket = toolOf(mcp, "updateTicket");
    const openView = toolOf(mcp, "openView");

    const epicInput = { key: "oauth-epic", title: "OAuth Sign-in", description: "Enterprise SSO" };
    const [epicFirst, epicRetry] = await Promise.all([
      createEpic.run(epicInput),
      createEpic.run(epicInput),
    ]);
    expect(epicFirst.isError).toBe(false);
    expect(JSON.parse(epicRetry.content)).toEqual(JSON.parse(epicFirst.content));
    const savedEpic = JSON.parse(epicFirst.content) as { id: string; title: string };

    const ticketResult = await createTicket.run({
      key: "oauth-callback",
      title: "OAuth callback",
      description: "Handle OIDC callback.",
      stage: "ideas",
    });
    expect(ticketResult.isError).toBe(false);
    const savedTicket = JSON.parse(ticketResult.content) as { id: string; state: string };
    expect(savedTicket.state).toBe("inbox");

    const assigned = await assignEpic.run({
      key: "assign-oauth",
      ticketId: savedTicket.id,
      epicId: savedEpic.id,
    });
    expect(assigned.isError).toBe(false);
    expect(JSON.parse(assigned.content)).toMatchObject({
      ticketId: savedTicket.id,
      epicId: savedEpic.id,
      epicTitle: "OAuth Sign-in",
    });

    const updated = await updateTicket.run({
      key: "promote-oauth",
      ticketId: savedTicket.id,
      title: "OAuth OIDC callback",
      stage: "requirements",
    });
    expect(updated.isError).toBe(false);
    expect(JSON.parse(updated.content)).toMatchObject({
      id: savedTicket.id,
      title: "OAuth OIDC callback",
      state: "ready",
    });

    // Updating a non-planning Ticket (e.g. already done) must be rejected.
    const doneTicketID = crypto.randomUUID();
    await f.database
      .client`INSERT INTO kabiro.ticket(id,project_id,title,description,state,created_by)
      VALUES(${doneTicketID},${f.projectID},'Already shipped','','done',${f.userID})`;
    const rejected = await updateTicket.run({
      key: "edit-shipped",
      ticketId: doneTicketID,
      title: "Mutated shipped",
    });
    expect(rejected.isError).toBe(true);
    expect(rejected.content).toContain("Only planning Tickets");

    const opened = await openView.run({
      key: "open-created-epic",
      target: "epic",
      id: savedEpic.id,
    });
    expect(opened.isError).toBe(false);
    expect(JSON.parse(opened.content)).toEqual({ target: "epic", id: savedEpic.id });

    const missingTarget = await openView.run({
      key: "open-missing",
      target: "ticket",
      id: crypto.randomUUID(),
    });
    expect(missingTarget.isError).toBe(true);
  } finally {
    await mcp?.close();
    await f.dispose();
  }
});
