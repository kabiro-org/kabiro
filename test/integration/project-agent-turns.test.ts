import { describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import * as timers from "node:timers/promises";
import type { createDatabase } from "#db/client";
import type { ProjectAgentOutput } from "#domain/conversation";
import { createOrchestratorTriggerRouter } from "../../apps/kabiro/src/agents/agent/triggers";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/agent/turn-store";
import { createWorkerWatchdog } from "../../apps/kabiro/src/agents/agent/watchdog";
import {
  observeConversationStream,
  streamConversation,
} from "../../apps/kabiro/src/agents/conversations/client";
import {
  appendConversationEntry,
  ensureConversationIn,
} from "../../apps/kabiro/src/agents/conversations/store";
import { createProjectAgentController } from "../../apps/kabiro/src/agents/orchestrator/controller";
import { serverCall } from "../../apps/kabiro/src/platform/server-functions/result";
import {
  seedProjectGraph,
  withMockHttpServer,
  withOwnedResource,
} from "../fixtures/integration-helpers";
import { eventually, kabiroProcess } from "../fixtures/kabiro-process";
import {
  authenticatedBootstrap,
  callKabiroFunction,
  conversationCommand,
} from "../fixtures/server-functions";

const uid = () => crypto.randomUUID();
const enc = new TextEncoder();
const defaultUsage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
const streamUsage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };

type Db = ReturnType<typeof createDatabase>;
type Fixture = Awaited<ReturnType<typeof createFixture>>;
type FixtureOpts = {
  failResponse?: boolean | number | undefined;
  maxConnections?: number | undefined;
  searchQuery?: string | undefined;
  searchSource?: "knowledge" | "ticket" | "epic" | undefined;
  splitAnswer?: boolean | undefined;
};

const answer: ProjectAgentOutput = {
  kind: "answer",
  message: "This is injected output for the lifecycle regression.",
  citations: [],
};

const selectQ = (
  prompt: string,
  options: Array<[string, string, string]>,
  type: "single-select" | "multi-select" = "single-select",
) => ({
  type,
  prompt,
  allowCustom: true,
  options: options.map(([id, label, description]) => ({ id, label, description })),
});

const sseChunk = (
  id: string,
  delta: Record<string, unknown>,
  finish_reason: string | null = null,
  usage?: typeof defaultUsage,
  model = "owned-stream",
) =>
  enc.encode(
    `data: ${JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created: 1,
      model,
      choices: [{ index: 0, delta, finish_reason }],
      ...(usage ? { usage } : {}),
    })}\n\n`,
  );

const sseResponse = (
  write: (controller: ReadableStreamDefaultController<Uint8Array>) => Promise<void> | void,
) =>
  new Response(new ReadableStream({ start: write }), {
    headers: { "content-type": "text/event-stream" },
  });

function chatCompletionResponse(
  stream: boolean | undefined,
  common: { id: string; created: number; model: string },
  opts: {
    content?: string;
    toolCalls?: Array<Record<string, unknown>>;
    usage?: typeof defaultUsage;
  },
) {
  const finish_reason = opts.toolCalls ? "tool_calls" : "stop";
  const usage = opts.usage ?? defaultUsage;
  if (!stream)
    return Response.json({
      ...common,
      object: "chat.completion",
      choices: [
        {
          index: 0,
          message: opts.toolCalls
            ? { role: "assistant", tool_calls: opts.toolCalls }
            : { role: "assistant", content: opts.content ?? "" },
          finish_reason,
        },
      ],
      usage,
    });
  const sse = (chunk: object) =>
    `data: ${JSON.stringify({ ...common, object: "chat.completion.chunk", ...chunk })}\n\n`;
  const delta = opts.toolCalls
    ? { role: "assistant", tool_calls: opts.toolCalls.map((c, index) => ({ index, ...c })) }
    : { role: "assistant", content: opts.content ?? "" };
  return new Response(
    `${sse({ choices: [{ index: 0, delta, finish_reason: null }] })}${sse({ choices: [{ index: 0, delta: {}, finish_reason }], usage })}data: [DONE]\n\n`,
    { headers: { "content-type": "text/event-stream" } },
  );
}

const appendPlanEntry = (
  db: Db,
  conversationId: string,
  spec: {
    kind: "question" | "user-message";
    actor: "project-agent" | "user";
    body: string;
    payload: Record<string, unknown>;
    createdBy?: string;
    contextId?: string;
  },
) =>
  db.client.begin((tx) =>
    appendConversationEntry(tx, conversationId, {
      ...spec,
      mode: "plan",
      citations: [],
      inReplyToEntryId: null,
      requirementRevisionId: null,
    }),
  );

async function admitPendingTurn(
  db: Db,
  projectID: string,
  userID: string,
  text: string,
  modelId: string,
) {
  const cur = await db.client.begin((sql) =>
    ensureConversationIn(sql, projectID, undefined, userID),
  );
  const cmd = {
    kind: "project-message" as const,
    commandId: uid(),
    projectId: projectID,
    ticketId: null,
    conversationId: cur.id,
    createdBy: userID,
    text,
  };
  const admitted = await createAgentTurnStore(db).admit(
    cmd,
    { mode: "plan", conversationVersion: cur.version, modelId },
    (sql, turn) =>
      appendConversationEntry(sql, cur.id, {
        kind: "user-message",
        actor: "user",
        mode: "plan",
        body: cmd.text,
        payload: { commandId: cmd.commandId, turnId: turn.id },
        citations: [],
        inReplyToEntryId: null,
        requirementRevisionId: null,
        createdBy: userID,
      }).then(() => {}),
  );
  return { ...admitted, command: cmd, conversation: cur };
}

const withFixture = <T>(
  output: ProjectAgentOutput,
  run: (o: Fixture) => Promise<T>,
  opts: FixtureOpts = {},
) => withOwnedResource(() => createFixture(output, opts), run);

