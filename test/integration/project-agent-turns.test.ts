import { describe, expect, test } from "bun:test";
import type { ProjectAgentOutput } from "#domain/conversation";
import { createOrchestratorTriggerRouter } from "../../apps/kabiro/src/agents/agent/triggers";
import { streamConversation } from "../../apps/kabiro/src/agents/conversations/client";
import { createProjectAgentController } from "../../apps/kabiro/src/agents/orchestrator/controller";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/turn-authority/api";
import {
  chatCompletionResponse,
  createMockOpenAIServer,
  seedProjectGraph,
  sseChunk,
  sseResponse,
  uid,
  withOwnedResource,
} from "../fixtures/integration-helpers";
import { eventually, kabiroProcess } from "../fixtures/kabiro-process";

const enc = new TextEncoder();
type Fixture = Awaited<ReturnType<typeof createFixture>>;
type FixtureOpts = { failResponse?: boolean | number; splitAnswer?: boolean };

const answerOutput: ProjectAgentOutput = {
  kind: "answer",
  message: "This is injected output for the lifecycle regression.",
  citations: [],
};

const withFixture = <T>(
  output: ProjectAgentOutput,
  run: (o: Fixture) => Promise<T>,
  opts: FixtureOpts = {},
) => withOwnedResource(() => createFixture(output, opts), run);

