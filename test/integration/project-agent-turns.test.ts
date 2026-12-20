import { describe, expect, test } from "bun:test";
import type { ProjectAgentOutput } from "#domain/conversation";
import { streamConversation } from "../../apps/kabiro/src/agents/conversations/client";
import { createProjectAgentController } from "../../apps/kabiro/src/agents/orchestrator/controller";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/turn-authority/api";
import {
  applyEnv,
  chatCompletionResponse,
  createMockOpenAIServer,
  openOwnedDatabase,
  seedProjectGraph,
  sseChunk,
  sseResponse,
  uid,
  withOwnedResource,
} from "../fixtures/integration-helpers";
import { eventually } from "../fixtures/kabiro-process";

const enc = new TextEncoder();
const answerOutput: ProjectAgentOutput = {
  kind: "answer",
  message: "This is injected output for the lifecycle regression.",
  citations: [],
};

async function createFixture(opts: { failResponse?: number; splitAnswer?: boolean } = {}) {
  const ownedDb = await openOwnedDatabase();
  const { database: db } = ownedDb;
  const [u, pid] = [uid(), uid()];
  let [release, requested, tail] = [
    Promise.withResolvers<void>(),
    Promise.withResolvers<void>(),
    Promise.withResolvers<void>(),
  ];
  let [reqs, failStatus] = [0, opts.failResponse ?? 0];
  const pending: Promise<unknown>[] = [];
  const common = {
    id: "chatcmpl-turn-regression",
    created: 1_789_423_600,
    model: "kabiro-turn-regression",
  };
  const model = createMockOpenAIServer(async (body) => {
    reqs++;
    requested.resolve();
    await release.promise;
    if (failStatus)
      return Response.json({ error: { message: "Injected error" } }, { status: failStatus });
    if (body.stream && opts.splitAnswer) {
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
    return chatCompletionResponse(body.stream, common, {
      content: JSON.stringify({ output: answerOutput }),
    });
  });
  const restoreEnv = applyEnv({
    KABIRO_PLANNING_MODEL_BASE_URL: "",
    KABIRO_PLANNING_MODEL_API_KEY: "",
    KABIRO_MODEL_BASE_URL: model.baseURL,
    KABIRO_MODEL_API_KEY: "owned-test-model-not-a-credential",
    KABIRO_PROJECT_AGENT_MODEL: "kabiro-turn-regression",
  });
  const controllers = new Set<ReturnType<typeof createProjectAgentController>>();
  const dispose = async () => {
    release.resolve();
    tail.resolve();
    await Promise.allSettled(pending);
    await Promise.all([...controllers].map((c) => c.shutdown()));
    await model.dispose();
    restoreEnv();
    await ownedDb.dispose();
  };
  try {
    await db.client.begin((tx) =>
      seedProjectGraph(tx, {
        userId: u,
        userName: "Turn Regression",
        projectId: pid,
        projectName: "Turn Regression",
        membership: { role: "developer", manageProject: false },
      }),
    );
  } catch (cause) {
    await dispose();
    throw cause;
  }
  return {
    db,
    pid,
    u,
    ctrl: () => {
      const c = createProjectAgentController(db);
      controllers.add(c);
      return c;
    },
    get requested() {
      return requested.promise;
    },
    release: () => release.resolve(),
    releaseTail: () => tail.resolve(),
    resetGate: (status = 0) => {
      failStatus = status;
      [release, requested, tail] = [
        Promise.withResolvers<void>(),
        Promise.withResolvers<void>(),
        Promise.withResolvers<void>(),
      ];
    },
    requests: () => reqs,
    track<P extends Promise<unknown>>(p: P): P {
      pending.push(p);
      return p;
    },
    entries: async () => [
      ...(await db.client<Array<{ kind: string; body: string }>>`
        SELECT entry.kind,entry.body FROM kabiro.conversation_entry entry
        JOIN kabiro.ticket_conversation c ON c.id=entry.conversation_id WHERE c.project_id=${pid} ORDER BY entry.ordinal`),
    ],
    turns: () =>
      db.client<
        Array<{ id: string; commandId: string; state: string }>
      >`SELECT id,command_id AS "commandId",state FROM kabiro.agent_turn WHERE project_id=${pid} ORDER BY created_at`,
    dispose,
  };
}

describe("Project Agent turns, streaming & recovery", () => {
  test(
    "admits once per commandId, rejects concurrent turns, preserves failed input, stops cleanly, and quarantines expired turns",
    () =>
      withOwnedResource(createFixture, async (o) => {
        const c = o.ctrl();
        const commandID = uid();
        const first = o.track(
          c.message({ projectId: o.pid, text: "Clarify", userId: o.u, commandId: commandID }),
        );
        await o.requested;
        await expect(
          c.message({ projectId: o.pid, text: "Concurrent", userId: o.u, commandId: uid() }),
        ).rejects.toMatchObject({ code: "conflict" });
        o.release();
        expect((await first)?.turn?.state).toBe("completed");
        expect(await o.entries()).toEqual([
          { kind: "user-message", body: "Clarify" },
          { kind: "agent-message", body: answerOutput.message },
        ]);
        expect(
          (
            await c.message({
              projectId: o.pid,
              text: "Clarify",
              userId: o.u,
              commandId: commandID,
            })
          )?.entries,
        ).toHaveLength(2);
        expect(o.requests()).toBe(1);

        // Provider failure preserves user input & records failed turn.
        o.resetGate(503);
        o.release();
        await expect(
          c.message({ projectId: o.pid, text: "Will fail", userId: o.u, commandId: uid() }),
        ).rejects.toThrow();
        expect((await o.entries()).at(-1)).toEqual({ kind: "user-message", body: "Will fail" });
        expect((await o.turns()).at(-1)?.state).toBe("failed");

        // Stop interrupts active turn without publishing output.
        o.resetGate(0);
        const pending = o.track(
          c.message({ projectId: o.pid, text: "Long response", userId: o.u, commandId: uid() }),
        );
        await o.requested;
        const activeTurn = (await o.turns()).at(-1);
        if (!activeTurn) throw new Error("Active turn missing");
        const stopped = await c.stop({ projectId: o.pid, turnId: activeTurn.id, userId: o.u });
        o.release();
        await pending.catch(() => {});
        expect(stopped?.turn?.state).toBe("stopped");
        expect((await o.entries()).at(-1)).toEqual({ kind: "user-message", body: "Long response" });

        // Recover quarantines expired dispatching Project turns without repeating inference.
        const beforeRecover = o.requests();
        const store = createAgentTurnStore(o.db);
        const [conv] = await o.db.client<
          { id: string }[]
        >`SELECT id FROM kabiro.ticket_conversation WHERE project_id=${o.pid} LIMIT 1`;
        if (!conv) throw new Error("Conversation missing");
        const { turn } = await store.admit(
          {
            kind: "project-message",
            commandId: uid(),
            projectId: o.pid,
            ticketId: null,
            conversationId: conv.id,
            createdBy: o.u,
            text: "Interrupted",
          },
          { mode: "plan", conversationVersion: 1, modelId: "kabiro-turn-regression" },
        );
        if (!(await store.getPending(turn.id))) throw new Error("Missing claim");
        await store.beginDispatch(turn.id);
        await c.recover();
        await eventually(
          async () => (await store.get(turn.id))?.state === "failed",
          Boolean,
          "quarantine",
          5_000,
        );
        expect(o.requests()).toBe(beforeRecover);
      }),
    30_000,
  );

  test(
    "streams incremental answer text before final completion",
    () =>
      withOwnedResource(
        () => createFixture({ splitAnswer: true }),
        async (o) => {
          o.release();
          const c = o.ctrl();
          const seen: string[] = [];
          const view = await streamConversation(
            async () =>
              new ReadableStream({
                async start(controller) {
                  const res = await c.message({
                    projectId: o.pid,
                    text: "Stream me",
                    userId: o.u,
                    commandId: uid(),
                    observer: {
                      admitted: (turnId) => controller.enqueue({ type: "admitted", turnId }),
                      answerText: (turnId, text) => {
                        controller.enqueue({ type: "answer", turnId, text });
                        if (text.includes("Hello")) o.releaseTail();
                      },
                    },
                  });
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
        },
      ),
    30_000,
  );
});
