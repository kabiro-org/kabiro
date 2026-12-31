import { expect, test } from "bun:test";
import { conversationEntry, ticketConversation } from "#db/schema";
import { activeRuns } from "../../apps/kabiro/src/agents/active-runs";
import { streamConversation } from "../../apps/kabiro/src/agents/conversations/client";
import { createProjectAgentController } from "../../apps/kabiro/src/agents/orchestrator/controller";
import {
  chatCompletionResponse,
  createMockOpenAIServer,
  seedProjectGraph,
  uid,
  withEnv,
  withTestDb,
} from "../fixtures/integration-helpers";

test.each([0, 200, 201, 450])("Planning message pages retain all %i entries", (count) =>
  withTestDb(async (database) => {
    const { projectId, userId } = await seedProjectGraph(database.client);
    const conversationId = uid();
    await database.db
      .insert(ticketConversation)
      .values({ id: conversationId, projectId, createdBy: userId });
    if (count)
      await database.db.insert(conversationEntry).values(
        Array.from({ length: count }, (_, index) => ({
          id: uid(),
          conversationId,
          ordinal: index + 1,
          kind: "user-message" as const,
          actor: "user" as const,
          mode: "plan" as const,
          body: `Message ${index + 1}`,
        })),
      );
    const controller = createProjectAgentController(database);
    try {
      let page = await controller.get(projectId, undefined, userId, conversationId);
      expect(page?.hasMore).toBe(count > 200);
      const ordinals = page?.entries.map((entry) => entry.ordinal) ?? [];
      while (page?.hasMore) {
        const before = page.entries[0]?.ordinal;
        page = await controller.get(
          projectId,
          undefined,
          userId,
          conversationId,
          undefined,
          before,
        );
        expect(page?.entries.every((entry) => before !== undefined && entry.ordinal < before)).toBe(
          true,
        );
        ordinals.unshift(...(page?.entries.map((entry) => entry.ordinal) ?? []));
      }
      expect(ordinals).toEqual(Array.from({ length: count }, (_, index) => index + 1));
      let catchup = await controller.get(projectId, undefined, userId, conversationId, 0);
      const caughtUp = catchup?.entries.map((entry) => entry.ordinal) ?? [];
      while (catchup?.nextAfterOrdinal !== undefined) {
        catchup = await controller.get(
          projectId,
          undefined,
          userId,
          conversationId,
          catchup.nextAfterOrdinal,
        );
        caughtUp.push(...(catchup?.entries.map((entry) => entry.ordinal) ?? []));
      }
      expect(caughtUp).toEqual(Array.from({ length: count }, (_, index) => index + 1));
      const delta = await controller.get(
        projectId,
        undefined,
        userId,
        conversationId,
        Math.max(0, count - 1),
      );
      expect(delta?.entries.map((entry) => entry.ordinal)).toEqual(count ? [count] : []);
    } finally {
      await controller.shutdown();
    }
  }),
);

test.each(["developer", "product-contributor"] as const)(
  "Planning cursors advance across hidden pages for %s",
  (role) =>
    withTestDb(async (database) => {
      const { projectId, userId } = await seedProjectGraph(database.client, {
        membership: { role },
      });
      const conversationId = uid();
      await database.db
        .insert(ticketConversation)
        .values({ id: conversationId, projectId, createdBy: userId });
      await database.db.insert(conversationEntry).values(
        Array.from({ length: 450 }, (_, index) => ({
          id: uid(),
          conversationId,
          ordinal: index + 1,
          kind: "agent-message" as const,
          actor: "project-agent" as const,
          mode: "plan" as const,
          body: "History",
          payload: index >= 50 ? { visibility: "developer" } : {},
        })),
      );
      const controller = createProjectAgentController(database);
      try {
        let page = await controller.get(projectId, undefined, userId, conversationId);
        expect(page?.hasMore).toBe(true);
        expect(page?.olderOrdinal).toBe(251);
        expect(page?.entries).toHaveLength(role === "developer" ? 200 : 0);
        page = await controller.get(
          projectId,
          undefined,
          userId,
          conversationId,
          undefined,
          page?.olderOrdinal,
        );
        expect(page?.olderOrdinal).toBe(51);
        page = await controller.get(
          projectId,
          undefined,
          userId,
          conversationId,
          undefined,
          page?.olderOrdinal,
        );
        expect(page?.entries).toHaveLength(50);
        expect(page?.hasMore).toBe(false);
      } finally {
        await controller.shutdown();
      }
    }),
);

