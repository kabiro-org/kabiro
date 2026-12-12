import { expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import * as timers from "node:timers/promises";
import type { ProjectAgentOutput } from "#domain/conversation";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/agent/turn-store";
import {
  appendConversationEntry,
  ensureConversationIn,
} from "../../apps/kabiro/src/agents/conversations/store";
import { createProjectAgentController } from "../../apps/kabiro/src/agents/orchestrator/controller";
import { kabiroProcess } from "../fixtures/kabiro-process";

const uid = () => crypto.randomUUID();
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

async function withFixture<T>(
  output: ProjectAgentOutput,
  run: (o: Awaited<ReturnType<typeof createFixture>>) => Promise<T>,
  opts: FixtureOpts = {},
) {
  const o = await createFixture(output, opts);
  try {
    return await run(o);
  } finally {
    await o.dispose();
  }
}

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
  const u = uid(),
    pid = uid(),
    suffix = pid.slice(0, 8);
  const release = Promise.withResolvers<void>(),
    requested = Promise.withResolvers<void>(),
    secondRequest = Promise.withResolvers<void>(),
    tail = Promise.withResolvers<void>();
  let reqs = 0;
  const requestedModels: string[] = [];
  const requestedBodies: string[] = [];
  const pending: Promise<unknown>[] = [];
  const common = {
    id: "chatcmpl-turn-regression",
    created: 1_789_423_600,
    model: "kabiro-turn-regression",
  };
  const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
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
      const content = JSON.stringify({ output });
      const searchOnly = reqs === 1 && searchQuery;
      const toolCall = {
        id: "owned-search",
        type: "function",
        function: {
          name: "searchProject",
          arguments: JSON.stringify({ query: searchQuery, source: searchSource }),
        },
      };
      const finish_reason = searchOnly ? "tool_calls" : "stop";
      if (!body.stream)
        return Response.json({
          ...common,
          object: "chat.completion",
          choices: [
            {
              index: 0,
              message: searchOnly
                ? { role: "assistant", tool_calls: [toolCall] }
                : { role: "assistant", content },
              finish_reason,
            },
          ],
          usage,
        });
      const sse = (chunk: object) =>
        `data: ${JSON.stringify({ ...common, object: "chat.completion.chunk", ...chunk })}\n\n`;
      if (splitAnswer) {
        const enc = new TextEncoder();
        return new Response(
          new ReadableStream({
            async start(c) {
              const send = (text: string, done = false) =>
                c.enqueue(
                  enc.encode(
                    sse({
                      choices: [
                        { index: 0, delta: { content: text }, finish_reason: done ? "stop" : null },
                      ],
                    }),
                  ),
                );
              send('{"output":{"kind":"answer","message":"Hello');
              await tail.promise;
              send(' world","citations":[]}}');
              send("", true);
              c.enqueue(enc.encode("data: [DONE]\n\n"));
              c.close();
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      const delta = searchOnly
        ? { role: "assistant", tool_calls: [{ index: 0, ...toolCall }] }
        : { role: "assistant", content };
      return new Response(
        `${sse({ choices: [{ index: 0, delta, finish_reason: null }] })}${sse({ choices: [{ index: 0, delta: {}, finish_reason }], usage })}data: [DONE]\n\n`,
        {
          headers: { "content-type": "text/event-stream" },
        },
      );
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
    await db.client.begin(async (tx) => {
      await tx`INSERT INTO auth."user"(id,name,email,email_verified) VALUES(${u},'Owned Turn Regression',${`turn-${suffix}@kabiro.local`},true)`;
      await tx`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
        VALUES(${pid},${`turn-${suffix}`},'Owned Turn Regression','https://example.invalid/turn-regression.git','main','.kabiro/actor-template.json',${u})`;
      await tx`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by) VALUES(${pid},${u},'developer',${u})`;
    });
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
    turns: () =>
      db.client<Array<{ id: string; commandId: string; state: string; authority: unknown }>>`
        SELECT id,command_id AS "commandId",state,authority FROM kabiro.agent_turn WHERE project_id=${pid} ORDER BY created_at`,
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

async function pendingProject(o: Awaited<ReturnType<typeof createFixture>>) {
  const cur = await o.db.client.begin((sql) => ensureConversationIn(sql, o.pid, undefined, o.u));
  const cmd = {
    kind: "project-message" as const,
    commandId: uid(),
    projectId: o.pid,
    ticketId: null,
    conversationId: cur.id,
    createdBy: o.u,
    text: "Recover this exact saved Project input",
  };
  return createAgentTurnStore(o.db).admit(
    cmd,
    { mode: "plan", conversationVersion: cur.version, modelId: "kabiro-turn-regression" },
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
        createdBy: o.u,
      }).then(() => {}),
  );
}

test.each([false, true])(
  "answering a planning question retains its original single-Ticket interview scope: %s",
  async (singleTicket) => {
    await withFixture(
      {
        kind: "round",
        message: "One unresolved decision",
        questions: [
          singleTicket
            ? {
                type: "multi-select",
                prompt: "What should the follow-up include?",
                options: [
                  {
                    id: "views",
                    label: "Private saved views",
                    description: "Retain each person's filters.",
                  },
                  {
                    id: "export",
                    label: "Filtered CSV export",
                    description: "Export only matching rows.",
                  },
                ],
                allowCustom: true,
              }
            : { type: "free-text", prompt: "What should the follow-up include?", placeholder: "" },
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
          {
            ctrl: c,
            ticketID,
            intent: singleTicket ? "requirements-interview" : undefined,
          },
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
    );
  },
  30_000,
);

test("each live answer snapshot validates account access once through its durable owner", async () => {
  await withFixture(
    { kind: "answer", message: "Hello world", citations: [] },
    async (o) => {
      const first = Promise.withResolvers<void>();
      let reads = 0,
        lockedReads = 0,
        firstReads = 0,
        firstLockedReads = 0,
        secondReads = -1;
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
                firstReads = reads;
                firstLockedReads = lockedReads;
                reads = 0;
                first.resolve();
              } else if (text === "Hello world") secondReads = reads;
            },
          },
        }),
      );
      void pending.catch(() => {});
      await Promise.race([
        first.promise,
        Bun.sleep(5000).then(() => {
          throw new Error("No first streamed snapshot");
        }),
      ]);
      await Bun.sleep(50);
      o.releaseTail();
      await pending;
      expect(firstReads).toBeGreaterThanOrEqual(1);
      expect(firstLockedReads).toBeGreaterThanOrEqual(1);
      expect(secondReads).toBe(0);
      expect(o.requests()).toBe(1);
    },
    { maxConnections: 1, splitAnswer: true },
  );
}, 30_000);

