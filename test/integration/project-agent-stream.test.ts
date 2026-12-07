import { expect, test } from "bun:test";
import {
  observeConversationStream,
  streamConversation,
} from "../../apps/kabiro/src/conversations/client";
import { serverCall } from "../../apps/kabiro/src/server-functions/result";
import { eventually, kabiroProcess } from "../fixtures/kabiro-process";
import { authenticatedBootstrap, callKabiroFunction } from "../fixtures/server-functions";

// Real compiled functions, authenticated native streaming, Mastra and owned SQL.
test.each(["complete", "disconnect", "invalid", "revoked"] as const)(
  "Project answer stream: %s",
  async (outcome) => {
    const release = Promise.withResolvers<void>();
    let requests = 0;
    const prefixSent = Promise.withResolvers<void>();
    const provider = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        requests++;
        const body = (await request.json()) as { stream: boolean };
        expect(body.stream).toBe(true);
        const encoder = new TextEncoder();
        return new Response(
          new ReadableStream({
            async start(controller) {
              const emit = (content: string, finished = false) =>
                controller.enqueue(
                  encoder.encode(
                    `data: ${JSON.stringify({
                      id: "owned-stream",
                      object: "chat.completion.chunk",
                      created: 1,
                      model: "owned-stream",
                      choices: [
                        {
                          index: 0,
                          delta: finished ? {} : { role: "assistant", content },
                          finish_reason: finished ? "stop" : null,
                        },
                      ],
                      ...(finished
                        ? { usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }
                        : {}),
                    })}\n\n`,
                  ),
                );
              emit('{"output":{"kind":"answer","message":"**Hello**');
              prefixSent.resolve();
              await release.promise;
              emit(
                outcome === "invalid"
                  ? ' world[^1]","citations":[{"source":"knowledge","id":"not-a-uuid","label":"Invalid citation","reference":1}]}}'
                  : ' world","citations":[]}}',
              );
              emit("", true);
              controller.enqueue(encoder.encode("data: [DONE]\n\n"));
              controller.close();
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    const isolated = await kabiroProcess(undefined, {
      KABIRO_PROJECT_AGENT_MODEL: "owned-stream",
      KABIRO_MODEL_BASE_URL: `http://127.0.0.1:${provider.port}/v1`,
    });
    const database = isolated.connect();
    const projectID = crypto.randomUUID();
    const commandId = crypto.randomUUID();
    const firstText = Promise.withResolvers<string>();
    const abort = new AbortController();
    let pending: Promise<unknown> | undefined;
    try {
      await isolated.start();
      const cookie = await isolated.signIn();
      const session = await authenticatedBootstrap(isolated.base, { cookie });
      const userID = session.session.user.id;
      await database.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
        VALUES (${projectID},${`stream-${projectID.slice(0, 8)}`},'Owned Streaming','https://example.invalid/stream.git','main','.kabiro/actor-template.json',${userID})`;
      pending = streamConversation(
        (signal) =>
          serverCall(
            callKabiroFunction(
              isolated.base,
              "sendConversationMessage",
              [projectID, { text: "Say hello", commandId }],
              { cookie },
              signal,
            ),
          ),
        { signal: abort.signal },
        (event) => {
          if (event.type === "answer") firstText.resolve(event.text);
        },
      );
      void pending.catch(() => {});
      expect(
        await Promise.race([
          firstText.promise,
          pending.then(() => {
            throw new Error("The message completed without provisional text");
          }),
          // The proof checks delivery before provider completion, not a cold
          // SQL/admission latency SLA. Start this clock at the actual prefix.
          prefixSent.promise
            .then(() => Bun.sleep(5000))
            .then(() => {
              throw new Error("No live answer before completion");
            }),
        ]),
      ).toBe("**Hello**");
      const before =
        await database.client`SELECT kind FROM kabiro.conversation_entry entry JOIN kabiro.ticket_conversation conversation ON conversation.id=entry.conversation_id WHERE conversation.project_id=${projectID}`;
      expect(before.map((entry) => entry["kind"])).toEqual(["user-message"]);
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
        async () => {
          const [row] =
            await database.client`SELECT state FROM kabiro.agent_turn WHERE command_id=${commandId}`;
          return row?.["state"];
        },
        (value) => value === "completed" || value === "failed",
        "Owned streaming turn did not settle",
      );
      expect(state).toBe(outcome === "invalid" || outcome === "revoked" ? "failed" : "completed");
      const after =
        await database.client`SELECT kind FROM kabiro.conversation_entry entry JOIN kabiro.ticket_conversation conversation ON conversation.id=entry.conversation_id WHERE conversation.project_id=${projectID} ORDER BY ordinal`;
      expect(after.map((entry) => entry["kind"])).toEqual(
        state === "completed" ? ["user-message", "agent-message"] : ["user-message"],
      );
      expect(requests).toBe(1);
    } finally {
      release.resolve();
      await pending?.catch(() => {});
      await database.client.end();
      await isolated.dispose();
      await provider.stop(true);
    }
  },
  60_000,
);

test("Project answer stream: disconnect then observeConversationTurn replays cached chunks and completes without replaying inference", async () => {
  const release = Promise.withResolvers<void>();
  const prefixSent = Promise.withResolvers<void>();
  let requests = 0;
  const provider = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch() {
      requests++;
      const encoder = new TextEncoder();
      return new Response(
        new ReadableStream({
          async start(controller) {
            const emit = (content: string, finished = false) =>
              controller.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify({
                    id: "owned-resumable",
                    object: "chat.completion.chunk",
                    created: 1,
                    model: "owned-stream",
                    choices: [
                      {
                        index: 0,
                        delta: finished ? {} : { role: "assistant", content },
                        finish_reason: finished ? "stop" : null,
                      },
                    ],
                    ...(finished
                      ? { usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }
                      : {}),
                  })}\n\n`,
                ),
              );
            emit('{"output":{"kind":"answer","message":"**Resumable**');
            prefixSent.resolve();
            await release.promise;
            emit(' reply","citations":[]}}');
            emit("", true);
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  const isolated = await kabiroProcess(undefined, {
    KABIRO_PROJECT_AGENT_MODEL: "owned-stream",
    KABIRO_MODEL_BASE_URL: `http://127.0.0.1:${provider.port}/v1`,
  });
  const database = isolated.connect();
  const projectID = crypto.randomUUID();
  const commandId = crypto.randomUUID();
  const firstAbort = new AbortController();
  const admittedTurn = Promise.withResolvers<string>();
  const firstText = Promise.withResolvers<string>();
  let pending: Promise<unknown> | undefined;
  let detachObserve: (() => void) | undefined;
  try {
    await isolated.start();
    const cookie = await isolated.signIn();
    const session = await authenticatedBootstrap(isolated.base, { cookie });
    const userID = session.session.user.id;
    await database.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
        VALUES (${projectID},${`resume-${projectID.slice(0, 8)}`},'Owned Resumable','https://example.invalid/resume.git','main','.kabiro/actor-template.json',${userID})`;

    pending = streamConversation(
      (signal) =>
        serverCall(
          callKabiroFunction(
            isolated.base,
            "sendConversationMessage",
            [projectID, { text: "Resume me", commandId }],
            { cookie },
            signal,
          ),
        ),
      { signal: firstAbort.signal },
      (event) => {
        if (event.type === "admitted") admittedTurn.resolve(event.turnId);
        if (event.type === "answer") firstText.resolve(event.text);
      },
    );
    void pending.catch(() => {});

    const turnId = await admittedTurn.promise;
    expect(await firstText.promise).toBe("**Resumable**");

    // Simulate browser reload / connection drop mid-stream.
    firstAbort.abort();
    await expect(pending).rejects.toThrow();

    // Reconnect with read-only observeConversationTurn: must replay cached prefix BEFORE release.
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
            isolated.base,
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

    // Now release the tail of the provider stream; observer receives live tail and final committed view.
    release.resolve();
    const finalView = await completed.promise;
    expect(observedAnswers.at(-1)).toBe("**Resumable** reply");
    expect(finalView).toMatchObject({
      entries: [{ kind: "user-message" }, { kind: "agent-message", body: "**Resumable** reply" }],
    });
    expect(requests).toBe(1);
  } finally {
    detachObserve?.();
    release.resolve();
    await pending?.catch(() => {});
    await database.client.end();
    await isolated.dispose();
    await provider.stop(true);
  }
}, 60_000);

test("stopConversationTurn settles an active Project Agent turn cleanly and streams progress before stop", async () => {
  const release = Promise.withResolvers<void>();
  const prefixSent = Promise.withResolvers<void>();
  const provider = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch() {
      const encoder = new TextEncoder();
      return new Response(
        new ReadableStream({
          async start(controller) {
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({
                  id: "owned-stop",
                  object: "chat.completion.chunk",
                  created: 1,
                  model: "owned-stream",
                  choices: [
                    {
                      index: 0,
                      delta: {
                        role: "assistant",
                        content: '{"output":{"kind":"answer","message":"Working on it',
                      },
                      finish_reason: null,
                    },
                  ],
                })}\n\n`,
              ),
            );
            prefixSent.resolve();
            await release.promise;
            controller.close();
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  const isolated = await kabiroProcess(undefined, {
    KABIRO_PROJECT_AGENT_MODEL: "owned-stream",
    KABIRO_MODEL_BASE_URL: `http://127.0.0.1:${provider.port}/v1`,
  });
  const database = isolated.connect();
  const projectID = crypto.randomUUID();
  const commandId = crypto.randomUUID();
  const admittedTurn = Promise.withResolvers<string>();
  const seenProgress: { phase: string; completedLookups: number }[] = [];
  let pending: Promise<unknown> | undefined;
  try {
    await isolated.start();
    const cookie = await isolated.signIn();
    const session = await authenticatedBootstrap(isolated.base, { cookie });
    const userID = session.session.user.id;
    await database.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
        VALUES (${projectID},${`stop-${projectID.slice(0, 8)}`},'Owned Stop','https://example.invalid/stop.git','main','.kabiro/actor-template.json',${userID})`;

    pending = streamConversation(
      (signal) =>
        serverCall(
          callKabiroFunction(
            isolated.base,
            "sendConversationMessage",
            [projectID, { text: "Long analysis", commandId }],
            { cookie },
            signal,
          ),
        ),
      {},
      (event) => {
        if (event.type === "admitted") admittedTurn.resolve(event.turnId);
        if (event.type === "progress") seenProgress.push(event.progress);
      },
    );
    void pending.catch(() => {});

    const turnId = await admittedTurn.promise;
    await prefixSent.promise;
    expect(seenProgress.length).toBeGreaterThanOrEqual(1);

    const stoppedView = await serverCall(
      callKabiroFunction(isolated.base, "stopConversationTurn", [projectID, { turnId }], {
        cookie,
      }),
    );
    expect(stoppedView).toMatchObject({
      turn: { id: turnId, state: "stopped" },
    });
    const streamResult = await pending;
    expect(streamResult).toMatchObject({
      turn: { id: turnId, state: "stopped" },
    });
  } finally {
    release.resolve();
    await pending?.catch(() => {});
    await database.client.end();
    await isolated.dispose();
    await provider.stop(true);
  }
}, 60_000);

test("main Orchestrator receives inline projectPulse and routes instructions via readWorkerStatus & routeToWorker", async () => {
  let requests = 0;
  let capturedPrompt = "";
  let capturedToolNames: string[] = [];
  const ticketID = crypto.randomUUID();
  const provider = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      requests++;
      const body = (await request.json()) as {
        messages: { role: string; content: unknown }[];
        tools?: { function: { name: string } }[];
      };
      if (requests === 1) {
        capturedPrompt = JSON.stringify(body.messages);
        capturedToolNames = (body.tools ?? []).map((t) => t.function.name);
        const encoder = new TextEncoder();
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify({
                    id: "orch-step-1",
                    object: "chat.completion.chunk",
                    created: 1,
                    model: "owned-stream",
                    choices: [
                      {
                        index: 0,
                        delta: {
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
                        },
                        finish_reason: null,
                      },
                    ],
                  })}\n\n`,
                ),
              );
              controller.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify({
                    id: "orch-step-1",
                    object: "chat.completion.chunk",
                    created: 1,
                    model: "owned-stream",
                    choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
                    usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
                  })}\n\n`,
                ),
              );
              controller.enqueue(encoder.encode("data: [DONE]\n\n"));
              controller.close();
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      const encoder = new TextEncoder();
      const payload = JSON.stringify({
        output: {
          kind: "answer",
          message: "Checked status and forwarded your fallback instruction to the Ticket thread.",
          citations: [],
        },
      });
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({
                  id: "orch-step-2",
                  object: "chat.completion.chunk",
                  created: 1,
                  model: "owned-stream",
                  choices: [
                    {
                      index: 0,
                      delta: { role: "assistant", content: payload },
                      finish_reason: null,
                    },
                  ],
                })}\n\n`,
              ),
            );
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({
                  id: "orch-step-2",
                  object: "chat.completion.chunk",
                  created: 1,
                  model: "owned-stream",
                  choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
                  usage: { prompt_tokens: 15, completion_tokens: 10, total_tokens: 25 },
                })}\n\n`,
              ),
            );
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  const isolated = await kabiroProcess(undefined, {
    KABIRO_PROJECT_AGENT_MODEL: "owned-stream",
    KABIRO_MODEL_BASE_URL: `http://127.0.0.1:${provider.port}/v1`,
  });
  const database = isolated.connect();
  const projectID = crypto.randomUUID();
  const commandId = crypto.randomUUID();
  try {
    await isolated.start();
    const cookie = await isolated.signIn();
    const session = await authenticatedBootstrap(isolated.base, { cookie });
    const userID = session.session.user.id;
    await database.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
        VALUES (${projectID},${`orch-${projectID.slice(0, 8)}`},'Owned Orchestrator','https://example.invalid/orch.git','main','.kabiro/actor-template.json',${userID})`;
    await database.client`INSERT INTO kabiro.ticket(id,project_id,title,description,state,created_by)
        VALUES (${ticketID},${projectID},'Auth Refresh Fallback','Handle missing REDIS_URL gracefully','ready',${userID})`;

    const finalView = await streamConversation(
      (signal) =>
        serverCall(
          callKabiroFunction(
            isolated.base,
            "sendConversationMessage",
            [
              projectID,
              { text: "Check Auth Refresh status and tell it to use the fallback.", commandId },
            ],
            { cookie },
            signal,
          ),
        ),
      {},
      () => {},
    );
    expect(capturedPrompt).toContain("projectPulse");
    expect(capturedPrompt).toContain("Auth Refresh Fallback");
    expect(capturedToolNames).toContain("readWorkerStatus");
    expect(capturedToolNames).toContain("routeToWorker");
    expect(capturedToolNames).toContain("stopWorker");
    expect(finalView.entries.some((entry) => entry.payload["kabiroAction"] !== undefined)).toBe(
      true,
    );
    const routed = await database.client<{ body: string }[]>`
      SELECT entry.body
      FROM kabiro.conversation_entry entry
      JOIN kabiro.ticket_conversation conv ON conv.id = entry.conversation_id
      WHERE conv.project_id = ${projectID} AND conv.ticket_id = ${ticketID}
      ORDER BY entry.ordinal DESC
      LIMIT 1`;
    expect(routed[0]?.body).toBe("Use the in-memory fallback for tests.");
  } finally {
    await database.client.end();
    await isolated.dispose();
    await provider.stop(true);
  }
}, 60_000);