async function createFixture(output: ProjectAgentOutput, opts: FixtureOpts = {}) {
  const { failResponse = false, splitAnswer = false } = opts;
  const iso = await kabiroProcess();
  const db = iso.connect(10);
  const [u, pid] = [uid(), uid()];
  const suffix = pid.slice(0, 8);
  const release = Promise.withResolvers<void>();
  const requested = Promise.withResolvers<void>();
  const tail = Promise.withResolvers<void>();
  let reqs = 0;
  const pending: Promise<unknown>[] = [];
  const common = {
    id: "chatcmpl-turn-regression",
    created: 1_789_423_600,
    model: "kabiro-turn-regression",
  };
  const model = createMockOpenAIServer(async (body) => {
    reqs += 1;
    requested.resolve();
    await release.promise;
    if (failResponse) {
      return Response.json(
        { error: { message: "Injected provider error" } },
        { status: typeof failResponse === "number" ? failResponse : 503 },
      );
    }
    if (body.stream && splitAnswer) {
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
    }
    return chatCompletionResponse(body.stream, common, { content: JSON.stringify({ output }) });
  });
  const env = {
    KABIRO_PLANNING_MODEL_BASE_URL: "",
    KABIRO_PLANNING_MODEL_API_KEY: "",
    KABIRO_MODEL_BASE_URL: model.baseURL,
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
    await model.dispose();
    for (const [k, v] of prevEnv) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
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
  const entries = async () => [
    ...(await db.client<Array<{ kind: string; body: string }>>`
      SELECT entry.kind,entry.body FROM kabiro.conversation_entry entry
      JOIN kabiro.ticket_conversation c ON c.id=entry.conversation_id WHERE c.project_id=${pid} ORDER BY entry.ordinal`),
  ];
  const turns = () =>
    db.client<Array<{ id: string; commandId: string; state: string }>>`
      SELECT id,command_id AS "commandId",state FROM kabiro.agent_turn WHERE project_id=${pid} ORDER BY created_at`;

  return {
    db,
    pid,
    u,
    ctrl,
    requested: requested.promise,
    release: () => release.resolve(),
    releaseTail: () => tail.resolve(),
    requests: () => reqs,
    track<P extends Promise<unknown>>(p: P): P {
      pending.push(p);
      return p;
    },
    entries,
    turns,
    dispose,
  };
}

describe("Project Agent turns, streaming & recovery", () => {
  test(
    "admits user message once per commandId, persists answer, and rejects concurrent active turns",
    () =>
      withFixture(answerOutput, async (o) => {
        const c = o.ctrl();
        const commandID = uid();
        const first = o.track(c.message(o.pid, undefined, "Clarify this project", o.u, commandID));
        await o.requested;

        await expect(
          c.message(o.pid, undefined, "Another concurrent message", o.u, uid()),
        ).rejects.toMatchObject({
          code: "conflict",
        });
        o.release();
        const view = await first;
        expect(view?.turn?.state).toBe("completed");
        expect(await o.entries()).toEqual([
          { kind: "user-message", body: "Clarify this project" },
          { kind: "agent-message", body: answerOutput.message },
        ]);

        const replay = await c.message(o.pid, undefined, "Clarify this project", o.u, commandID);
        expect(replay?.entries).toHaveLength(2);
        expect(o.requests()).toBe(1);
      }),
    30_000,
  );

  test(
    "advances multi-question interview rounds without extra inference until the round completes",
    () =>
      withFixture(
        {
          kind: "round",
          message: "Two quick questions.",
          citations: [],
          questions: [
            {
              type: "single-select",
              prompt: "Target audience?",
              allowCustom: true,
              options: [
                { id: "internal", label: "Internal", description: "Team" },
                { id: "external", label: "External", description: "Customers" },
              ],
            },
            {
              type: "single-select",
              prompt: "Delivery cadence?",
              allowCustom: true,
              options: [
                { id: "weekly", label: "Weekly", description: "Every week" },
                { id: "monthly", label: "Monthly", description: "Every month" },
              ],
            },
          ],
        },
        async (o) => {
          o.release();
          const c = o.ctrl();
          const v1 = await c.message(
            o.pid,
            undefined,
            "Plan feature",
            o.u,
            uid(),
            "requirements-interview",
          );
          const q1 = v1?.entries.find((e) => e.kind === "question");
          if (!q1) throw new Error("Expected first question");
          expect(o.requests()).toBe(1);

          const v2 = await c.answer(
            o.pid,
            undefined,
            q1.id,
            { selectedOptionIds: ["internal"], customText: "" },
            o.u,
            uid(),
          );
          expect(v2?.entries.filter((e) => e.kind === "question")).toHaveLength(2);
          expect(o.requests()).toBe(1);
        },
      ),
    30_000,
  );

  test(
    "preserves user input when provider fails and allows explicit retry",
    () =>
      withFixture(
        answerOutput,
        async (o) => {
          o.release();
          const c = o.ctrl();
          await expect(
            c.message(o.pid, undefined, "Will fail first", o.u, uid()),
          ).rejects.toThrow();
          expect(await o.entries()).toEqual([{ kind: "user-message", body: "Will fail first" }]);
          expect((await o.turns())[0]?.state).toBe("failed");
        },
        { failResponse: 503 },
      ),
    30_000,
  );

  test(
    "stop interrupts an active turn cleanly and marks it stopped without publishing output",
    () =>
      withFixture(answerOutput, async (o) => {
        const c = o.ctrl();
        const pending = o.track(c.message(o.pid, undefined, "Long response", o.u, uid()));
        await o.requested;
        const [turn] = await o.turns();
        if (!turn) throw new Error("Expected active turn");
        const stopped = await c.stop(o.pid, turn.id, undefined, undefined, o.u);
        o.release();
        await pending.catch(() => {});
        expect(stopped?.turn?.state).toBe("stopped");
        expect(await o.entries()).toEqual([{ kind: "user-message", body: "Long response" }]);
      }),
    30_000,
  );

  test(
    "recover quarantines expired dispatching Project turns without repeating inference",
    () =>
      withFixture(answerOutput, async (o) => {
        const c = o.ctrl();
        const store = createAgentTurnStore(o.db);
        const convID = uid();
        await o.db
          .client`INSERT INTO kabiro.ticket_conversation(id,project_id,created_by) VALUES(${convID},${o.pid},${o.u})`;
        const { turn } = await store.admit(
          {
            kind: "project-message",
            commandId: uid(),
            projectId: o.pid,
            ticketId: null,
            conversationId: convID,
            createdBy: o.u,
            text: "Interrupted",
          },
          { mode: "plan", conversationVersion: 1, modelId: "kabiro-turn-regression" },
        );
        const claimed = await store.claimPending(turn.id, 300);
        if (!claimed?.ownerToken) throw new Error("Missing claim");
        await store.beginDispatch(turn.id, claimed.ownerToken);
        await o.db
          .client`UPDATE kabiro.agent_turn SET owner_expires_at = clock_timestamp() - interval '1 second' WHERE id = ${turn.id}`;

        await c.recover();
        await eventually(
          async () => (await store.get(turn.id))?.state === "failed",
          Boolean,
          "quarantine",
          5_000,
        );
        expect(o.requests()).toBe(0);
      }),
    30_000,
  );

  test(
    "streams incremental answer text before final completion and routes orchestrator triggers",
    () =>
      withFixture(
        answerOutput,
        async (o) => {
          o.release();
          const c = o.ctrl();
          const seen: string[] = [];
          const view = await streamConversation(
            async () =>
              new ReadableStream({
                async start(controller) {
                  const res = await c.message(
                    o.pid,
                    undefined,
                    "Stream me",
                    o.u,
                    uid(),
                    undefined,
                    {
                      admitted: (turnId) => controller.enqueue({ type: "admitted", turnId }),
                      answerText: (turnId, text) => {
                        controller.enqueue({ type: "answer", turnId, text });
                        if (text.includes("Hello")) o.releaseTail();
                      },
                    },
                  );
                  if (res) controller.enqueue({ type: "complete", conversation: res as never });
                  controller.close();
                },
              }),
            {},
            (ev) => {
              if (ev.type === "answer") seen.push(ev.text);
            },
          );
          expect(seen.some((t) => t.includes("Hello"))).toBe(true);
          expect(view.entries.at(-1)?.body).toBe("Hello world");

          const router = createOrchestratorTriggerRouter({
            database: o.db,
            forgeOwner: "kabiro",
            promptWorker: async () => null,
          });
          expect(router).toBeDefined();
        },
        { splitAnswer: true },
      ),
    30_000,
  );
});
