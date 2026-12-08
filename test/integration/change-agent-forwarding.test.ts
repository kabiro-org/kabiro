import { expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import type { DatabaseTransaction } from "#db/client";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { createChangeAgentTransport } from "../../apps/kabiro/src/agents/agent/change-transport";
import { createChangeAgentStop } from "../../apps/kabiro/src/agents/agent/stop";
import { createStopTransport } from "../../apps/kabiro/src/agents/agent/stop-transport";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/agent/turn-store";
import { RuntimeHub, type RuntimeSocketData } from "../../apps/kabiro/src/coding/runtime/hub";
import { buildModelID, fixture } from "../fixtures/change-agent-turns";

const promptReq = (body: BodyInit = "{}") =>
  new Request("http://opencode.runtime/api/session/owned/prompt", { method: "POST", body });
const interruptReq = () =>
  new Request("http://opencode.runtime/api/session/owned/interrupt", { method: "POST" });

async function forwarding(databaseConnections?: number) {
  const owned = await fixture();
  const database = databaseConnections ? owned.connect(databaseConnections) : owned.database;
  const sql = database.client;
  const { turn } = await createChangeAdmission(database, buildModelID).admit(
    owned.changeID,
    owned.userID,
    { kind: "change-prompt", commandId: crypto.randomUUID(), text: "Owned forwarding proof" },
  );
  const store = createAgentTurnStore(database);
  await owned.writers.prepareAgent(owned.changeID, turn.id);
  const claimed = await store.claimPending(turn.id);
  if (!claimed?.ownerToken) throw new Error("Owned forwarding claim required");
  await store.beginDispatch(turn.id, claimed.ownerToken);
  await sql`UPDATE kabiro.agent_turn SET coding_runtime_attempt_id = ${owned.attemptID} WHERE id = ${turn.id}`;
  await sql`UPDATE kabiro.change SET session_state = 'starting', session_active_turn_id = ${turn.id} WHERE id = ${owned.changeID}`;
  const frames: Array<{ type: string; streamId: string; method: string }> = [];
  const hub = new RuntimeHub(async () => {});
  const send204 = (streamId: string) => {
    hub.message(child, JSON.stringify({ type: "http-response", streamId, status: 204 }));
    hub.message(child, JSON.stringify({ type: "stream-end", streamId }));
  };
  const child = {
    data: { kind: "connector", role: "child", attemptID: owned.attemptID, generation: 1 },
    close() {},
    send(raw: string) {
      const frame = JSON.parse(raw) as (typeof frames)[number];
      frames.push(frame);
      if (databaseConnections !== 1 && frame.type === "http-request")
        queueMicrotask(() => send204(frame.streamId));
      return 1;
    },
  } as unknown as ServerWebSocket<RuntimeSocketData>;
  hub.open(child);
  return {
    owned,
    database,
    sql,
    turn,
    ownerToken: claimed.ownerToken,
    hub,
    frames,
    transport: createChangeAgentTransport(
      database,
      hub,
      owned.attemptID,
      turn.id,
      claimed.ownerToken,
    ),
    respond() {
      const frame = frames.find((f) => f.type === "http-request");
      if (!frame) throw new Error("Owned HTTP frame required");
      send204(frame.streamId);
    },
    async waitFrame() {
      for (let i = 0; !frames.length && i < 50; i++) await Bun.sleep(10);
      expect(frames[0]?.type).toBe("http-request");
    },
    async dispose() {
      hub.revoke(owned.attemptID);
      if (database !== owned.database) await database.client.end();
      await owned.dispose();
    },
  };
}

async function stopTransport(scope: Awaited<ReturnType<typeof forwarding>>) {
  await createChangeAgentStop(scope.database, scope.owned.hub).persist(scope.owned.changeID);
  const [current] = await scope.sql<Array<{ stopID: string }>>`
    UPDATE kabiro.change SET meta = meta || jsonb_build_object('sessionStopDispatched', true)
    WHERE id = ${scope.owned.changeID} RETURNING meta->>'sessionStopId' AS "stopID"`;
  if (!current) throw new Error("Owned dispatched Stop required");
  return createStopTransport(scope.database, scope.hub, {
    changeID: scope.owned.changeID,
    stopID: current.stopID,
    attemptID: scope.owned.attemptID,
    sessionID: scope.owned.sessionID,
  });
}

test("Stop rejects a prompt whose body finishes buffering after revocation", async () => {
  const scope = await forwarding();
  const body = Promise.withResolvers<void>();
  const request = promptReq(
    new ReadableStream({
      async start(controller) {
        await body.promise;
        controller.enqueue(new TextEncoder().encode("{}"));
        controller.close();
      },
    }),
  );
  const result = scope.transport(request, "/api/session/owned/prompt").then(
    () => "sent",
    () => "rejected",
  );
  try {
    await createChangeAgentStop(scope.database, scope.owned.hub).persist(scope.owned.changeID);
    body.resolve();
    expect(await result).toBe("rejected");
    expect(scope.frames.some((f) => f.type === "http-request")).toBe(false);
    expect((await scope.owned.turn(scope.turn.commandId))?.state).toBe("stopped");
  } finally {
    body.resolve();
    await result;
    await scope.dispose();
  }
});

test("a forwarded prompt releases the only SQL connection before upstream admission responds", async () => {
  const scope = await forwarding(1);
  const response = scope.transport(promptReq(), "/api/session/owned/prompt");
  try {
    await scope.waitFrame();
    const stopping = createChangeAgentStop(scope.database, scope.owned.hub).persist(
      scope.owned.changeID,
    );
    expect(
      await Promise.race([stopping.then(() => "persisted"), Bun.sleep(500).then(() => "hung")]),
    ).toBe("persisted");
    scope.respond();
    expect((await response).status).toBe(204);
    await stopping;
  } finally {
    scope.respond();
    await response.catch(() => undefined);
    await scope.dispose();
  }
});

test("a forwarded Stop releases the only SQL connection before its response", async () => {
  const scope = await forwarding(1);
  let response: Promise<Response> | undefined;
  try {
    const transport = await stopTransport(scope);
    response = transport(interruptReq(), "/api/session/owned/interrupt");
    await scope.waitFrame();
    expect(
      await Promise.race([
        scope.sql`SELECT 1`.then(() => "released"),
        Bun.sleep(500).then(() => "hung"),
      ]),
    ).toBe("released");
    scope.respond();
    expect((await response).status).toBe(204);
  } finally {
    if (scope.frames.length) scope.respond();
    await response?.catch(() => undefined);
    await scope.dispose();
  }
});

test.each([
  "Stop identity",
  "confirmation",
  "Session",
  "current runtime",
  "runtime state",
] as const)("Stop frame dispatch rejects changed %s", async (boundary) => {
  const scope = await forwarding();
  try {
    const transport = await stopTransport(scope);
    const { sql, owned } = scope;
    if (boundary === "Stop identity")
      await sql`UPDATE kabiro.change SET meta = meta || jsonb_build_object('sessionStopId', ${crypto.randomUUID()}::text) WHERE id = ${owned.changeID}`;
    if (boundary === "confirmation")
      await sql`UPDATE kabiro.change SET session_stop_pending = false, meta = meta || jsonb_build_object('sessionStopDispatched', false) WHERE id = ${owned.changeID}`;
    if (boundary === "Session")
      await sql`UPDATE kabiro.change SET opencode_session_id = 'ses_other' WHERE id = ${owned.changeID}`;
    if (boundary === "current runtime")
      await sql`UPDATE kabiro.change SET runtime_attempt_id = NULL WHERE id = ${owned.changeID}`;
    if (boundary === "runtime state")
      await sql`UPDATE kabiro.runtime_attempt SET state = 'starting' WHERE id = ${owned.attemptID}`;
    await expect(transport(interruptReq(), "/api/session/owned/interrupt")).rejects.toThrow(
      "Stop authority changed before dispatch",
    );
    expect(scope.frames.some((f) => f.type === "http-request")).toBe(false);
  } finally {
    await scope.dispose();
  }
});

test.each(["before", "after"] as const)(
  "a lease expiring %s the final runtime query cannot forward a frame",
  async (phase) => {
    const scope = await forwarding();
    const [entered, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const database = {
      ...scope.database,
      client: new Proxy(scope.sql, {
        get(target, property, receiver) {
          if (property !== "begin") return Reflect.get(target, property, receiver);
          return (callback: (sql: DatabaseTransaction) => Promise<unknown>) =>
            target.begin((tx) =>
              callback(
                new Proxy(tx, {
                  apply(fn, self, args) {
                    const parts = args[0] as TemplateStringsArray;
                    if (!parts.join("").includes("SELECT turn.id AS id"))
                      return Reflect.apply(fn, self, args);
                    return (async () => {
                      const res =
                        phase === "after" ? await Reflect.apply(fn, self, args) : undefined;
                      entered.resolve();
                      await release.promise;
                      return phase === "after" ? res : Reflect.apply(fn, self, args);
                    })();
                  },
                }),
              ),
            );
        },
      }),
    };
    let result: Promise<string> | undefined;
    try {
      await scope.sql`UPDATE kabiro.agent_turn SET owner_expires_at = clock_timestamp() + interval '500 milliseconds' WHERE id = ${scope.turn.id}`;
      result = createChangeAgentTransport(
        database,
        scope.hub,
        scope.owned.attemptID,
        scope.turn.id,
        scope.ownerToken,
      )(promptReq(), "/api/session/owned/prompt").then(
        () => "sent",
        () => "rejected",
      );
      await entered.promise;
      for (;;) {
        const [row] = await scope.sql<Array<{ expired: boolean }>>`
          SELECT owner_expires_at <= clock_timestamp() AS expired FROM kabiro.agent_turn WHERE id = ${scope.turn.id}`;
        if (row?.expired) break;
        await Bun.sleep(10);
      }
      release.resolve();
      expect(await result).toBe("rejected");
      expect(scope.frames.some((f) => f.type === "http-request")).toBe(false);
    } finally {
      release.resolve();
      await result;
      await scope.dispose();
    }
  },
);

test.each(["lease", "runtime", "turn"] as const)(
  "rejects stale %s at the frame-send boundary",
  async (boundary) => {
    const scope = await forwarding();
    try {
      const { sql, owned, turn } = scope;
      if (boundary === "lease")
        await sql`UPDATE kabiro.agent_turn SET owner_expires_at = clock_timestamp() - interval '1 second' WHERE id = ${turn.id}`;
      if (boundary === "runtime")
        await sql`UPDATE kabiro.change SET runtime_attempt_id = NULL WHERE id = ${owned.changeID}`;
      if (boundary === "turn")
        await sql`UPDATE kabiro.change SET session_active_turn_id = NULL WHERE id = ${owned.changeID}`;
      await expect(scope.transport(promptReq(), "/api/session/owned/prompt")).rejects.toThrow(
        "authority changed",
      );
      expect(scope.frames.some((f) => f.type === "http-request")).toBe(false);
    } finally {
      await scope.dispose();
    }
  },
);
