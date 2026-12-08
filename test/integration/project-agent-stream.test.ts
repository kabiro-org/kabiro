import { expect, test } from "bun:test";
import {
  observeConversationStream,
  streamConversation,
} from "../../apps/kabiro/src/agents/conversations/client";
import { serverCall } from "../../apps/kabiro/src/platform/server-functions/result";
import { eventually, kabiroProcess } from "../fixtures/kabiro-process";
import { authenticatedBootstrap, callKabiroFunction } from "../fixtures/server-functions";

const uid = () => crypto.randomUUID();
const enc = new TextEncoder();

const sseChunk = (
  id: string,
  delta: Record<string, unknown>,
  finish_reason: string | null = null,
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number },
) =>
  enc.encode(
    `data: ${JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created: 1,
      model: "owned-stream",
      choices: [{ index: 0, delta, finish_reason }],
      ...(usage ? { usage } : {}),
    })}\n\n`,
  );

function sseResponse(
  write: (controller: ReadableStreamDefaultController<Uint8Array>) => Promise<void> | void,
) {
  return new Response(new ReadableStream({ start: write }), {
    headers: { "content-type": "text/event-stream" },
  });
}

async function withStreamHost<T>(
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
  const provider = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler });
  const isolated = await kabiroProcess(undefined, {
    KABIRO_PROJECT_AGENT_MODEL: "owned-stream",
    KABIRO_MODEL_BASE_URL: `http://127.0.0.1:${provider.port}/v1`,
  });
  const database = isolated.connect();
  const projectID = uid();
  const cleanups: Array<() => Promise<void> | void> = [];
  try {
    await isolated.start();
    const cookie = await isolated.signIn();
    const userID = (await authenticatedBootstrap(isolated.base, { cookie })).session.user.id;
    await database.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
      VALUES (${projectID},${`${slugPrefix}-${projectID.slice(0, 8)}`},'Owned Stream','https://example.invalid/stream.git','main','.kabiro/actor-template.json',${userID})`;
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
    await isolated.dispose();
    await provider.stop(true);
  }
}

// Real compiled functions, authenticated native streaming, Mastra and owned SQL.
test.each(["complete", "disconnect", "invalid", "revoked"] as const)(
  "Project answer stream: %s",
  async (outcome) => {
    const release = Promise.withResolvers<void>(),
      prefixSent = Promise.withResolvers<void>();
    let requests = 0;
    await withStreamHost(
      "stream",
      async (request) => {
        requests++;
        expect(((await request.json()) as { stream: boolean }).stream).toBe(true);
        return sseResponse(async (c) => {
          c.enqueue(
            sseChunk("owned-stream", {
              role: "assistant",
              content: '{"output":{"kind":"answer","message":"**Hello**',
            }),
          );
          prefixSent.resolve();
          await release.promise;
          c.enqueue(
            sseChunk("owned-stream", {
              role: "assistant",
              content:
                outcome === "invalid"
                  ? ' world[^1]","citations":[{"source":"knowledge","id":"not-a-uuid","label":"Invalid citation","reference":1}]}}'
                  : ' world","citations":[]}}',
            }),
          );
          c.enqueue(
            sseChunk("owned-stream", {}, "stop", {
              prompt_tokens: 10,
              completion_tokens: 5,
              total_tokens: 15,
            }),
          );
          c.enqueue(enc.encode("data: [DONE]\n\n"));
          c.close();
        });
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
            prefixSent.promise
              .then(() => Bun.sleep(5000))
              .then(() => {
                throw new Error("No live answer before completion");
              }),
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
            entries: [{ kind: "user-message" }, { kind: "agent-message", body: "**Hello** world" }],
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
        expect(state).toBe(outcome === "invalid" || outcome === "revoked" ? "failed" : "completed");
        expect(await entryKinds()).toEqual(
          state === "completed" ? ["user-message", "agent-message"] : ["user-message"],
        );
        expect(requests).toBe(1);
      },
    );
  },
  60_000,
);

test("Project answer stream: disconnect then observeConversationTurn replays cached chunks and completes without replaying inference", async () => {
  const release = Promise.withResolvers<void>(),
    prefixSent = Promise.withResolvers<void>();
  let requests = 0;
  await withStreamHost(
    "resume",
    () => {
      requests++;
      return sseResponse(async (c) => {
        c.enqueue(
          sseChunk("owned-resumable", {
            role: "assistant",
            content: '{"output":{"kind":"answer","message":"**Resumable**',
          }),
        );
        prefixSent.resolve();
        await release.promise;
        c.enqueue(
          sseChunk("owned-resumable", { role: "assistant", content: ' reply","citations":[]}}' }),
        );
        c.enqueue(
          sseChunk("owned-resumable", {}, "stop", {
            prompt_tokens: 10,
            completion_tokens: 5,
            total_tokens: 15,
          }),
        );
        c.enqueue(enc.encode("data: [DONE]\n\n"));
        c.close();
      });
    },
    async ({ base, cookie, projectID, sendStream, onCleanup }) => {
      const firstAbort = new AbortController();
      const admittedTurn = Promise.withResolvers<string>(),
        firstText = Promise.withResolvers<string>();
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
          prefixSent.promise
            .then(() => Bun.sleep(5000))
            .then(() => {
              throw new Error("Cached prefix was not replayed");
            }),
        ]),
      ).toBe("**Resumable**");
      release.resolve();
      const finalView = await completed.promise;
      expect(observedAnswers.at(-1)).toBe("**Resumable** reply");
      expect(finalView).toMatchObject({
        entries: [{ kind: "user-message" }, { kind: "agent-message", body: "**Resumable** reply" }],
      });
      expect(requests).toBe(1);
    },
  );
}, 60_000);

test("stopConversationTurn settles an active Project Agent turn cleanly and streams progress before stop", async () => {
  const release = Promise.withResolvers<void>(),
    prefixSent = Promise.withResolvers<void>();
  await withStreamHost(
    "stop",
    () =>
      sseResponse(async (c) => {
        c.enqueue(
          sseChunk("owned-stop", {
            role: "assistant",
            content: '{"output":{"kind":"answer","message":"Working on it',
          }),
        );
        prefixSent.resolve();
        await release.promise;
        c.close();
      }),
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
      ).toMatchObject({
        turn: { id: turnId, state: "stopped" },
      });
      expect(await pending).toMatchObject({ turn: { id: turnId, state: "stopped" } });
    },
  );
}, 60_000);

test("main Orchestrator receives inline projectPulse and routes instructions via readWorkerStatus & routeToWorker", async () => {
  let requests = 0,
    capturedPrompt = "";
  let capturedToolNames: string[] = [];
  const ticketID = uid();
  await withStreamHost(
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
        return sseResponse((c) => {
          c.enqueue(
            sseChunk("orch-step-1", {
              role: "assistant",
              tool_calls: [
                {
                  index: 0,
                  id: "call-status",
                  type: "function",
                  function: {
                    name: "readWorkerStatus",
                    arguments: JSON.stringify({ ticketId: ticketID }),
                  },
                },
                {
                  index: 1,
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
            }),
          );
          c.enqueue(
            sseChunk("orch-step-1", {}, "tool_calls", {
              prompt_tokens: 10,
              completion_tokens: 10,
              total_tokens: 20,
            }),
          );
          c.enqueue(enc.encode("data: [DONE]\n\n"));
          c.close();
        });
      }
      const payload = JSON.stringify({
        output: {
          kind: "answer",
          message: "Checked status and forwarded your fallback instruction to the Ticket thread.",
          citations: [],
        },
      });
      return sseResponse((c) => {
        c.enqueue(sseChunk("orch-step-2", { role: "assistant", content: payload }));
        c.enqueue(
          sseChunk("orch-step-2", {}, "stop", {
            prompt_tokens: 15,
            completion_tokens: 10,
            total_tokens: 25,
          }),
        );
        c.enqueue(enc.encode("data: [DONE]\n\n"));
        c.close();
      });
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