async function createFixture(output: ProjectAgentOutput, opts: FixtureOpts = {}) {
  const {
    failResponse = false,
    maxConnections = 10,
    searchQuery,
    searchSource,
    splitAnswer = false,
  } = opts;
  const iso = await kabiroProcess(),
    db = iso.connect(maxConnections);
  const [u, pid] = [uid(), uid()];
  const suffix = pid.slice(0, 8);
  const [release, requested, secondRequest, tail] = Array.from({ length: 4 }, () =>
    Promise.withResolvers<void>(),
  ) as [
    PromiseWithResolvers<void>,
    PromiseWithResolvers<void>,
    PromiseWithResolvers<void>,
    PromiseWithResolvers<void>,
  ];
  let reqs = 0;
  const requestedModels: string[] = [];
  const requestedBodies: string[] = [];
  const pending: Promise<unknown>[] = [];
  const common = {
    id: "chatcmpl-turn-regression",
    created: 1_789_423_600,
    model: "kabiro-turn-regression",
  };
  const model = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (new URL(req.url).pathname !== "/v1/chat/completions")
        return new Response("Not found", { status: 404 });
      const raw = await req.text();
      requestedBodies.push(raw);
      const body = JSON.parse(raw) as { stream?: boolean; model: string };
      reqs += 1;
      requestedModels.push(body.model);
      requested.resolve();
      if (reqs === 2) secondRequest.resolve();
      await release.promise;
      if (failResponse)
        return Response.json(
          { error: { message: "Injected lost provider outcome" } },
          { status: typeof failResponse === "number" ? failResponse : 503 },
        );
      if (body.stream && splitAnswer)
        return sseResponse(async (c) => {
          const send = (text: string, done = false) =>
            c.enqueue(
              sseChunk(common.id, { content: text }, done ? "stop" : null, undefined, common.model),
            );
          send('{"output":{"kind":"answer","message":"Hello');
          await tail.promise;
          send(' world","citations":[]}}');
          send("", true);
          c.enqueue(enc.encode("data: [DONE]\n\n"));
          c.close();
        });
      const searchOnly = reqs === 1 && searchQuery;
      return chatCompletionResponse(body.stream, common, {
        ...(searchOnly
          ? {
              toolCalls: [
                {
                  id: "owned-search",
                  type: "function",
                  function: {
                    name: "searchProject",
                    arguments: JSON.stringify({ query: searchQuery, source: searchSource }),
                  },
                },
              ],
            }
          : { content: JSON.stringify({ output }) }),
      });
    },
  });
  const env = {
    KABIRO_PLANNING_MODEL_BASE_URL: "",
    KABIRO_PLANNING_MODEL_API_KEY: "",
    KABIRO_MODEL_BASE_URL: `http://127.0.0.1:${model.port}/v1`,
    KABIRO_MODEL_API_KEY: "owned-test-model-not-a-credential",
    KABIRO_PROJECT_AGENT_MODEL: "kabiro-turn-regression",
  };
  const prevEnv = Object.keys(env).map((k) => [k, process.env[k]] as const);
  Object.assign(process.env, env);
  const controllers = new Set<ReturnType<typeof createProjectAgentController>>();

  async function dispose() {
    release.resolve();
    tail.resolve();
    await Promise.allSettled(pending);
    await Promise.all([...controllers].map((c) => c.shutdown()));
    await model.stop(true);
    for (const [k, v] of prevEnv)
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    try {
      await db.client.end();
    } finally {
      await iso.dispose();
    }
  }

  try {
    await db.client.begin((tx) =>
      seedProjectGraph(tx, {
        userId: u,
        userName: "Owned Turn Regression",
        email: `turn-${suffix}@kabiro.local`,
        projectId: pid,
        projectSlug: `turn-${suffix}`,
        projectName: "Owned Turn Regression",
        repositoryUrl: "https://example.invalid/turn-regression.git",
        membership: { role: "developer", manageProject: false },
      }),
    );
  } catch (cause) {
    await dispose();
    throw cause;
  }

  const ctrl = () => {
    const inst = createProjectAgentController(db);
    controllers.add(inst);
    return inst;
  };
  const entries = () =>
    db.client<Array<{ kind: string; body: string }>>`
      SELECT entry.kind,entry.body FROM kabiro.conversation_entry entry
      JOIN kabiro.ticket_conversation c ON c.id=entry.conversation_id WHERE c.project_id=${pid} ORDER BY entry.ordinal`;
  const turns = () =>
    db.client<Array<{ id: string; commandId: string; state: string; authority: unknown }>>`
      SELECT id,command_id AS "commandId",state,authority FROM kabiro.agent_turn WHERE project_id=${pid} ORDER BY created_at`;

  return {
    db,
    pid,
    u,
    ctrl,
    requested: requested.promise,
    secondRequest: secondRequest.promise,
    release: () => release.resolve(),
    releaseTail: () => tail.resolve(),
    requests: () => reqs,
    requestedModels,
    requestedBodies,
    track<P extends Promise<unknown>>(p: P): P {
      pending.push(p);
      return p;
    },
    send(
      text: string,
      o: {
        ctrl?: ReturnType<typeof createProjectAgentController> | undefined;
        ticketID?: string | undefined;
        commandID?: string | undefined;
        intent?: "requirements-interview" | undefined;
        pid?: string | undefined;
        callbacks?:
          | Parameters<ReturnType<typeof createProjectAgentController>["message"]>[6]
          | undefined;
      } = {},
    ) {
      return (o.ctrl ?? ctrl()).message(
        o.pid ?? pid,
        o.ticketID,
        text,
        u,
        o.commandID ?? uid(),
        o.intent,
        o.callbacks,
      );
    },
    addTicket(title: string, desc = "") {
      const id = uid();
      return db.client`INSERT INTO kabiro.ticket(id,project_id,title,description,created_by) VALUES(${id},${pid},${title},${desc},${u})`.then(
        () => id,
      );
    },
    addWiki(slug: string, title: string, body: string) {
      const id = uid();
      return db.client`INSERT INTO kabiro.knowledge_page(id,project_id,slug,title,current_body,generated_body,source_commit_sha,citations,created_by)
        VALUES(${id},${pid},${slug},${title},${body},${body},${"a".repeat(40)},'[]'::jsonb,${u})`.then(
        () => id,
      );
    },
    turns,
    firstTurnState: async () => (await turns())[0]?.state,
    expireTurn: () =>
      db.client`UPDATE kabiro.agent_turn SET owner_expires_at=clock_timestamp()-interval '1 second' WHERE project_id=${pid}`,
    entries,
    count: async (kind: string) => (await entries()).filter((e) => e.kind === kind).length,
    dispose,
  };
}

async function until(check: () => Promise<boolean>) {
  for (let i = 0; i < 250; i++) {
    if (await check()) return;
    await Bun.sleep(10);
  }
  throw new Error("Owned Project recovery assertion did not become true");
}

const pendingProject = (o: Fixture) =>
  admitPendingTurn(
    o.db,
    o.pid,
    o.u,
    "Recover this exact saved Project input",
    "kabiro-turn-regression",
  );

function withStreamHost<T>(
  slugPrefix: string,
  handler: (request: Request) => Promise<Response> | Response,
  run: (ctx: {
    base: string;
    cookie: string;
    userID: string;
    projectID: string;
    database: ReturnType<Awaited<ReturnType<typeof kabiroProcess>>["connect"]>;
    sendStream: (
      text: string,
      commandId: string,
      opts: Parameters<typeof streamConversation>[1],
      onEvent: Parameters<typeof streamConversation>[2],
    ) => ReturnType<typeof streamConversation>;
    onCleanup: (fn: () => Promise<void> | void) => void;
  }) => Promise<T>,
) {
  return withMockHttpServer(handler, ({ url: providerURL }) =>
    withOwnedResource(
      () =>
        kabiroProcess(undefined, {
          KABIRO_PROJECT_AGENT_MODEL: "owned-stream",
          KABIRO_MODEL_BASE_URL: `${providerURL}/v1`,
        }),
      async (isolated) => {
        const database = isolated.connect();
        const projectID = uid();
        const cleanups: Array<() => Promise<void> | void> = [];
        try {
          await isolated.start();
          const cookie = await isolated.signIn();
          const userID = (await authenticatedBootstrap(isolated.base, { cookie })).session.user.id;
          await seedProjectGraph(database.client, {
            existingUserId: userID,
            projectId: projectID,
            projectSlug: `${slugPrefix}-${projectID.slice(0, 8)}`,
            projectName: "Owned Stream",
            repositoryUrl: "https://example.invalid/stream.git",
            membership: false,
          });
          return await run({
            base: isolated.base,
            cookie,
            userID,
            projectID,
            database,
            sendStream: (text, commandId, opts, onEvent) =>
              streamConversation(
                (signal) =>
                  serverCall(
                    callKabiroFunction(
                      isolated.base,
                      "sendConversationMessage",
                      [projectID, { text, commandId }],
                      { cookie },
                      signal,
                    ),
                  ),
                opts,
                onEvent,
              ),
            onCleanup: (fn) => cleanups.push(fn),
          });
        } finally {
          for (const fn of cleanups.reverse()) await fn();
          await database.client.end();
        }
      },
    ),
  );
}

const splitSseStream = (
  id: string,
  prefix: string,
  prefixSent: PromiseWithResolvers<void>,
  release: PromiseWithResolvers<void>,
  suffix?: string,
) =>
  sseResponse(async (c) => {
    c.enqueue(sseChunk(id, { role: "assistant", content: prefix }));
    prefixSent.resolve();
    await release.promise;
    if (suffix !== undefined) {
      c.enqueue(sseChunk(id, { role: "assistant", content: suffix }));
      c.enqueue(sseChunk(id, {}, "stop", streamUsage));
      c.enqueue(enc.encode("data: [DONE]\n\n"));
    }
    c.close();
  });

const deadlineAfter = (trigger: Promise<unknown>, message: string, ms = 5000) =>
  trigger
    .then(() => Bun.sleep(ms))
    .then(() => {
      throw new Error(message);
    });