test.each([0, 40, 41, 85])("Planning thread pages include all %i tied-timestamp threads", (count) =>
  withTestDb(async (database) => {
    const { projectId, userId } = await seedProjectGraph(database.client);
    if (count)
      await database.db
        .insert(ticketConversation)
        .values(Array.from({ length: count }, () => ({ id: uid(), projectId, createdBy: userId })));
    const controller = createProjectAgentController(database);
    try {
      let page = await controller.listSessions(projectId, userId);
      expect(page.sessions).toHaveLength(Math.min(count, 40));
      expect(page.hasMore).toBe(count > 40);
      const ids = page.sessions.map((session) => session.id);
      while (page.hasMore) {
        page = await controller.listSessions(projectId, userId, page.olderCursor);
        ids.push(...page.sessions.map((session) => session.id));
      }
      expect(ids).toHaveLength(count);
      expect(new Set(ids).size).toBe(count);
    } finally {
      await controller.shutdown();
    }
  }),
);

test(
  "Project Agent admits once per commandId, rejects concurrent turns, stops cleanly, and delivers answers",
  () =>
    withTestDb(async (db) => {
      let [release, requested] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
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
        return chatCompletionResponse(body.stream, common, {
          toolCalls: [
            {
              id: "obj",
              type: "function",
              function: {
                name: "generate_object",
                arguments: JSON.stringify({
                  output: {
                    kind: "answer",
                    message: mode === "stream" ? "Hello world" : "Injected output.",
                    citations: [],
                  },
                }),
              },
            },
          ],
        });
      });
      let controller: ReturnType<typeof createProjectAgentController> | undefined;
      const reset = (nextMode: typeof mode) => {
        mode = nextMode;
        [release, requested] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      };
      try {
        await withEnv(
          {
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
                          c.enqueue({ type: "answer", turnId, delta: text, replace: true });
                        },
                      },
                    });
                    if (res) c.enqueue({ type: "complete", conversation: res as never });
                    c.close();
                  },
                }),
              {},
              (ev) => {
                if (ev.type === "answer") seen.push(ev.delta);
              },
            );
            expect(seen.some((t) => t.includes("Hello"))).toBe(true);
            expect(view.entries.at(-1)?.body).toBe("Hello world");

            // Auto-settle stale (>14d) project conversations while leaving recent & ticket threads untouched.
            const { settleStaleConversations } = await import(
              "../../apps/kabiro/src/agents/conversations/api"
            );
            const staleConvID = uid();
            const ticketConvID = uid();
            const ticketID = uid();
            await db.client`
              INSERT INTO kabiro.ticket (id, project_id, title, created_by)
              VALUES (${ticketID}, ${pid}, 'Active ticket', ${u})
            `;
            await db.client`
              INSERT INTO kabiro.ticket_conversation (id, project_id, ticket_id, mode, created_by, updated_at)
              VALUES
                (${staleConvID}, ${pid}, NULL, 'plan', ${u}, now() - interval '20 days'),
                (${ticketConvID}, ${pid}, ${ticketID}, 'plan', ${u}, now() - interval '20 days')
            `;
            const settledCount = await settleStaleConversations(db, 14);
            expect(settledCount).toBe(1);
            const rows = await db.client<{ id: string; settled_at: Date | null }[]>`
              SELECT id, settled_at FROM kabiro.ticket_conversation
              WHERE id IN (${staleConvID}, ${ticketConvID}, ${view.id})
            `;
            const byId = new Map(rows.map((r) => [r.id, r.settled_at]));
            expect(byId.get(staleConvID)).not.toBeNull();
            expect(byId.get(ticketConvID)).toBeNull();
            expect(byId.get(view.id)).toBeNull();
          },
        );
      } finally {
        release.resolve();
        await controller?.shutdown();
        await model.dispose();
      }
    }),
  30_000,
);