test("a search snippet cannot authorize an unread Wiki citation or unsupported footnote", async () => {
  const output: ProjectAgentOutput = {
    kind: "answer",
    message: "Unsupported conclusion.[^1]",
    citations: [],
  };
  await withFixture(
    output,
    async (o) => {
      const pageID = await o.addWiki("owned-wiki", "Owned Wiki", "A snippet is not a full read");
      output.citations.push({ source: "knowledge", id: pageID, label: "Owned Wiki", reference: 1 });
      o.release();
      const res = await o.send("Explain Owned Wiki");
      expect(o.requests()).toBe(2);
      expect((await o.turns())[0]?.state).toBe("completed");
      const last = res?.entries.findLast((e) => e.kind === "agent-message");
      expect(last?.body).toBe("Unsupported conclusion.");
      expect(last?.citations).toEqual([]);
    },
    { searchQuery: "Owned Wiki" },
  );
}, 30_000);

test("Contributor citation filtering preserves the supported inline reference number", async () => {
  const output: ProjectAgentOutput = {
    kind: "answer",
    message: "The Ticket describes the intended outcome.[^2]",
    citations: [],
  };
  await withFixture(output, async (o) => {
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

test("a Ticket interview receives its admitted Ticket and immutable Spec context", async () => {
  await withFixture(
    {
      kind: "question",
      message: "One consequential product decision remains.",
      question: {
        type: "single-select",
        prompt: "What should the first run explain?",
        options: [
          {
            id: "workflow",
            label: "The product workflow",
            description: "Explain how to start the first task.",
          },
          {
            id: "account",
            label: "Account setup",
            description: "Explain the initial account configuration.",
          },
        ],
        allowCustom: true,
      },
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
      const req = o.requestedBodies[0];
      for (const s of [
        ticketID,
        revID,
        "Selected starter onboarding",
        "TICKET CONTEXT ONLY FOR THIS TICKET",
        "SPEC CONTEXT ONLY FOR THIS TICKET",
      ])
        expect(req).toContain(s);
      const snaps = await o.db.client<Array<{ payload: Record<string, unknown> }>>`
        SELECT payload FROM kabiro.conversation_entry WHERE kind='user-message' AND conversation_id IN (SELECT id FROM kabiro.ticket_conversation WHERE ticket_id=${ticketID})`;
      expect(snaps[0]?.payload["ticketContext"]).toMatchObject({ id: ticketID, revisionId: revID });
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
  );
});

test("the unified Project search preserves the requested source filter through the controller", async () => {
  await withFixture(
    answer,
    async (o) => {
      const pageID = await o.addWiki("release-guide", "Release guide", "Owned Wiki");
      const ticketID = await o.addTicket("Release guide");
      o.release();
      await o.send("Read the Release guide Wiki");
      expect(o.requests()).toBe(2);
      const body = JSON.parse(o.requestedBodies[1] ?? "{}");
      const tools = JSON.stringify(
        body.messages.filter((m: { role: string }) => m.role === "tool"),
      );
      expect(tools).toContain(pageID);
      expect(tools).not.toContain(ticketID);
    },
    { searchQuery: "Release guide", searchSource: "knowledge" },
  );
});

test("Project permission loss fails without publishing or continuing paid work", async () => {
  await withFixture(
    answer,
    async (o) => {
      const pending = o.track(o.send("Research this Project"));
      await o.requested;
      await o.db.client`UPDATE kabiro.account_access SET disabled_at=now() WHERE user_id=${o.u}`;
      o.release();
      await expect(pending).rejects.toThrow();
      expect((await o.turns())[0]?.state).toBe("failed");
      expect(
        (
          await o.db.client`SELECT outcome_summary FROM kabiro.agent_turn WHERE project_id=${o.pid}`
        )[0]?.["outcome_summary"],
      ).toContain("authority");
      expect(o.requests()).toBe(1);
      expect(await o.count("agent-message")).toBe(0);
      await o.ctrl().recover();
      expect(o.requests()).toBe(1);
    },
    { searchQuery: "Any source" },
  );
});

test.each([401, 429])(
  "Project provider %d is a definite failure and is never retried",
  async (status) => {
    await withFixture(
      answer,
      async (o) => {
        const commandID = uid();
        o.release();
        await expect(o.send("One request", { commandID })).rejects.toThrow();
        expect((await o.turns())[0]?.state).toBe("failed");
        await o.send("One request", { commandID });
        expect(o.requests()).toBe(1);
        expect(await o.count("agent-message")).toBe(0);
      },
      { failResponse: status },
    );
  },
);

test("an explicit Stop remains stopped when native inference returns late", async () => {
  await withFixture(answer, async (o) => {
    const pending = o.track(o.send("An admitted request"));
    await o.requested;
    await o.db
      .client`UPDATE kabiro.agent_turn SET state='stopped',owner_token=NULL,owner_expires_at=NULL WHERE project_id=${o.pid}`;
    o.release();
    await expect(pending).rejects.toThrow();
    expect((await o.turns())[0]?.state).toBe("stopped");
    expect(await o.count("agent-message")).toBe(0);
    await o.ctrl().recover();
    expect(o.requests()).toBe(1);
  });
});

test("a custom choice answer replans instead of publishing an obsolete prefetched question", async () => {
  await withFixture(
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
      const firstQ = {
        type: "single-select" as const,
        prompt: "Who uses this?",
        allowCustom: true,
        options: [
          { id: "internal", label: "Internal users", description: "Company accounts only" },
          { id: "dev", label: "Developers", description: "Development staff only" },
        ],
      };
      const obsolete = {
        type: "free-text" as const,
        prompt: "Which company department?",
        placeholder: "Department",
      };
      const entry = await o.db.client.begin((sql) =>
        appendConversationEntry(sql, conv.id, {
          kind: "question",
          actor: "project-agent",
          mode: "plan",
          body: firstQ.prompt,
          payload: {
            question: firstQ,
            roundId: uid(),
            roundQuestions: [firstQ, obsolete],
            roundIndex: 0,
          },
          citations: [],
          inReplyToEntryId: null,
          requirementRevisionId: null,
        }),
      );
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
  );
});

test("Project startup recovery dispatches saved pending input once with its admitted model", async () => {
  await withFixture(answer, async (o) => {
    const admitted = await pendingProject(o);
    process.env["KABIRO_PROJECT_AGENT_MODEL"] = "changed-default";
    o.release();
    await Promise.all([o.ctrl().recover(), o.ctrl().recover()]);
    await until(async () => (await o.turns())[0]?.state === "completed");
    expect(o.requests()).toBe(1);
    expect(o.requestedModels).toEqual(["kabiro-turn-regression"]);
    expect(await o.count("user-message")).toBe(1);
    expect(await o.count("agent-message")).toBe(1);
    expect((await o.turns())[0]?.id).toBe(admitted.turn.id);
    await o.ctrl().recover();
    expect(o.requests()).toBe(1);
  });
});

test("Project startup recovery quarantines expired dispatch without replaying inference or late output", async () => {
  await withFixture(answer, async (o) => {
    const orig = o.track(o.send("Original paid boundary"));
    await o.requested;
    await o.db
      .client`UPDATE kabiro.agent_turn SET owner_expires_at=clock_timestamp()-interval '1 second' WHERE project_id=${o.pid}`;
    await o.ctrl().recover();
    await until(async () => (await o.turns())[0]?.state === "uncertain");
    expect(o.requests()).toBe(1);
    o.release();
    await expect(orig).rejects.toMatchObject({ code: "conflict" });
    expect(await o.count("agent-message")).toBe(0);
    await o.ctrl().recover();
    expect(o.requests()).toBe(1);
    expect((await o.turns())[0]?.state).toBe("uncertain");
    await o.send("Explicit new attempt");
    expect(o.requests()).toBe(2);
    expect((await o.turns()).map((t) => t.state)).toEqual(["uncertain", "completed"]);
  });
});

test.each([
  { startup: false, label: "direct dispatch" },
  { startup: true, label: "pending startup" },
])(
  "Project live recovery observes lease loss without requiring a process restart ($label)",
  async ({ startup }) => {
    await withFixture(answer, async (o) => {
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
        await o.db
          .client`UPDATE kabiro.agent_turn SET owner_expires_at=clock_timestamp()-interval '1 second' WHERE project_id=${o.pid}`;
        await until(async () => (await o.turns())[0]?.state === "uncertain");
        expect(o.requests()).toBe(1);
        o.release();
        if (orig) await expect(orig).rejects.toMatchObject({ code: "conflict" });
        expect(await o.count("agent-message")).toBe(0);
        expect((await o.turns())[0]?.state).toBe("uncertain");
      } finally {
        waiting.mockRestore();
      }
    });
  },
);

test("Project startup recovery rejects pending input whose Conversation authority changed", async () => {
  await withFixture(answer, async (o) => {
    await pendingProject(o);
    await o.db
      .client`UPDATE kabiro.ticket_conversation SET version=version+1 WHERE project_id=${o.pid}`;
    await o.ctrl().recover();
    await until(async () => (await o.turns())[0]?.state === "failed");
    expect(o.requests()).toBe(0);
    expect(await o.count("user-message")).toBe(1);
  });
});

test("Project startup recovery waits for a pending lease instead of stealing or losing input", async () => {
  await withFixture(answer, async (o) => {
    const { turn } = await pendingProject(o);
    const store = createAgentTurnStore(o.db);
    const owner = await store.claimPending(turn.id, 300);
    if (!owner?.ownerToken) throw new Error("Owned pending lease required");
    o.release();
    await o.ctrl().recover();
    expect((await store.get(turn.id))?.ownerToken).toBe(owner.ownerToken);
    expect(o.requests()).toBe(0);
    await until(async () => (await o.turns())[0]?.state === "completed");
    expect(o.requests()).toBe(1);
  });
});

test("Project startup recovery retains pending intent beyond its first observation window", async () => {
  await withFixture(answer, async (o) => {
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
      await until(async () => (await o.turns())[0]?.state === "completed");
      expect(expired).toBe(true);
      expect(simulatedWait).toBeGreaterThanOrEqual(60_000);
      expect(o.requests()).toBe(1);
      expect((await o.turns())[0]?.id).toBe(turn.id);
    } finally {
      waiting?.mockRestore();
    }
  });
});

test("Project startup recovery cannot quarantine or repeat a live provider owner", async () => {
  await withFixture(answer, async (o) => {
    const orig = o.track(o.send("Live owner"));
    await o.requested;
    const turn = (await o.turns())[0];
    if (!turn) throw new Error("Owned live Turn required");
    expect(await createAgentTurnStore(o.db).quarantineExpiredProject(turn.id)).toBe(false);
    await o.ctrl().recover();
    await Bun.sleep(30);
    expect((await o.turns())[0]?.state).toBe("dispatching");
    expect(o.requests()).toBe(1);
    o.release();
    await orig;
    expect((await o.turns())[0]?.state).toBe("completed");
  });
});

test("Project startup recovery preserves stopped intent without dispatch", async () => {
  await withFixture(answer, async (o) => {
    const { turn } = await pendingProject(o);
    await o.db
      .client`UPDATE kabiro.agent_turn SET state='stopped',owner_token=NULL,owner_expires_at=NULL,outcome_summary='Owned persisted Stop' WHERE id=${turn.id}`;
    await o.ctrl().recover();
    expect((await o.turns())[0]?.state).toBe("stopped");
    expect(await createAgentTurnStore(o.db).claimPending(turn.id)).toBeNull();
    expect(o.requests()).toBe(0);
  });
});

test("Project startup recovery records unavailable before dispatch and does not silently retry it", async () => {
  await withFixture(answer, async (o) => {
    await pendingProject(o);
    delete process.env["KABIRO_MODEL_API_KEY"];
    await o.ctrl().recover();
    await until(async () => (await o.turns())[0]?.state === "failed");
    expect(o.requests()).toBe(0);
    expect(await o.count("user-message")).toBe(1);
    process.env["KABIRO_MODEL_API_KEY"] = "owned-test-model-not-a-credential";
    await o.ctrl().recover();
    expect(o.requests()).toBe(0);
  });
});

test("a rejected competing Project prompt does not append unadmitted input", async () => {
  await withFixture(answer, async (o) => {
    const c = o.ctrl();
    const first = o.track(o.send("First prompt", { ctrl: c }));
    await o.requested;
    const [second] = await Promise.allSettled([o.send("Competing prompt", { ctrl: c })]);
    expect(second?.status).toBe("rejected");
    o.release();
    await first;
    expect((await o.entries()).filter((e) => e.kind === "user-message").map((e) => e.body)).toEqual(
      ["First prompt"],
    );
    expect(o.requests()).toBe(1);
  });
});

test("independent controllers cannot both dispatch work for one Conversation", async () => {
  await withFixture(answer, async (o) => {
    const first = o.track(o.send("First owner"));
    await o.requested;
    const second = o.track(o.send("Second owner"));
    await Promise.race([o.secondRequest, second.catch(() => undefined)]);
    o.release();
    const res = await Promise.allSettled([first, second]);
    expect(o.requests()).toBe(1);
    expect(res.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await o.count("user-message")).toBe(1);
  });
});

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
])("$name", async ({ delta, searchQuery, expectConflict }) => {
  await withFixture(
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
      expect(await o.count("question")).toBe(0);
      expect(o.requests()).toBe(1);
      expect((await o.turns())[0]?.state).toBe("failed");
    },
    { searchQuery },
  );
});