describe("Project Agent turns and recovery", () => {
  test.each([false, true])(
    "answering a planning question retains its original single-Ticket interview scope: %s",
    (singleTicket) =>
      withFixture(
        {
          kind: "round",
          message: "One unresolved decision",
          questions: [
            singleTicket
              ? selectQ(
                  "What should the follow-up include?",
                  [
                    ["views", "Private saved views", "Retain each person's filters."],
                    ["export", "Filtered CSV export", "Export only matching rows."],
                  ],
                  "multi-select",
                )
              : {
                  type: "free-text",
                  prompt: "What should the follow-up include?",
                  placeholder: "",
                },
          ],
          citations: [],
        },
        async (o) => {
          const ticketID = singleTicket
            ? await o.addTicket("Selected requirement", "One selected Ticket")
            : undefined;
          const c = o.ctrl();
          o.release();
          const first = await o.send(
            singleTicket ? "Clarify this Ticket" : "Plan an Epic with two related follow-ups",
            { ctrl: c, ticketID, intent: singleTicket ? "requirements-interview" : undefined },
          );
          const q = first?.entries.findLast((e) => e.kind === "question");
          if (!q) throw new Error("Missing planning question");
          await c.answer(
            o.pid,
            ticketID,
            q.id,
            { selectedOptionIds: [], customText: "Private saved views and filtered CSV export" },
            o.u,
            uid(),
          );
          expect(o.requests()).toBe(2);
          for (const body of o.requestedBodies)
            expect(body.includes("Explicit Interview for the selected Ticket:")).toBe(singleTicket);
        },
      ),
    30_000,
  );

  test(
    "each live answer snapshot validates account access once through its durable owner",
    () =>
      withFixture(
        { kind: "answer", message: "Hello world", citations: [] },
        async (o) => {
          const first = Promise.withResolvers<void>();
          let [reads, lockedReads, firstReads, firstLockedReads, secondReads] = [0, 0, 0, 0, -1];
          o.db.client.options.debug = (_c, query, params) => {
            if (query.includes('from "auth"."user"')) {
              expect(query).toContain('from "auth"."user" inner join "kabiro"."account_access"');
              expect(query).toContain('where "auth"."user"."id" = $1');
              expect(params).toEqual([o.u]);
              reads++;
              if (query.includes('where "auth"."user"."id" = $1 for share')) lockedReads++;
            }
          };
          o.release();
          const pending = o.track(
            o.send("Say hello", {
              callbacks: {
                admitted: () => {},
                answerText: (_t, text) => {
                  if (text === "Hello") {
                    [firstReads, firstLockedReads, reads] = [reads, lockedReads, 0];
                    first.resolve();
                  } else if (text === "Hello world") secondReads = reads;
                },
              },
            }),
          );
          void pending.catch(() => {});
          await Promise.race([
            first.promise,
            deadlineAfter(Promise.resolve(), "No first streamed snapshot"),
          ]);
          await Bun.sleep(50);
          o.releaseTail();
          await pending;
          expect(firstReads).toBeGreaterThanOrEqual(1);
          expect(firstLockedReads).toBeGreaterThanOrEqual(1);
          expect([secondReads, o.requests()]).toEqual([0, 1]);
        },
        { maxConnections: 1, splitAnswer: true },
      ),
    30_000,
  );

  test("a search snippet cannot authorize an unread Wiki citation or unsupported footnote", () => {
    const output: ProjectAgentOutput = {
      kind: "answer",
      message: "Unsupported conclusion.[^1]",
      citations: [],
    };
    return withFixture(
      output,
      async (o) => {
        const pageID = await o.addWiki("owned-wiki", "Owned Wiki", "A snippet is not a full read");
        output.citations.push({
          source: "knowledge",
          id: pageID,
          label: "Owned Wiki",
          reference: 1,
        });
        o.release();
        const res = await o.send("Explain Owned Wiki");
        expect([o.requests(), await o.firstTurnState()]).toEqual([2, "completed"]);
        const last = res?.entries.findLast((e) => e.kind === "agent-message");
        expect([last?.body, last?.citations]).toEqual(["Unsupported conclusion.", []]);
      },
      { searchQuery: "Owned Wiki" },
    );
  }, 30_000);

  test("Contributor citation filtering preserves the supported inline reference number", () => {
    const output: ProjectAgentOutput = {
      kind: "answer",
      message: "The Ticket describes the intended outcome.[^2]",
      citations: [],
    };
    return withFixture(output, async (o) => {
      const ticketID = await o.addTicket("Supported outcome", "A clear outcome");
      await o.db
        .client`UPDATE kabiro.project_membership SET role='product-contributor' WHERE project_id=${o.pid} AND user_id=${o.u}`;
      output.citations.push(
        {
          source: "code",
          id: o.pid,
          label: "Uninspected code",
          commitSha: "a".repeat(40),
          path: "src/private.ts",
        },
        { source: "ticket", id: ticketID, label: "Supported outcome" },
      );
      o.release();
      const res = await o.send("Explain this Ticket's intended outcome.", { ticketID });
      const last = res?.entries.findLast((e) => e.kind === "agent-message");
      expect(last?.body).toContain("[^2]");
      expect(last?.citations).toEqual([
        { source: "ticket", id: ticketID, label: "Supported outcome", reference: 2 },
      ]);
      expect(last?.payload["visibility"]).not.toBe("developer");
    });
  }, 30_000);

  test("a Ticket interview receives its admitted Ticket and immutable Spec context", () =>
    withFixture(
      {
        kind: "question",
        message: "One consequential product decision remains.",
        question: selectQ("What should the first run explain?", [
          ["workflow", "The product workflow", "Explain how to start the first task."],
          ["account", "Account setup", "Explain the initial account configuration."],
        ]),
        citations: [],
      },
      async (o) => {
        const ticketID = await o.addTicket(
          "Selected starter onboarding",
          "TICKET CONTEXT ONLY FOR THIS TICKET",
        );
        const revID = uid();
        const canonical = JSON.stringify({
          summary: "SPEC CONTEXT ONLY FOR THIS TICKET",
          acceptanceCriteria: ["First run is clear"],
          nonGoals: [],
        });
        await o.db
          .client`INSERT INTO kabiro.ticket_revision(id,ticket_id,kind,ordinal,canonical_content,content_digest,created_by)
          VALUES(${revID},${ticketID},'requirement',1,${canonical},${createHash("sha256").update(canonical).digest("hex")},${o.u})`;
        const c = o.ctrl(),
          commandID = uid();
        const response = o.track(
          o.send("Conduct a requirements interview", {
            ctrl: c,
            ticketID,
            commandID,
            intent: "requirements-interview",
          }),
        );
        await o.requested;
        for (const s of [
          ticketID,
          revID,
          "Selected starter onboarding",
          "TICKET CONTEXT ONLY FOR THIS TICKET",
          "SPEC CONTEXT ONLY FOR THIS TICKET",
        ])
          expect(o.requestedBodies[0]).toContain(s);
        const snaps = await o.db.client<Array<{ payload: Record<string, unknown> }>>`
          SELECT payload FROM kabiro.conversation_entry WHERE kind='user-message' AND conversation_id IN (SELECT id FROM kabiro.ticket_conversation WHERE ticket_id=${ticketID})`;
        expect(snaps[0]?.payload["ticketContext"]).toMatchObject({
          id: ticketID,
          revisionId: revID,
        });
        expect(snaps[0]?.payload["intent"]).toBe("requirements-interview");
        await o.db
          .client`UPDATE kabiro.ticket SET title='Changed after admission' WHERE id=${ticketID}`;
        o.release();
        await response;
        await o.send("Conduct a requirements interview", {
          ctrl: c,
          ticketID,
          commandID,
          intent: "requirements-interview",
        });
        expect(o.requests()).toBe(1);
        const frozen = await o.db.client<
          Array<{ payload: Record<string, unknown> }>
        >`SELECT payload FROM kabiro.conversation_entry WHERE payload->>'commandId'=${commandID}`;
        expect(frozen[0]?.payload["ticketContext"]).toEqual(snaps[0]?.payload["ticketContext"]);
      },
    ));

  test("the unified Project search preserves the requested source filter through the controller", () =>
    withFixture(
      answer,
      async (o) => {
        const pageID = await o.addWiki("release-guide", "Release guide", "Owned Wiki");
        const ticketID = await o.addTicket("Release guide");
        o.release();
        await o.send("Read the Release guide Wiki");
        expect(o.requests()).toBe(2);
        const tools = JSON.stringify(
          JSON.parse(o.requestedBodies[1] ?? "{}").messages.filter(
            (m: { role: string }) => m.role === "tool",
          ),
        );
        expect(tools).toContain(pageID);
        expect(tools).not.toContain(ticketID);
      },
      { searchQuery: "Release guide", searchSource: "knowledge" },
    ));

  test("Project permission loss fails without publishing or continuing paid work", () =>
    withFixture(
      answer,
      async (o) => {
        const pending = o.track(o.send("Research this Project"));
        await o.requested;
        await o.db.client`UPDATE kabiro.account_access SET disabled_at=now() WHERE user_id=${o.u}`;
        o.release();
        await expect(pending).rejects.toThrow();
        expect(await o.firstTurnState()).toBe("failed");
        expect(
          (
            await o.db
              .client`SELECT outcome_summary FROM kabiro.agent_turn WHERE project_id=${o.pid}`
          )[0]?.["outcome_summary"],
        ).toContain("authority");
        expect([o.requests(), await o.count("agent-message")]).toEqual([1, 0]);
        await o.ctrl().recover();
        expect(o.requests()).toBe(1);
      },
      { searchQuery: "Any source" },
    ));

  test.each([401, 429])(
    "Project provider %d is a definite failure and is never retried",
    (status) =>
      withFixture(
        answer,
        async (o) => {
          const commandID = uid();
          o.release();
          await expect(o.send("One request", { commandID })).rejects.toThrow();
          expect(await o.firstTurnState()).toBe("failed");
          await o.send("One request", { commandID });
          expect([o.requests(), await o.count("agent-message")]).toEqual([1, 0]);
        },
        { failResponse: status },
      ),
  );

  test("an explicit Stop remains stopped when native inference returns late", () =>
    withFixture(answer, async (o) => {
      const pending = o.track(o.send("An admitted request"));
      await o.requested;
      await o.db
        .client`UPDATE kabiro.agent_turn SET state='stopped',owner_token=NULL,owner_expires_at=NULL WHERE project_id=${o.pid}`;
      o.release();
      await expect(pending).rejects.toThrow();
      expect([await o.firstTurnState(), await o.count("agent-message")]).toEqual(["stopped", 0]);
      await o.ctrl().recover();
      expect(o.requests()).toBe(1);
    }));

  test("a custom choice answer replans instead of publishing an obsolete prefetched question", () =>
    withFixture(
      {
        kind: "question",
        message: "Clarify the changed scope",
        question: {
          type: "free-text",
          prompt: "Which external users need access?",
          placeholder: "Users",
        },
        citations: [],
      },
      async (o) => {
        const c = o.ctrl();
        const conv = await o.db.client.begin((sql) =>
          ensureConversationIn(sql, o.pid, undefined, o.u),
        );
        const firstQ = selectQ("Who uses this?", [
          ["internal", "Internal users", "Company accounts only"],
          ["dev", "Developers", "Development staff only"],
        ]);
        const obsolete = {
          type: "free-text" as const,
          prompt: "Which company department?",
          placeholder: "Department",
        };
        const entry = await appendPlanEntry(o.db, conv.id, {
          kind: "question",
          actor: "project-agent",
          body: firstQ.prompt,
          payload: {
            question: firstQ,
            roundId: uid(),
            roundQuestions: [firstQ, obsolete],
            roundIndex: 0,
          },
        });
        o.release();
        const cmdID = uid();
        const ans = { selectedOptionIds: [], customText: "External customers instead" };
        const res = await c.answer(o.pid, undefined, entry.id, ans, o.u, cmdID);
        expect(o.requests()).toBe(1);
        expect(res?.entries.filter((i) => i.kind === "question").map((i) => i.body)).toEqual([
          firstQ.prompt,
          "Which external users need access?",
        ]);
        expect(res?.entries.filter((i) => i.kind === "answer")).toHaveLength(1);
        expect(o.requestedBodies[0]).toContain("External customers instead");
        await c.answer(o.pid, undefined, entry.id, ans, o.u, cmdID);
        expect(o.requests()).toBe(1);
      },
    ));

  test("Project startup recovery dispatches saved pending input once with its admitted model", () =>
    withFixture(answer, async (o) => {
      const admitted = await pendingProject(o);
      process.env["KABIRO_PROJECT_AGENT_MODEL"] = "changed-default";
      o.release();
      await Promise.all([o.ctrl().recover(), o.ctrl().recover()]);
      await until(async () => (await o.firstTurnState()) === "completed");
      expect([
        o.requests(),
        o.requestedModels,
        await o.count("user-message"),
        await o.count("agent-message"),
      ]).toEqual([1, ["kabiro-turn-regression"], 1, 1]);
      expect((await o.turns())[0]?.id).toBe(admitted.turn.id);
      await o.ctrl().recover();
      expect(o.requests()).toBe(1);
    }));

  test("Project startup recovery quarantines expired dispatch without replaying inference or late output", () =>
    withFixture(answer, async (o) => {
      const orig = o.track(o.send("Original paid boundary"));
      await o.requested;
      await o.expireTurn();
      await o.ctrl().recover();
      await until(async () => (await o.firstTurnState()) === "uncertain");
      expect(o.requests()).toBe(1);
      o.release();
      await expect(orig).rejects.toMatchObject({ code: "conflict" });
      expect(await o.count("agent-message")).toBe(0);
      await o.ctrl().recover();
      expect([o.requests(), await o.firstTurnState()]).toEqual([1, "uncertain"]);
      await o.send("Explicit new attempt");
      expect(o.requests()).toBe(2);
      expect((await o.turns()).map((t) => t.state)).toEqual(["uncertain", "completed"]);
    }));

  test.each([
    { startup: false, label: "direct dispatch" },
    { startup: true, label: "pending startup" },
  ])(
    "Project live recovery observes lease loss without requiring a process restart ($label)",
    ({ startup }) =>
      withFixture(answer, async (o) => {
        const sleep = timers.setTimeout;
        const waiting = spyOn(timers, "setTimeout").mockImplementation((d, v, opt) =>
          sleep(Math.min(d ?? 0, 25), v, opt),
        );
        let orig: Promise<unknown> | undefined;
        try {
          if (startup) {
            await pendingProject(o);
            await o.ctrl().recover();
          } else {
            orig = o.track(o.send("Keep observing this admitted execution"));
            void orig.catch(() => {});
          }
          await o.requested;
          await o.expireTurn();
          await until(async () => (await o.firstTurnState()) === "uncertain");
          expect(o.requests()).toBe(1);
          o.release();
          if (orig) await expect(orig).rejects.toMatchObject({ code: "conflict" });
          expect([await o.count("agent-message"), await o.firstTurnState()]).toEqual([
            0,
            "uncertain",
          ]);
        } finally {
          waiting.mockRestore();
        }
      }),
  );

  test.each(["conversation-drift", "persisted-stop", "missing-api-key"] as const)(
    "Project startup recovery never dispatches pending input on %s",
    (scenario) =>
      withFixture(answer, async (o) => {
        const { turn } = await pendingProject(o);
        if (scenario === "conversation-drift")
          await o.db
            .client`UPDATE kabiro.ticket_conversation SET version=version+1 WHERE project_id=${o.pid}`;
        else if (scenario === "persisted-stop")
          await o.db
            .client`UPDATE kabiro.agent_turn SET state='stopped',owner_token=NULL,owner_expires_at=NULL,outcome_summary='Owned persisted Stop' WHERE id=${turn.id}`;
        else delete process.env["KABIRO_MODEL_API_KEY"];
        await o.ctrl().recover();
        const expectedState = scenario === "persisted-stop" ? "stopped" : "failed";
        await until(async () => (await o.firstTurnState()) === expectedState);
        expect([o.requests(), await o.count("user-message")]).toEqual([0, 1]);
        if (scenario === "persisted-stop")
          expect(await createAgentTurnStore(o.db).claimPending(turn.id)).toBeNull();
        if (scenario === "missing-api-key") {
          process.env["KABIRO_MODEL_API_KEY"] = "owned-test-model-not-a-credential";
          await o.ctrl().recover();
          expect(o.requests()).toBe(0);
        }
      }),
  );

  test("Project startup recovery waits for a pending lease instead of stealing or losing input", () =>
    withFixture(answer, async (o) => {
      const { turn } = await pendingProject(o);
      const store = createAgentTurnStore(o.db);
      const owner = await store.claimPending(turn.id, 300);
      if (!owner?.ownerToken) throw new Error("Owned pending lease required");
      o.release();
      await o.ctrl().recover();
      expect([(await store.get(turn.id))?.ownerToken, o.requests()]).toEqual([owner.ownerToken, 0]);
      await until(async () => (await o.firstTurnState()) === "completed");
      expect(o.requests()).toBe(1);
    }));

  test("Project startup recovery retains pending intent beyond its first observation window", () =>
    withFixture(answer, async (o) => {
      const sleep = timers.setTimeout;
      const leaseBoundary = Promise.withResolvers<void>();
      let simulatedWait = 0,
        expired = false;
      let waiting: ReturnType<typeof spyOn> | undefined;
      try {
        const { turn } = await pendingProject(o);
        const owner = await createAgentTurnStore(o.db).claimPending(turn.id, 60_000);
        if (!owner?.ownerToken) throw new Error("Owned pending lease required");
        waiting = spyOn(timers, "setTimeout").mockImplementation(async (d, v, opt) => {
          opt?.signal?.throwIfAborted();
          if (!expired && typeof d === "number" && d >= 1_000) {
            simulatedWait += d;
            if (simulatedWait >= 60_000) {
              expect(
                await o.db
                  .client`UPDATE kabiro.agent_turn SET owner_expires_at=clock_timestamp()-interval '1 second' WHERE id=${turn.id} AND owner_token=${owner.ownerToken} RETURNING id`,
              ).toHaveLength(1);
              expired = true;
              leaseBoundary.resolve();
            }
            return sleep(0, v, opt);
          }
          return sleep(d, v, opt);
        });
        o.release();
        await o.ctrl().recover();
        await Promise.race([
          leaseBoundary.promise,
          sleep(5_000, undefined, { ref: false }).then(() => {
            throw new Error("Owned recovery did not observe the simulated lease boundary");
          }),
        ]);
        await until(async () => (await o.firstTurnState()) === "completed");
        expect(expired).toBe(true);
        expect(simulatedWait).toBeGreaterThanOrEqual(60_000);
        expect([o.requests(), (await o.turns())[0]?.id]).toEqual([1, turn.id]);
      } finally {
        waiting?.mockRestore();
      }
    }));

  test("Project startup recovery cannot quarantine or repeat a live provider owner", () =>
    withFixture(answer, async (o) => {
      const orig = o.track(o.send("Live owner"));
      await o.requested;
      const turn = (await o.turns())[0];
      if (!turn) throw new Error("Owned live Turn required");
      expect(await createAgentTurnStore(o.db).quarantineExpiredProject(turn.id)).toBe(false);
      await o.ctrl().recover();
      await Bun.sleep(30);
      expect([await o.firstTurnState(), o.requests()]).toEqual(["dispatching", 1]);
      o.release();
      await orig;
      expect(await o.firstTurnState()).toBe("completed");
    }));

  test("a rejected competing Project prompt does not append unadmitted input", () =>
    withFixture(answer, async (o) => {
      const c = o.ctrl();
      const first = o.track(o.send("First prompt", { ctrl: c }));
      await o.requested;
      const [second] = await Promise.allSettled([o.send("Competing prompt", { ctrl: c })]);
      expect(second?.status).toBe("rejected");
      o.release();
      await first;
      expect(
        (await o.entries()).filter((e) => e.kind === "user-message").map((e) => e.body),
      ).toEqual(["First prompt"]);
      expect(o.requests()).toBe(1);
    }));

  test("independent controllers cannot both dispatch work for one Conversation", () =>
    withFixture(answer, async (o) => {
      const first = o.track(o.send("First owner"));
      await o.requested;
      const second = o.track(o.send("Second owner"));
      await Promise.race([o.secondRequest, second.catch(() => undefined)]);
      o.release();
      const res = await Promise.allSettled([first, second]);
      expect([
        o.requests(),
        res.filter((r) => r.status === "fulfilled").length,
        await o.count("user-message"),
      ]).toEqual([1, 1, 1]);
    }));

  test.each([
    {
      name: "a late Plan question cannot publish after conversation authority advances",
      delta: 1,
      searchQuery: "Any source" as string | undefined,
      expectConflict: false,
    },
    {
      name: "advancing conversation version does not restore an earlier turn's authority",
      delta: 2,
      searchQuery: undefined,
      expectConflict: true,
    },
  ])("$name", ({ delta, searchQuery, expectConflict }) =>
    withFixture(
      {
        kind: "question",
        message: "Late decision",
        question: { type: "free-text", prompt: "What changes?", placeholder: "Answer" },
        citations: [],
      },
      async (o) => {
        const pending = o.track(o.send("Plan this"));
        await o.requested;
        await o.db
          .client`UPDATE kabiro.ticket_conversation SET version=version+${delta} WHERE project_id=${o.pid}`;
        o.release();
        if (expectConflict) await expect(pending).rejects.toMatchObject({ code: "conflict" });
        else await Promise.allSettled([pending]);
        expect([await o.count("question"), o.requests(), await o.firstTurnState()]).toEqual([
          0,
          1,
          "failed",
        ]);
      },
      { searchQuery },
    ),
  );

  test(
    "the same authenticated Project command replays before and after completion",
    () =>
      withFixture(answer, async (o) => {
        const commandID = uid();
        const first = o.track(o.send("One command", { commandID }));
        await o.requested;
        await o.send("One command", { commandID });
        o.release();
        await first;
        process.env["KABIRO_PROJECT_AGENT_MODEL"] = "changed-default";
        await o.send("One command", { commandID });
        expect([o.requests(), await o.count("user-message")]).toEqual([1, 1]);
        expect([...(await o.turns())]).toMatchObject([
          {
            commandId: commandID,
            state: "completed",
            authority: { modelId: "kabiro-turn-regression" },
          },
        ]);
        const usage = await o.db.client<
          Array<{
            purpose: string;
            outcome: string;
            steps: number;
            input_tokens: string;
            output_tokens: string;
            has_unknown: boolean;
          }>
        >`SELECT purpose,outcome,steps,input_tokens::text,output_tokens::text,has_unknown FROM kabiro.usage_operation WHERE project_id=${o.pid}`;
        expect(usage).toHaveLength(1);
        expect(usage[0]).toMatchObject({
          purpose: "requirements",
          outcome: "completed",
          steps: 1,
          input_tokens: "0",
          output_tokens: "1",
          has_unknown: true,
        });
        await expect(o.send("Changed input", { commandID })).rejects.toMatchObject({
          code: "conflict",
        });
        await expect(o.send("One command", { pid: uid(), commandID })).rejects.toMatchObject({
          code: "conflict",
        });
      }),
    30_000,
  );

  test("replay of a draft bound to a Ticket does not create another draft or Requirement", () =>
    withFixture(
      {
        kind: "requirement",
        message: "A bounded proposal.",
        citations: [],
        ticket: { title: "Owned admission proposal", description: "One change" },
        requirement: {
          summary: "One change",
          acceptanceCriteria: ["One recorded proposal"],
          nonGoals: [],
        },
      },
      async (o) => {
        const commandID = uid();
        o.release();
        const first = await o.send("Propose this", { commandID });
        const replay = await o.send("Propose this", { commandID });
        expect([replay?.id, replay?.ticketId, o.requests(), await o.count("requirement")]).toEqual([
          first?.id,
          first?.ticketId,
          1,
          1,
        ]);
        expect(
          await o.db.client`SELECT id FROM kabiro.ticket_conversation WHERE project_id=${o.pid}`,
        ).toHaveLength(1);
      },
    ));

  test("an unavailable model retains admitted input but never dispatches", () =>
    withFixture(answer, async (o) => {
      const commandID = uid();
      delete process.env["KABIRO_MODEL_API_KEY"];
      await expect(o.send("Saved intent", { commandID })).rejects.toMatchObject({
        code: "unavailable",
        status: 503,
      });
      expect(await o.count("user-message")).toBe(1);
      expect([...(await o.turns())]).toMatchObject([{ commandId: commandID, state: "failed" }]);
      await o.send("Saved intent", { commandID });
      expect(o.requests()).toBe(0);
    }));

  test("an unknown provider outcome requires a new explicit command rather than replay", () =>
    withFixture(
      answer,
      async (o) => {
        const commandID = uid();
        o.release();
        await expect(o.send("One request", { commandID })).rejects.toThrow();
        expect([...(await o.turns())]).toMatchObject([
          { commandId: commandID, state: "uncertain" },
        ]);
        await o.send("One request", { commandID });
        expect(o.requests()).toBe(1);
        await expect(o.send("One request")).rejects.toThrow();
        expect(o.requests()).toBe(2);
      },
      { failResponse: true },
    ));

  test("a known local structured-output rejection is failed, not an unknown provider outcome", () =>
    withFixture({ ...answer, message: "" }, async (o) => {
      const commandID = uid();
      o.release();
      await expect(o.send("Retain this input", { commandID })).rejects.toMatchObject({
        name: "ProjectAgentOutputError",
      });
      expect([...(await o.turns())]).toMatchObject([{ commandId: commandID, state: "failed" }]);
      expect(await o.count("user-message")).toBe(1);
      expect((await o.ctrl().get(o.pid, undefined, o.u))?.turn?.summary).toBe(
        "The Project Agent returned an invalid response. Your input is saved. Validation: output.message: too_small",
      );
      await o.send("Retain this input", { commandID });
      await o.ctrl().recover();
      expect(o.requests()).toBe(1);
    }));

  test.each(["input", "requests"] as const)(
    "a serialized native %s bound exposes a definite saved failure, never an unknown command",
    (bound) =>
      withFixture(answer, async (o) => {
        const commandID = uid();
        const adapter = await import("../../apps/kabiro/src/agents/orchestrator/adapter");
        const gen = spyOn(adapter, "generateProjectResponse").mockRejectedValue({
          name: "WrappedNativeError",
          message: "Private provider detail must not reach the caller",
          cause: {
            name: "ModelExecutionBoundError",
            message: `Model ${bound} bound reached. No additional provider request was started.`,
          },
        });
        try {
          const c = o.ctrl();
          const failure = await o
            .send("Preserve the authored scope", { ctrl: c, commandID })
            .catch((e: unknown) => e);
          expect(failure).toMatchObject({ name: "CommandError", code: "unavailable", status: 503 });
          if (!(failure instanceof Error)) throw new Error("Missing public command error");
          expect(failure.message).toContain(
            bound === "input" ? "model input limit" : "model request allowance",
          );
          expect(failure.message).not.toContain("Private provider detail");
          expect(failure.message).not.toContain("unconfirmed");
          expect([...(await o.turns())]).toMatchObject([{ commandId: commandID, state: "failed" }]);
          expect((await c.get(o.pid, undefined, o.u))?.turn?.summary).toBe(failure.message);
          expect(await o.count("user-message")).toBe(1);
          await o.send("Preserve the authored scope", { ctrl: c, commandID });
          await c.recover();
          expect(gen).toHaveBeenCalledTimes(1);
          expect(o.requests()).toBe(0);
        } finally {
          gen.mockRestore();
        }
      }),
  );

  test("interview answers are admitted once and invalid answers leave no turn or input", () =>
    withFixture(
      {
        kind: "question",
        message: "One question",
        citations: [],
        question: selectQ("Which option?", [
          ["one", "One", ""],
          ["two", "Two", ""],
        ]),
      },
      async (o) => {
        o.release();
        const first = await o.send("Plan");
        const qID = first?.entries.find((e) => e.kind === "question")?.id;
        if (!qID) throw new Error("Question required");
        const reply = (selectedOptionIds: string[], commandID = uid()) =>
          o
            .ctrl()
            .answer(o.pid, undefined, qID, { selectedOptionIds, customText: "" }, o.u, commandID);
        await expect(reply(["not-allowed"])).rejects.toThrow("unknown option");
        expect([(await o.turns()).length, await o.count("answer")]).toEqual([1, 0]);
        const commandID = uid();
        await Promise.all(Array.from({ length: 4 }, () => reply(["one"], commandID)));
        expect([o.requests(), await o.count("answer")]).toEqual([2, 1]);
        await expect(reply(["one"])).rejects.toMatchObject({ code: "conflict" });
        expect(await o.turns()).toHaveLength(2);
      },
    ));

  test("Interview supersession compares exact nullable context identity", () =>
    withFixture(answer, async (o) => {
      const c = o.ctrl();
      o.release();
      const root = await o.db.client.begin((sql) =>
        ensureConversationIn(sql, o.pid, undefined, o.u),
      );
      const ctxID = (await c.newConversation(o.pid, undefined, o.u, uid()))?.contextId;
      if (!ctxID) throw new Error("Research context required");
      const addQ = (contextId?: string) =>
        appendPlanEntry(o.db, root.id, {
          kind: "question",
          actor: "project-agent",
          body: "Keep the manual scope?",
          payload: {
            question: {
              type: "free-text",
              prompt: "Keep the manual scope?",
              placeholder: "Answer",
            },
          },
          ...(contextId ? { contextId } : {}),
        });
      const addDir = (contextId?: string, intent?: string) =>
        appendPlanEntry(o.db, root.id, {
          kind: "user-message",
          actor: "user",
          body: "Separate authored direction",
          payload: { ...(intent ? { intent } : {}) },
          createdBy: o.u,
          ...(contextId ? { contextId } : {}),
        });
      const respond = (id: string, contextId?: string) =>
        c.answer(
          o.pid,
          undefined,
          id,
          { selectedOptionIds: [], customText: "Keep it manual" },
          o.u,
          uid(),
          contextId,
        );
      const orig = await addQ();
      await addDir(ctxID);
      expect(o.requests()).toBe(0);
      await respond(orig.id);
      const cur = await addQ(ctxID);
      await addDir();
      await expect(respond(cur.id)).rejects.toThrow("question not found");
      await respond(cur.id, ctxID);
      const obs = await addQ(ctxID);
      await addDir(ctxID, "requirements-interview");
      await expect(respond(obs.id, ctxID)).rejects.toThrow("direction changed");
      expect([o.requests(), await o.count("answer"), (await o.turns()).length]).toEqual([2, 2, 2]);
    }));

  test(
    "a long Project request renews ownership without holding a database connection",
    () =>
      withFixture(
        answer,
        async (o) => {
          const pending = o.track(o.send("Long request"));
          await o.requested;
          const readOwner = () =>
            o.db.client<
              Array<{ expires: number; token: string }>
            >`SELECT (extract(epoch FROM owner_expires_at)*1000)::float8 AS expires,owner_token AS token FROM kabiro.agent_turn WHERE project_id=${o.pid}`;
          const [before] = await readOwner();
          if (!before) throw new Error("Owned turn required");
          await Bun.sleep(10_300);
          const [after] = await readOwner();
          expect(after?.token).toBe(before.token);
          expect(after?.expires).toBeGreaterThan(before.expires);
          o.release();
          await pending;
          expect([...(await o.turns())]).toMatchObject([{ state: "completed" }]);
        },
        { maxConnections: 1 },
      ),
    30_000,
  );
});

