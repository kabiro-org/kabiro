import { expect, test } from "bun:test";
import { agentViewSchema } from "../../apps/kabiro/src/agents/agent/contracts";
import { createAgentService } from "../../apps/kabiro/src/agents/agent/service";
import { CommandError } from "../../apps/kabiro/src/shared/command-error";
import { streamConversation } from "../../apps/kabiro/src/agents/conversations/client";
import type { ConversationView } from "../../apps/kabiro/src/agents/project-agent/contracts";
import { createConversationService } from "../../apps/kabiro/src/agents/project-agent/service";
import type { KabiroServices } from "../../apps/kabiro/src/platform/server-functions/context";
import { serverCall } from "../../apps/kabiro/src/platform/server-functions/result";
import {
  callKabiroFunction,
  compiledKabiroEndpoint,
  decodeKabiroResponse as decodeResponse,
  kabiroFunctionRequest,
} from "../fixtures/server-functions";

const uid = () => crypto.randomUUID();

async function startCompiledServer(
  services: Partial<KabiroServices>,
  session: () => Promise<{ user: { id: string } } | null>,
) {
  let endpoint: Awaited<ReturnType<typeof compiledKabiroEndpoint>>;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 180,
    fetch: (request) => endpoint(request),
  });
  endpoint = await compiledKabiroEndpoint({
    origin: server.url.origin,
    services: services as unknown as KabiroServices,
    session,
    maintenance: async () => false,
    requireFresh: async () => {},
  });
  return server;
}

test("native CSRF accepts only the configured canonical origin across proxy Fetch Metadata", async () => {
  const [origin, actor, change] = ["https://owned-canonical-kabiro.test", uid(), uid()];
  let reads = 0;
  const value = agentViewSchema.parse({
    state: "idle",
    messages: [],
    messagesAvailable: true,
    sessionAvailable: false,
    runtimeConnected: false,
    stopPending: false,
    stopId: null,
  });
  const endpoint = await compiledKabiroEndpoint({
    origin,
    services: {
      agent: {
        get: async () => {
          reads++;
          return value;
        },
      },
    } as unknown as KabiroServices,
    session: async () => ({ user: { id: actor } }),
    maintenance: async () => false,
    requireFresh: async () => {},
  });
  for (const site of ["same-site", "cross-site"]) {
    const res = await endpoint(
      await kabiroFunctionRequest(origin, "getAgentView", [change], { "sec-fetch-site": site }),
    );
    expect(await decodeResponse(res)).toMatchObject({ ok: true });
  }
  for (const headers of [
    { origin: "https://foreign.test", "sec-fetch-site": "cross-site" },
    { "sec-fetch-site": "none" },
  ]) {
    expect(
      (await endpoint(await kabiroFunctionRequest(origin, "getAgentView", [change], headers)))
        .status,
    ).toBe(403);
  }
  expect(reads).toBe(2);
});

test("compiled Project message streams admit once before provisional text and finish after the browser disconnects", async () => {
  const [actor, project, turn, command] = [uid(), uid(), uid(), uid()];
  const [release, finished, text, admitted] = [
    Promise.withResolvers<void>(),
    Promise.withResolvers<void>(),
    Promise.withResolvers<string>(),
    Promise.withResolvers<void>(),
  ];
  let starts = 0;
  let authenticated = true;
  const result: ConversationView = {
    id: uid(),
    projectId: project,
    mode: "plan",
    version: 1,
    contextId: null,
    activeCodingContextId: null,
    isActiveCoding: false,
    contexts: [],
    codingHistory: null,
    entries: [],
  };
  const unused = async () => {
    throw new Error("Not used");
  };
  const conversations = createConversationService({
    access: {
      requireProject: async (userID, projectID) => {
        expect([userID, projectID]).toEqual([actor, project]);
      },
    },
    controller: {
      get: async () => result as never,
      newConversation: unused,
      answer: unused,
      confirmEpic: unused,
      observe: unused,
      stop: unused,
      async message(projectID, ticketID, message, userID, commandID, intent, observer, contextID) {
        expect([projectID, ticketID, message, userID, commandID, intent, contextID]).toEqual([
          project,
          undefined,
          "Retain my message",
          actor,
          command,
          undefined,
          undefined,
        ]);
        starts++;
        observer?.admitted(turn);
        observer?.answerText(turn, "Grüße before completion");
        await release.promise;
        finished.resolve();
        return result as never;
      },
    },
  });
  const server = await startCompiledServer({ conversations }, async () =>
    authenticated ? { user: { id: actor } } : null,
  );
  const abort = new AbortController();
  const pending = streamConversation(
    async (signal) =>
      serverCall(
        callKabiroFunction(
          server.url.origin,
          "sendConversationMessage",
          [project, { commandId: command, text: "Retain my message" }],
          {},
          signal,
        ),
      ),
    { signal: abort.signal },
    (event) => {
      if (event.type === "admitted") admitted.resolve();
      if (event.type === "answer") text.resolve(event.text);
    },
  );
  void pending.catch(() => {});
  try {
    await admitted.promise;
    expect(
      await Promise.race([
        text.promise,
        Bun.sleep(500).then(() => {
          throw new Error("Admission arrived but the first answer was lost before completion");
        }),
      ]),
    ).toBe("Grüße before completion");
    expect(starts).toBe(1);
    abort.abort();
    await expect(pending).rejects.toThrow();
    release.resolve();
    await finished.promise;
    expect(starts).toBe(1);
    authenticated = false;
    expect(
      (
        await fetch(
          await kabiroFunctionRequest(server.url.origin, "sendConversationMessage", [
            project,
            { commandId: command, text: "Retain my message" },
          ]),
        )
      ).status,
    ).toBe(401);
  } finally {
    abort.abort();
    release.resolve();
    await pending.catch(() => {});
    await server.stop(true);
  }
}, 15_000);