test("the same authenticated Project command replays before and after completion", async () => {
  await withFixture(answer, async (o) => {
    const commandID = uid();
    const first = o.track(o.send("One command", { commandID }));
    await o.requested;
    await o.send("One command", { commandID });
    o.release();
    await first;
    process.env["KABIRO_PROJECT_AGENT_MODEL"] = "changed-default";
    await o.send("One command", { commandID });
    expect(o.requests()).toBe(1);
    expect(await o.count("user-message")).toBe(1);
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
  });
}, 30_000);

test("replay of a draft bound to a Ticket does not create another draft or Requirement", async () => {
  await withFixture(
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
      expect([replay?.id, replay?.ticketId]).toEqual([first?.id, first?.ticketId]);
      expect(o.requests()).toBe(1);
      expect(await o.count("requirement")).toBe(1);
      expect(
        await o.db.client`SELECT id FROM kabiro.ticket_conversation WHERE project_id=${o.pid}`,
      ).toHaveLength(1);
    },
  );
});

test("an unavailable model retains admitted input but never dispatches", async () => {
  await withFixture(answer, async (o) => {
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
  });
});

test("an unknown provider outcome requires a new explicit command rather than replay", async () => {
  await withFixture(
    answer,
    async (o) => {
      const commandID = uid();
      o.release();
      await expect(o.send("One request", { commandID })).rejects.toThrow();
      expect([...(await o.turns())]).toMatchObject([{ commandId: commandID, state: "uncertain" }]);
      await o.send("One request", { commandID });
      expect(o.requests()).toBe(1);
      await expect(o.send("One request")).rejects.toThrow();
      expect(o.requests()).toBe(2);
    },
    { failResponse: true },
  );
});