describe("Project Agent process SIGKILL recovery", () => {
  test("actual Kabiro startup recovers Project input and never replays dispatched inference after SIGKILL", async () => {
    const requests: string[] = [];
    const release = Promise.withResolvers<void>();
    let holdNext = false;
    try {
      await withMockHttpServer(
        async (request) => {
          if (new URL(request.url).pathname !== "/v1/chat/completions")
            return new Response("Not found", { status: 404 });
          const body = (await request.json()) as { model: string; stream?: boolean };
          requests.push(body.model);
          if (holdNext) {
            holdNext = false;
            await release.promise;
          }
          return chatCompletionResponse(
            body.stream,
            { id: "chatcmpl_owned_process", created: 1, model: body.model },
            {
              content: JSON.stringify({
                output: { kind: "answer", message: "Owned Kabiro-process response", citations: [] },
              }),
            },
          );
        },
        ({ url: modelOrigin }) =>
          withOwnedResource(
            () =>
              kabiroProcess(undefined, {
                KABIRO_MODEL_BASE_URL: `${modelOrigin}/v1`,
                KABIRO_MODEL_API_KEY: "owned-process-model-not-a-secret",
                KABIRO_PROJECT_AGENT_MODEL: "changed-process-default",
              }),
            async (owned) => {
              const { id, base, processes } = owned;
              const db = owned.connect();
              const kill = async (child: ReturnType<typeof Bun.spawn>) => {
                await owned.kill(child);
                expect(child.signalCode).toBe("SIGKILL");
              };
              try {
                const initial = await owned.start();
                const cookie = await owned.signIn();
                const [actor] = await db.client<
                  { id: string }[]
                >`SELECT id FROM auth."user" WHERE email=${`owned-${id}@kabiro.local`}`;
                if (!actor) throw new Error("Owned process actor missing");
                expect(cookie.length).toBeGreaterThan(0);
                const projectID = uid();
                await seedProjectGraph(db.client, {
                  existingUserId: actor.id,
                  projectId: projectID,
                  projectSlug: `owned-${id}`,
                  projectName: "Owned process Project",
                  repositoryUrl: "https://example.invalid/owned-process.git",
                  membership: false,
                });
                const store = createAgentTurnStore(db);
                await kill(initial);

                const admitted = await admitPendingTurn(
                  db,
                  projectID,
                  actor.id,
                  "Recover this saved process input",
                  "admitted-process-model",
                );
                const recovered = await owned.start();
                expect(recovered.pid).not.toBe(initial.pid);
                await eventually(
                  () => store.get(admitted.turn.id),
                  (t) => t?.state === "completed",
                  "Owned Kabiro-process recovery timed out",
                  45_000,
                );
                expect(requests).toEqual(["admitted-process-model"]);
                const headers = { "content-type": "application/json", origin: base, cookie };
                expect(
                  (
                    await conversationCommand(
                      base,
                      projectID,
                      { commandId: admitted.command.commandId, text: admitted.command.text },
                      headers,
                    )
                  ).id,
                ).toBe(admitted.conversation.id);
                expect(requests).toHaveLength(1);

                holdNext = true;
                const lostCommand = uid();
                const lostResponse = conversationCommand(
                  base,
                  projectID,
                  { commandId: lostCommand, text: "Held process input" },
                  headers,
                  AbortSignal.timeout(45_000),
                ).then(
                  () => "returned",
                  () => "lost",
                );
                await eventually(
                  async () => requests.length,
                  (n) => n === 2,
                  "Owned Kabiro-process recovery timed out",
                  45_000,
                );
                const dispatched = await store.getByCommand(lostCommand);
                expect(dispatched?.state).toBe("dispatching");
                if (!dispatched) throw new Error("Owned dispatched Turn missing");
                const expiry = new Date(dispatched.ownerExpiresAt ?? 0).getTime();
                await kill(recovered);
                expect(await lostResponse).toBe("lost");
                const restarted = await owned.start();
                expect(restarted.pid).not.toBe(recovered.pid);
                expect(requests).toHaveLength(2);
                await eventually(
                  () => store.get(dispatched.id),
                  (t) => t?.state === "uncertain",
                  "Owned Kabiro-process recovery timed out",
                  45_000,
                );
                expect(Date.now()).toBeGreaterThanOrEqual(expiry);
                release.resolve();
                expect(requests).toHaveLength(2);

                const historyResponse = await callKabiroFunction(
                  base,
                  "getConversation",
                  [projectID],
                  headers,
                );
                expect(historyResponse).toMatchObject({ ok: true });
                const history = (await serverCall(Promise.resolve(historyResponse))) as {
                  entries: Array<{ kind: string; body: string }>;
                };
                expect([
                  history.entries.filter((e) => e.kind === "user-message").length,
                  history.entries.filter((e) => e.kind === "agent-message").length,
                ]).toEqual([2, 1]);
                expect(
                  (
                    await conversationCommand(
                      base,
                      projectID,
                      { commandId: uid(), text: "Explicit process retry" },
                      headers,
                    )
                  ).id,
                ).toBe(admitted.conversation.id);
                expect(requests).toEqual([
                  "admitted-process-model",
                  "changed-process-default",
                  "changed-process-default",
                ]);
                expect((await store.get(dispatched.id))?.state).toBe("uncertain");
                console.log("Owned real Kabiro Project recovery passed", {
                  generations: processes.length,
                  providerRequests: requests.length,
                  naturalLeaseExpiry: true,
                  fullRuntime: false,
                  genuineInference: false,
                });
              } finally {
                await owned.shutdown();
                await db.client.end();
              }
            },
          ),
      );
    } finally {
      release.resolve();
    }
  }, 90_000);
});

