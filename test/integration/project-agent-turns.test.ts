import { expect, test } from "bun:test";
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
  withEnv,
  withTestDb,
} from "../fixtures/integration-helpers";
import { eventually } from "../fixtures/kabiro-process";

const enc = new TextEncoder();

test(
  "Project Agent admits once per commandId, rejects concurrent turns, stops cleanly, quarantines expired turns, and streams answers",
  () =>
    withTestDb(async (db) => {
      let [release, requested, tail] = [
        Promise.withResolvers<void>(),
        Promise.withResolvers<void>(),
        Promise.withResolvers<void>(),
      ];
      let [reqs, mode] = [0, "normal" as "normal" | "fail" | "stream"];
      const common = {
        id: "chatcmpl-turn",
        created: 1_789_423_600,
        model: "kabiro-turn-regression",
      };
      const model = createMockOpenAIServer(async (body) => {
        reqs++;
        requested.resolve();
        await release.promise;
        if (mode === "fail") return Response.json({ error: { message: "Err" } }, { status: 503 });
        if (body.stream && mode === "stream") {
          return sseResponse(async (c) => {
            const send = (text: string, done = false) =>
              c.enqueue(
                sseChunk(
                  common.id,
                  { content: text },
                  done ? "stop" : null,
                  undefined,
                  common.model,
                ),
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
          content: JSON.stringify({
            output: { kind: "answer", message: "Injected output.", citations: [] },
          }),
        });
      });
      const controller = createProjectAgentController(db);
      const reset = (nextMode: typeof mode) => {
        mode = nextMode;
        [release, requested, tail] = [
          Promise.withResolvers<void>(),
          Promise.withResolvers<void>(),
          Promise.withResolvers<void>(),
        ];
      };
      try {
        await withEnv(
          {
            KABIRO_PLANNING_MODEL_BASE_URL: "",
            KABIRO_PLANNING_MODEL_API_KEY: "",
            KABIRO_MODEL_BASE_URL: model.baseURL,
            KABIRO_MODEL_API_KEY: "owned-test-model",
            KABIRO_PROJECT_AGENT_MODEL: "kabiro-turn-regression",
          },
          async () => {
            const { userId: u, projectId: pid } = await seedProjectGraph(db.client, {
              membership: { role: "developer", manageProject: false },
            });
            // Idempotent admission & concurrency conflict.
            const commandID = uid();
            const first = controller.message({
              projectId: pid,
              text: "Clarify",
              userId: u,
              commandId: commandID,
            });
            await requested.promise;
            await expect(
              controller.message({
                projectId: pid,
                text: "Concurrent",
                userId: u,
                commandId: uid(),
              }),
            ).rejects.toMatchObject({ code: "conflict" });
            release.resolve();
            expect((await first)?.turn?.state).toBe("completed");
            expect(
              (
                await controller.message({
                  projectId: pid,
                  text: "Clarify",
                  userId: u,
                  commandId: commandID,
                })
              )?.entries,
            ).toHaveLength(2);
            expect(reqs).toBe(1);

            // Provider failure preserves user input & Stop interrupts active turn.
            reset("fail");
            release.resolve();
            await expect(
              controller.message({
                projectId: pid,
                text: "Will fail",
                userId: u,
                commandId: uid(),
              }),
            ).rejects.toThrow();

            reset("normal");
            const pending = controller.message({
              projectId: pid,
              text: "Long",
              userId: u,
              commandId: uid(),
            });
            await requested.promise;
            const [active] = await db.client<
              { id: string }[]
            >`SELECT id FROM kabiro.agent_turn WHERE project_id=${pid} ORDER BY created_at DESC LIMIT 1`;
            if (!active) throw new Error("Active turn missing");
            const stopped = await controller.stop({ projectId: pid, turnId: active.id, userId: u });
            release.resolve();
            await pending.catch(() => {});
            expect(stopped?.turn?.state).toBe("stopped");

            // Recover quarantines expired dispatching turns without repeating inference.
            const beforeRecover = reqs;
            const store = createAgentTurnStore(db);
            const [conv] = await db.client<
              { id: string }[]
            >`SELECT id FROM kabiro.ticket_conversation WHERE project_id=${pid} LIMIT 1`;
            if (!conv) throw new Error("Conv missing");
            const { turn } = await store.admit(
              {
                kind: "project-message",
                commandId: uid(),
                projectId: pid,
                ticketId: null,
                conversationId: conv.id,
                createdBy: u,
                text: "Interrupted",
              },
              { mode: "plan", conversationVersion: 1, modelId: "kabiro-turn-regression" },
            );
            await store.getPending(turn.id);
            await store.beginDispatch(turn.id);
            await controller.recover();
            await eventually(
              async () => (await store.get(turn.id))?.state === "failed",
              Boolean,
              "quarantine",
            );
            expect(reqs).toBe(beforeRecover);

            // Incremental SSE answer streaming.
            reset("stream");
            release.resolve();
            const seen: string[] = [];
            const view = await streamConversation(
              async () =>
                new ReadableStream({
                  async start(c) {
                    const res = await controller.message({
                      projectId: pid,
                      text: "Stream me",
                      userId: u,
                      commandId: uid(),
                      observer: {
                        admitted: (turnId) => c.enqueue({ type: "admitted", turnId }),
                        answerText: (turnId, text) => {
                          c.enqueue({ type: "answer", turnId, text });
                          if (text.includes("Hello")) tail.resolve();
                        },
                      },
                    });
                    if (res) c.enqueue({ type: "complete", conversation: res as never });
                    c.close();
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
        );
      } finally {
        release.resolve();
        tail.resolve();
        await controller.shutdown();
        await model.dispose();
      }
    }),
  30_000,
);