test("compiled Coding observations recheck current sessions and membership, reconnect by reading and never invoke commands", async () => {
  const [actor, change, project] = [uid(), uid(), uid()];
  let authenticated = true;
  let membership = true;
  let developer = true;
  let subscriptions = 0;
  let detached = 0;
  let commands = 0;
  let reads = 0;
  let notify = () => {};
  const snapshot = () =>
    agentViewSchema.parse({
      state: "working",
      messagesAvailable: true,
      sessionAvailable: true,
      runtimeConnected: true,
      stopPending: false,
      stopId: null,
      messages: [
        {
          id: "file-tool",
          role: "tool",
          text: "Read file",
          at: 1,
          activity: {
            name: "read",
            status: "completed",
            navigation: { path: "private/source.ts" },
          },
        },
      ],
    });
  const unused = async () => {
    commands++;
    throw new Error("Read must not invoke a command");
  };
  const agent = createAgentService({
    access: {
      async requireChange(userID, changeID) {
        expect([userID, changeID]).toEqual([actor, change]);
        if (!membership) throw new CommandError("not-found", "Change not found");
        return project;
      },
      canDevelop: async () => developer,
      requireDevelopment: unused,
    },
    controller: {
      get: async () => {
        reads++;
        return snapshot() as never;
      },
      start: unused,
      stop: unused,
      recheckStop: unused,
      newConversation: unused,
      prompt: unused,
      subscribeActivity(_id, wake) {
        subscriptions++;
        notify = wake;
        return () => {
          detached++;
        };
      },
    },
  });
  const server = await startCompiledServer({ agent }, async () =>
    authenticated ? { user: { id: actor } } : null,
  );
  const [first, second] = [new AbortController(), new AbortController()];
  const waitDetached = async (target: number) => {
    for (let i = 0; i < 50 && detached !== target; i++) await Bun.sleep(10);
    expect(detached).toBe(target);
  };
  try {
    const open = async (signal: AbortSignal) =>
      serverCall(callKabiroFunction(server.url.origin, "getAgentActivity", [change], {}, signal));
    const reader = (await open(first.signal)).getReader();
    expect((await reader.read()).value).toMatchObject({
      type: "snapshot",
      view: { messages: [{ activity: { navigation: { path: "private/source.ts" } } }] },
    });
    first.abort();
    await reader.cancel().catch(() => {});
    await waitDetached(1);
    developer = false;
    const reconnected = (await open(second.signal)).getReader();
    expect(JSON.stringify((await reconnected.read()).value)).not.toContain("private/source.ts");
    expect(subscriptions).toBe(2);
    authenticated = false;
    notify();
    await expect(reconnected.read()).rejects.toThrow();
    await waitDetached(2);
    authenticated = true;
    membership = false;
    expect(await callKabiroFunction(server.url.origin, "getAgentActivity", [change])).toMatchObject(
      {
        ok: false,
        status: 404,
      },
    );
    expect(reads).toBe(2);
    expect(commands).toBe(0);
  } finally {
    first.abort();
    second.abort();
    await server.stop(true);
  }
}, 15_000);
