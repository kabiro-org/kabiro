import { expect, test } from "bun:test";
import { activeRuns } from "../../apps/kabiro/src/agents/active-runs";
import { streamConversation } from "../../apps/kabiro/src/agents/conversations/client";
import { createProjectAgentController } from "../../apps/kabiro/src/agents/orchestrator/controller";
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

const enc = new TextEncoder();

test(
  "Project Agent admits once per commandId, rejects concurrent turns, stops cleanly, and streams answers",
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
      let controller: ReturnType<typeof createProjectAgentController> | undefined;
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
            const activeController = createProjectAgentController(db);
            controller = activeController;
            const { userId: u, projectId: pid } = await seedProjectGraph(db.client, {
              membership: { role: "developer", manageProject: false },
            });
            // Idempotent admission & concurrency conflict.
            const commandID = uid();
            const first = activeController.message({
              projectId: pid,
              text: "Clarify",
              userId: u,
              commandId: commandID,
            });
            await requested.promise;
            await expect(
              activeController.message({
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
                await activeController.message({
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
              activeController.message({
                projectId: pid,
                text: "Will fail",
                userId: u,
                commandId: uid(),
              }),
            ).rejects.toThrow();

            reset("normal");
            const pending = activeController.message({
              projectId: pid,
              text: "Long",
              userId: u,
              commandId: uid(),
            });
            await requested.promise;
            const active = activeRuns.all().find((r) => r.projectId === pid);
            if (!active) throw new Error("Active turn missing");
            const stopped = await activeController.stop({
              projectId: pid,
              turnId: active.id,
              userId: u,
            });
            release.resolve();
            await pending.catch(() => {});
            expect(stopped?.turn?.state).toBe("stopped");

            // Incremental SSE answer streaming.
            reset("stream");
            release.resolve();
            const seen: string[] = [];
            const view = await streamConversation(
              async () =>
                new ReadableStream({
                  async start(c) {
                    const res = await activeController.message({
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
        await controller?.shutdown();
        await model.dispose();
      }
    }),
  30_000,
);
