import { expect, test } from "bun:test";
import type { createDatabase } from "#db/client";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/agent/turn-store";
import {
  appendConversationEntry,
  ensureConversationIn,
} from "../../apps/kabiro/src/agents/conversations/store";
import { serverCall } from "../../apps/kabiro/src/platform/server-functions/result";
import { kabiroProcess } from "../fixtures/kabiro-process";
import { callKabiroFunction, conversationCommand } from "../fixtures/server-functions";

const uid = () => crypto.randomUUID();

async function until<T>(observe: () => Promise<T>, accepts: (value: T) => boolean) {
  const deadline = Date.now() + 45_000;
  let cause: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await observe();
      if (accepts(value)) return value;
    } catch (error) {
      cause = error;
    }
    await Bun.sleep(50);
  }
  throw new Error("Owned Kabiro-process recovery timed out", { cause });
}

test("actual Kabiro startup recovers Project input and never replays dispatched inference after SIGKILL", async () => {
  let isolated: Awaited<ReturnType<typeof kabiroProcess>> | undefined;
  let database: ReturnType<typeof createDatabase> | undefined;
  const requests: string[] = [];
  const release = Promise.withResolvers<void>();
  let holdNext = false;
  const model = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname !== "/v1/chat/completions")
        return new Response("Not found", { status: 404 });
      const body = (await request.json()) as { model: string; stream?: boolean };
      requests.push(body.model);
      if (holdNext) {
        holdNext = false;
        await release.promise;
      }
      const content = JSON.stringify({
        output: { kind: "answer", message: "Owned Kabiro-process response", citations: [] },
      });
      const common = { id: "chatcmpl_owned_process", created: 1, model: body.model };
      if (!body.stream)
        return Response.json({
          ...common,
          object: "chat.completion",
          choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
        });
      const sse = (delta: object, finish_reason: string | null) =>
        `data: ${JSON.stringify({ ...common, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
      return new Response(
        `${sse({ role: "assistant", content }, null)}${sse({}, "stop")}data: [DONE]\n\n`,
        {
          headers: { "content-type": "text/event-stream" },
        },
      );
    },
  });

  try {
    isolated = await kabiroProcess(undefined, {
      KABIRO_MODEL_BASE_URL: `http://127.0.0.1:${model.port}/v1`,
      KABIRO_MODEL_API_KEY: "owned-process-model-not-a-secret",
      KABIRO_PROJECT_AGENT_MODEL: "changed-process-default",
    });
    const owned = isolated;
    const { id, base, processes } = owned;
    database = owned.connect();
    const db = database;
    const kill = async (child: ReturnType<typeof Bun.spawn>) => {
      await owned.kill(child);
      expect(child.signalCode).toBe("SIGKILL");
    };
    const initial = await owned.start();
    const cookie = await owned.signIn();
    const [actor] = await db.client<
      { id: string }[]
    >`SELECT id FROM auth."user" WHERE email=${`owned-${id}@kabiro.local`}`;
    if (!actor) throw new Error("Owned process actor missing");
    expect(cookie.length).toBeGreaterThan(0);
    const projectID = uid();
    await db.client`INSERT INTO kabiro.project (id,slug,name,repository_url,default_branch,actor_template_path,created_by)
      VALUES (${projectID},${`owned-${id}`},'Owned process Project','https://example.invalid/owned-process.git','main','.kabiro/actor-template.json',${actor.id})`;
    const conversation = await db.client.begin((sql) =>
      ensureConversationIn(sql, projectID, undefined, actor.id),
    );
    await kill(initial);

    const store = createAgentTurnStore(db);
    const command = {
      kind: "project-message" as const,
      commandId: uid(),
      projectId: projectID,
      ticketId: null,
      conversationId: conversation.id,
      createdBy: actor.id,
      text: "Recover this saved process input",
    };
    const admitted = await store.admit(
      command,
      {
        mode: "plan",
        conversationVersion: conversation.version,
        modelId: "admitted-process-model",
      },
      async (sql, turn) => {
        await appendConversationEntry(sql, conversation.id, {
          kind: "user-message",
          actor: "user",
          mode: "plan",
          body: command.text,
          payload: { commandId: command.commandId, turnId: turn.id },
          citations: [],
          inReplyToEntryId: null,
          requirementRevisionId: null,
          createdBy: actor.id,
        });
      },
    );
    const recovered = await owned.start();
    expect(recovered.pid).not.toBe(initial.pid);
    await until(
      () => store.get(admitted.turn.id),
      (t) => t?.state === "completed",
    );
    expect(requests).toEqual(["admitted-process-model"]);
    const headers = { "content-type": "application/json", origin: base, cookie };
    expect(
      (
        await conversationCommand(
          base,
          projectID,
          { commandId: command.commandId, text: command.text },
          headers,
        )
      ).id,
    ).toBe(conversation.id);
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
    await until(
      async () => requests.length,
      (n) => n === 2,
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
    await until(
      () => store.get(dispatched.id),
      (t) => t?.state === "uncertain",
    );
    expect(Date.now()).toBeGreaterThanOrEqual(expiry);
    release.resolve();
    expect(requests).toHaveLength(2);

    const historyResponse = await callKabiroFunction(base, "getConversation", [projectID], headers);
    expect(historyResponse).toMatchObject({ ok: true });
    const history = (await serverCall(Promise.resolve(historyResponse))) as {
      entries: Array<{ kind: string; body: string }>;
    };
    expect(history.entries.filter((e) => e.kind === "user-message")).toHaveLength(2);
    expect(history.entries.filter((e) => e.kind === "agent-message")).toHaveLength(1);
    expect(
      (
        await conversationCommand(
          base,
          projectID,
          { commandId: uid(), text: "Explicit process retry" },
          headers,
        )
      ).id,
    ).toBe(conversation.id);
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
    release.resolve();
    await isolated?.shutdown();
    await model.stop(true);
    await database?.client.end();
    await isolated?.dispose();
  }
}, 90_000);