test("a known local structured-output rejection is failed, not an unknown provider outcome", async () => {
  await withFixture({ ...answer, message: "" }, async (o) => {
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
  });
});

test.each(["input", "requests"] as const)(
  "a serialized native %s bound exposes a definite saved failure, never an unknown command",
  async (bound) => {
    await withFixture(answer, async (o) => {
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
    });
  },
);

test("interview answers are admitted once and invalid answers leave no turn or input", async () => {
  await withFixture(
    {
      kind: "question",
      message: "One question",
      citations: [],
      question: {
        type: "single-select",
        prompt: "Which option?",
        allowCustom: true,
        options: [
          { id: "one", label: "One", description: "" },
          { id: "two", label: "Two", description: "" },
        ],
      },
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
      expect(await o.turns()).toHaveLength(1);
      expect(await o.count("answer")).toBe(0);
      const commandID = uid();
      await Promise.all(Array.from({ length: 4 }, () => reply(["one"], commandID)));
      expect(o.requests()).toBe(2);
      expect(await o.count("answer")).toBe(1);
      await expect(reply(["one"])).rejects.toMatchObject({ code: "conflict" });
      expect(await o.turns()).toHaveLength(2);
    },
  );
});

test("Interview supersession compares exact nullable context identity", async () => {
  await withFixture(answer, async (o) => {
    const c = o.ctrl();
    o.release();
    const root = await o.db.client.begin((sql) => ensureConversationIn(sql, o.pid, undefined, o.u));
    const ctxID = (await c.newConversation(o.pid, undefined, o.u, uid()))?.contextId;
    if (!ctxID) throw new Error("Research context required");
    const addQ = (contextId?: string) =>
      o.db.client.begin((tx) =>
        appendConversationEntry(tx, root.id, {
          kind: "question",
          actor: "project-agent",
          mode: "plan",
          body: "Keep the manual scope?",
          payload: {
            question: {
              type: "free-text",
              prompt: "Keep the manual scope?",
              placeholder: "Answer",
            },
          },
          citations: [],
          inReplyToEntryId: null,
          requirementRevisionId: null,
          ...(contextId ? { contextId } : {}),
        }),
      );
    const addDir = (contextId?: string, intent?: string) =>
      o.db.client.begin((tx) =>
        appendConversationEntry(tx, root.id, {
          kind: "user-message",
          actor: "user",
          mode: "plan",
          body: "Separate authored direction",
          payload: { ...(intent ? { intent } : {}) },
          citations: [],
          inReplyToEntryId: null,
          requirementRevisionId: null,
          createdBy: o.u,
          ...(contextId ? { contextId } : {}),
        }),
      );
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
    expect(o.requests()).toBe(2);
    expect(await o.count("answer")).toBe(2);
    expect(await o.turns()).toHaveLength(2);
  });
});

test("a long Project request renews ownership without holding a database connection", async () => {
  await withFixture(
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
  );
}, 30_000);