describe("Project Agent streaming and orchestration", () => {
  test.each(["complete", "disconnect", "invalid", "revoked"] as const)(
    "Project answer stream: %s",
    (outcome) => {
      const [release, prefixSent] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      let requests = 0;
      return withStreamHost(
        "stream",
        async (request) => {
          requests++;
          expect(((await request.json()) as { stream: boolean }).stream).toBe(true);
          return splitSseStream(
            "owned-stream",
            '{"output":{"kind":"answer","message":"**Hello**',
            prefixSent,
            release,
            outcome === "invalid"
              ? ' world[^1]","citations":[{"source":"knowledge","id":"not-a-uuid","label":"Invalid citation","reference":1}]}}'
              : ' world","citations":[]}}',
          );
        },
        async ({ userID, projectID, database, sendStream, onCleanup }) => {
          const commandId = uid();
          const firstText = Promise.withResolvers<string>();
          const abort = new AbortController();
          const pending = sendStream("Say hello", commandId, { signal: abort.signal }, (e) => {
            if (e.type === "answer") firstText.resolve(e.text);
          });
          void pending.catch(() => {});
          onCleanup(async () => {
            release.resolve();
            await pending.catch(() => {});
          });
          expect(
            await Promise.race([
              firstText.promise,
              pending.then(() => {
                throw new Error("The message completed without provisional text");
              }),
              deadlineAfter(prefixSent.promise, "No live answer before completion"),
            ]),
          ).toBe("**Hello**");
          const entryKinds = async () =>
            (
              await database.client`SELECT kind FROM kabiro.conversation_entry entry JOIN kabiro.ticket_conversation conversation ON conversation.id=entry.conversation_id WHERE conversation.project_id=${projectID} ORDER BY ordinal`
            ).map((e) => e["kind"]);
          expect(await entryKinds()).toEqual(["user-message"]);
          if (outcome === "disconnect") abort.abort();
          if (outcome === "revoked")
            await database.client`UPDATE kabiro.account_access SET administrator_since=NULL WHERE user_id=${userID}`;
          release.resolve();
          if (outcome === "complete")
            expect(await pending).toMatchObject({
              entries: [
                { kind: "user-message" },
                { kind: "agent-message", body: "**Hello** world" },
              ],
            });
          else await expect(pending).rejects.toThrow();
          const state = await eventually(
            async () =>
              (
                await database.client`SELECT state FROM kabiro.agent_turn WHERE command_id=${commandId}`
              )[0]?.["state"],
            (v) => v === "completed" || v === "failed",
            "Owned streaming turn did not settle",
          );
          expect(state).toBe(
            outcome === "invalid" || outcome === "revoked" ? "failed" : "completed",
          );
          expect(await entryKinds()).toEqual(
            state === "completed" ? ["user-message", "agent-message"] : ["user-message"],
          );
          expect(requests).toBe(1);
        },
      );
    },
    60_000,
  );

  test("Project answer stream: disconnect then observeConversationTurn replays cached chunks and completes without replaying inference", () => {
    const [release, prefixSent] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    let requests = 0;
    return withStreamHost(
      "resume",
      () => {
        requests++;
        return splitSseStream(
          "owned-resumable",
          '{"output":{"kind":"answer","message":"**Resumable**',
          prefixSent,
          release,
          ' reply","citations":[]}}',
        );
      },
      async ({ base, cookie, projectID, sendStream, onCleanup }) => {
        const firstAbort = new AbortController();
        const [admittedTurn, firstText] = [
          Promise.withResolvers<string>(),
          Promise.withResolvers<string>(),
        ];
        const pending = sendStream("Resume me", uid(), { signal: firstAbort.signal }, (e) => {
          if (e.type === "admitted") admittedTurn.resolve(e.turnId);
          if (e.type === "answer") firstText.resolve(e.text);
        });
        void pending.catch(() => {});
        let detachObserve: (() => void) | undefined;
        onCleanup(async () => {
          detachObserve?.();
          release.resolve();
          await pending.catch(() => {});
        });
        const turnId = await admittedTurn.promise;
        expect(await firstText.promise).toBe("**Resumable**");
        firstAbort.abort();
        await expect(pending).rejects.toThrow();

        const replayedPrefix = Promise.withResolvers<string>();
        const observedAnswers: string[] = [];
        const completed = Promise.withResolvers<{ entries: { kind: string; body: string }[] }>();
        detachObserve = observeConversationStream(
          {
            signal: AbortSignal.timeout(15_000),
            onAnswer: (_id, text) => {
              observedAnswers.push(text);
              if (text === "**Resumable**") replayedPrefix.resolve(text);
            },
            onComplete: (view) => completed.resolve(view),
          },
          (signal) =>
            serverCall(
              callKabiroFunction(
                base,
                "observeConversationTurn",
                [projectID, { turnId }],
                { cookie },
                signal,
              ),
            ),
        );
        expect(
          await Promise.race([
            replayedPrefix.promise,
            deadlineAfter(prefixSent.promise, "Cached prefix was not replayed"),
          ]),
        ).toBe("**Resumable**");
        release.resolve();
        const finalView = await completed.promise;
        expect(observedAnswers.at(-1)).toBe("**Resumable** reply");
        expect(finalView).toMatchObject({
          entries: [
            { kind: "user-message" },
            { kind: "agent-message", body: "**Resumable** reply" },
          ],
        });
        expect(requests).toBe(1);
      },
    );
  }, 60_000);

  test("stopConversationTurn settles an active Project Agent turn cleanly and streams progress before stop", () => {
    const [release, prefixSent] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    return withStreamHost(
      "stop",
      () =>
        splitSseStream(
          "owned-stop",
          '{"output":{"kind":"answer","message":"Working on it',
          prefixSent,
          release,
        ),
      async ({ base, cookie, projectID, sendStream, onCleanup }) => {
        const admittedTurn = Promise.withResolvers<string>();
        const seenProgress: { phase: string; completedLookups: number }[] = [];
        const pending = sendStream("Long analysis", uid(), {}, (e) => {
          if (e.type === "admitted") admittedTurn.resolve(e.turnId);
          if (e.type === "progress") seenProgress.push(e.progress);
        });
        void pending.catch(() => {});
        onCleanup(async () => {
          release.resolve();
          await pending.catch(() => {});
        });
        const turnId = await admittedTurn.promise;
        await prefixSent.promise;
        expect(seenProgress.length).toBeGreaterThanOrEqual(1);
        expect(
          await serverCall(
            callKabiroFunction(base, "stopConversationTurn", [projectID, { turnId }], { cookie }),
          ),
        ).toMatchObject({ turn: { id: turnId, state: "stopped" } });
        expect(await pending).toMatchObject({ turn: { id: turnId, state: "stopped" } });
      },
    );
  }, 60_000);

  test("main Orchestrator receives inline projectPulse and routes instructions via readWorkerStatus & routeToWorker", () => {
    let requests = 0,
      capturedPrompt = "";
    let capturedToolNames: string[] = [];
    const ticketID = uid();
    return withStreamHost(
      "orch",
      async (request) => {
        requests++;
        const body = (await request.json()) as {
          messages: { role: string; content: unknown }[];
          tools?: { function: { name: string } }[];
        };
        if (requests === 1) {
          capturedPrompt = JSON.stringify(body.messages);
          capturedToolNames = (body.tools ?? []).map((t) => t.function.name);
          return chatCompletionResponse(
            true,
            { id: "orch-step-1", created: 1, model: "owned-stream" },
            {
              toolCalls: [
                {
                  id: "call-status",
                  type: "function",
                  function: {
                    name: "readWorkerStatus",
                    arguments: JSON.stringify({ ticketId: ticketID }),
                  },
                },
                {
                  id: "call-route",
                  type: "function",
                  function: {
                    name: "routeToWorker",
                    arguments: JSON.stringify({
                      key: "fallback-note",
                      ticketId: ticketID,
                      instruction: "Use the in-memory fallback for tests.",
                    }),
                  },
                },
              ],
              usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
            },
          );
        }
        return chatCompletionResponse(
          true,
          { id: "orch-step-2", created: 1, model: "owned-stream" },
          {
            content: JSON.stringify({
              output: {
                kind: "answer",
                message:
                  "Checked status and forwarded your fallback instruction to the Ticket thread.",
                citations: [],
              },
            }),
            usage: { prompt_tokens: 15, completion_tokens: 10, total_tokens: 25 },
          },
        );
      },
      async ({ userID, projectID, database, sendStream }) => {
        await database.client`INSERT INTO kabiro.ticket(id,project_id,title,description,state,created_by)
          VALUES (${ticketID},${projectID},'Auth Refresh Fallback','Handle missing REDIS_URL gracefully','ready',${userID})`;
        const finalView = await sendStream(
          "Check Auth Refresh status and tell it to use the fallback.",
          uid(),
          {},
          () => {},
        );
        expect(capturedPrompt).toContain("projectPulse");
        expect(capturedPrompt).toContain("Auth Refresh Fallback");
        for (const tool of ["readWorkerStatus", "routeToWorker", "stopWorker"])
          expect(capturedToolNames).toContain(tool);
        expect(finalView.entries.some((e) => e.payload["kabiroAction"] !== undefined)).toBe(true);
        const [routed] = await database.client<{ body: string }[]>`
          SELECT entry.body FROM kabiro.conversation_entry entry
          JOIN kabiro.ticket_conversation conv ON conv.id = entry.conversation_id
          WHERE conv.project_id = ${projectID} AND conv.ticket_id = ${ticketID} ORDER BY entry.ordinal DESC LIMIT 1`;
        expect(routed?.body).toBe("Use the in-memory fallback for tests.");
      },
    );
  }, 60_000);

  test(
    "Worker Watchdog skips idle projects with zero LLM calls and escalates stalled workers once",
    () =>
      withOwnedResource(kabiroProcess, async (isolated) => {
        const database = isolated.connect();
        try {
          const {
            userId: userID,
            projectId: projectID,
            ticketId,
          } = await seedProjectGraph(database.client, {
            userName: "Watchdog User",
            email: "watch@example.invalid",
            projectName: "Watchdog Project",
            membership: false,
            ticket: {
              title: "Export Timeout",
              description: "Fix timeout in export tests",
              state: "ready",
            },
          });
          const ticketID = ticketId ?? "";
          const [revisionID, changeID, orchConvID, turnID, ownerToken] = Array.from(
            { length: 5 },
            () => uid(),
          ) as [string, string, string, string, string];
          await database.client`INSERT INTO kabiro.ticket_revision(id,ticket_id,kind,ordinal,canonical_content,content_digest,created_by)
          VALUES (${revisionID},${ticketID},'requirement',1,'Fix export timeout',${createHash("sha256").update("Fix export timeout").digest("hex")},${userID})`;
          await database.client`UPDATE kabiro.ticket SET approved_requirement_revision_id=${revisionID},requirement_approved_by=${userID},requirement_approved_at=now() WHERE id=${ticketID}`;
          await database.client`INSERT INTO kabiro.change(id,project_id,ticket_id,approved_requirement_revision_id,branch_name,base_sha,state,created_by)
          VALUES (${changeID},${projectID},${ticketID},${revisionID},'kabiro/change-0123456789ab',${"a".repeat(40)},'active',${userID})`;
          await database.client`INSERT INTO kabiro.ticket_conversation(id,project_id,ticket_id,created_by,mode)
          VALUES (${orchConvID},${projectID},NULL,${userID},'plan')`;

          let evaluations = 0;
          const watchdog = createWorkerWatchdog({
            database,
            retainedMessages: async () => ({
              messages: [
                { role: "assistant", text: "Retrying export.test.ts: timeout on port 4173" },
              ],
              messagesAvailable: true,
            }),
            isClosed: () => false,
            signal: AbortSignal.timeout(10_000),
            stallThresholdMs: 60_000,
            cooldownMs: 600_000,
            evaluate: async () => {
              evaluations++;
              return {
                verdict: "looping",
                reason: "Repeating the same port 4173 timeout in export.test.ts.",
              };
            },
          });

          expect(await watchdog.sweep()).toEqual({ checked: 0, escalated: 0 });
          expect(evaluations).toBe(0);

          await database.client`INSERT INTO kabiro.agent_turn(
          id,command_id,project_id,ticket_id,conversation_id,change_id,created_by,input,authority,state,owner_token,owner_expires_at,meta,created_at,updated_at
        ) VALUES (
          ${turnID},${uid()},${projectID},${ticketID},NULL,${changeID},${userID},
          ${JSON.stringify({ kind: "change-start", commandId: uid() })}::jsonb,
          ${JSON.stringify({ mode: "build", modelId: "build-model", skillRevisionIds: [], requirementRevisionId: revisionID })}::jsonb,
          'running',${ownerToken},now()+interval '5 minutes',
          ${JSON.stringify({ inputDigest: "c".repeat(64) })}::jsonb,now()-interval '12 minutes',now()-interval '12 minutes'
        )`;

          expect(await watchdog.sweep()).toEqual({ checked: 1, escalated: 1 });
          expect(evaluations).toBe(1);
          expect(await watchdog.sweep()).toEqual({ checked: 0, escalated: 0 });
          expect(evaluations).toBe(1);

          const broadcasts = await database.client<
            { payload: Record<string, unknown>; body: string }[]
          >`
          SELECT payload, body FROM kabiro.conversation_entry WHERE conversation_id = ${orchConvID}`;
          expect(broadcasts).toHaveLength(1);
          expect(broadcasts[0]?.payload["workerBroadcast"]).toMatchObject({
            ticketId: ticketID,
            gate: "blocked",
            gateKey: `watchdog:${turnID}:looping`,
          });

          const routedCalls: { changeID: string; text: string; commandID: string }[] = [];
          const triggers = createOrchestratorTriggerRouter({
            database,
            forgeOwner: "kabiro-mutation",
            promptWorker: async (cID, text, _uID, commandID) => {
              routedCalls.push({ changeID: cID, text, commandID });
            },
          });
          const pull_request = { number: 7, head: { ref: "kabiro/change-0123456789ab" } };
          for (const [event, deliveryID, payload, disposition] of [
            [
              "pull_request_review_comment",
              "d-bot",
              {
                sender: { login: "kabiro-mutation" },
                pull_request,
                comment: { id: 1, body: "Automated bot note" },
              },
              "ignored",
            ],
            [
              "pull_request_review_rejected",
              "d-review-1",
              {
                sender: { login: "max" },
                pull_request,
                review: { id: 42, content: "Please handle null timeout cleanly." },
              },
              "routed",
            ],
            [
              "pull_request_review_approved",
              "d-approve-1",
              { sender: { login: "max" }, pull_request },
              "broadcast",
            ],
            [
              "pull_request",
              "d-merge-1",
              {
                action: "closed",
                sender: { login: "max" },
                pull_request: { ...pull_request, merged: true },
              },
              "broadcast",
            ],
          ] as const) {
            expect(
              await triggers.handleForgeEvent({ projectID, event, deliveryID, payload }),
            ).toEqual({
              disposition,
            });
          }
          expect(routedCalls).toHaveLength(1);
          expect(routedCalls[0]?.changeID).toBe(changeID);
          expect(routedCalls[0]?.text).toContain("Please handle null timeout cleanly.");

          const allBroadcasts = await database.client<{ payload: Record<string, unknown> }[]>`
          SELECT payload FROM kabiro.conversation_entry WHERE conversation_id = ${orchConvID} ORDER BY ordinal ASC`;
          expect(
            allBroadcasts.map((row) => (row.payload["workerBroadcast"] as { gate: string }).gate),
          ).toEqual(["blocked", "ready-for-review", "delivered"]);
        } finally {
          await database.client.end();
        }
      }),
    60_000,
  );
});
