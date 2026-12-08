import { expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import { runtimeIdentity } from "#domain/runtime/identity";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/agent/turn-store";
import { freezeRuntimeEnvironment } from "../../apps/kabiro/src/coding/environments/runtime";
import { RuntimeHub, type RuntimeSocketData } from "../../apps/kabiro/src/coding/runtime/hub";
import { buildModelID, fixture } from "../fixtures/change-agent-turns";

type Owned = Awaited<ReturnType<typeof fixture>>;

const uid = () => crypto.randomUUID();
const readCases = (["committed", "stopped"] as const).flatMap((state) =>
  (["before headers", "during body", "not stalled"] as const).map((stall) => ({ state, stall })),
);

async function withOwned<T>(fn: (owned: Owned) => Promise<T>) {
  const owned = await fixture();
  const original = owned.hub.request.bind(owned.hub);
  try {
    return await fn(owned);
  } finally {
    owned.hub.request = original;
    await owned.dispose();
  }
}

const run = (name: string, fn: (owned: Owned) => Promise<void>) => test(name, () => withOwned(fn));

async function admitPrompt(owned: Owned, text: string) {
  const admission = createChangeAdmission(owned.database, buildModelID);
  const { turn } = await admission.admit(owned.changeID, owned.userID, {
    kind: "change-prompt",
    commandId: uid(),
    text,
  });
  return { turn, intent: await admission.intent(turn.id) };
}

async function claimAndSettle(
  owned: Owned,
  turnID: string,
  state: "completed" | "failed" | "uncertain",
  summary: string,
  beforeSettle?: () => Promise<void>,
) {
  const store = createAgentTurnStore(owned.database);
  const claimed = await store.claimPending(turnID);
  if (!claimed?.ownerToken) throw new Error("Owned claim required");
  await store.beginDispatch(turnID, claimed.ownerToken);
  await beforeSettle?.();
  expect(await store.settle(turnID, claimed.ownerToken, state, summary)).toBe(true);
  return store;
}

run(
  "admitted human instructions remain readable when native history is unavailable before dispatch",
  async (owned) => {
    const original = owned.hub.request.bind(owned.hub);
    const { intent } = await admitPrompt(
      owned,
      "Keep this exact correction even if source preparation fails.",
    );
    owned.hub.request = async (attempt, channel, input, path) =>
      new URL(input.url).pathname.endsWith("/message")
        ? Response.json({ error: "Source Pod is unavailable" }, { status: 503 })
        : original(attempt, channel, input, path);
    const controller = owned.controller();
    expect(await controller.get(owned.changeID)).toMatchObject({
      messagesAvailable: false,
      messages: [],
      admittedMessages: [
        {
          id: intent.promptID,
          role: "user",
          text: "Keep this exact correction even if source preparation fails.",
          at: expect.any(Number),
        },
      ],
    });
    expect(await controller.get(owned.changeID, undefined, false)).not.toHaveProperty(
      "admittedMessages",
    );
    expect(owned.requests()).toBe(0);
  },
);

run(
  "completed history can be read from the same retained Workspace without rebinding execution",
  async (owned) => {
    const sql = owned.database.client;
    const replacementID = runtimeIdentity(owned.workspaceID, 2).attemptID;
    const original = owned.hub.request.bind(owned.hub);
    let historyReads = 0;
    try {
      await sql`UPDATE kabiro.runtime_attempt SET state = 'failed' WHERE id = ${owned.attemptID}`;
      await sql.begin(async (tx) => {
        await tx`INSERT INTO kabiro.runtime_attempt(id, project_id, change_id, workspace_id, generation, revision, state, created_by, atespace, meta)
        SELECT ${replacementID}, project_id, change_id, workspace_id, generation + 1, revision, 'create-intended', created_by,
          ${`fa-${replacementID.replaceAll("-", "")}`},
          jsonb_build_object(
            'parentConnectorTokenHash', meta->>'parentConnectorTokenHash',
            'createIntendedAt', now()::text,
            'actorName', ${`runtime-${replacementID.replaceAll("-", "")}`}::text,
            'bindingIntent', meta->'bindingIntent'
          )
        FROM kabiro.runtime_attempt WHERE id = ${owned.attemptID}`;
        await freezeRuntimeEnvironment(tx, replacementID);
        await tx`UPDATE kabiro.runtime_attempt SET state='ready' WHERE id=${replacementID}`;
        await tx`UPDATE kabiro.change SET runtime_attempt_id=${replacementID} WHERE id=${owned.changeID}`;
      });
      owned.hub.request = async (attemptID, channel, req, path) => {
        if (new URL(req.url).pathname.endsWith("/message")) {
          historyReads++;
          expect(attemptID).toBe(replacementID);
          return Response.json({
            data: [
              {
                id: "retained-output",
                type: "assistant",
                content: [{ type: "text", text: "Retained exact answer" }],
                time: { created: 1 },
              },
            ],
          });
        }
        return original(attemptID, channel, req, path);
      };
      expect(await owned.controller().get(owned.changeID, undefined, false)).toMatchObject({
        state: "committed",
        messagesAvailable: false,
        messages: [],
        runtimeConnected: true,
        sessionAvailable: true,
        stopPending: false,
      });
      expect(historyReads).toBe(0);
      expect(await owned.controller().get(owned.changeID)).toMatchObject({
        messagesAvailable: true,
        runtimeConnected: true,
        messages: [expect.objectContaining({ text: "Retained exact answer" })],
      });
      expect(historyReads).toBe(1);
      expect(
        (
          await sql<
            Array<{ attemptID: string }>
          >`SELECT session_runtime_attempt_id AS "attemptID" FROM kabiro.change WHERE id = ${owned.changeID}`
        )[0]?.attemptID,
      ).toBe(owned.attemptID);
      expect(owned.requests()).toBe(0);
      expect(owned.commitCalls).toEqual([]);
    } finally {
      await sql`UPDATE kabiro.change SET runtime_attempt_id = ${owned.attemptID} WHERE id = ${owned.changeID}`;
    }
  },
);

run(
  "Build history uses immutable human input and hides injected bootstrap instructions",
  async (owned) => {
    const original = owned.hub.request.bind(owned.hub);
    const admission = createChangeAdmission(owned.database, buildModelID);
    const inputs = [
      { kind: "change-start", commandId: uid() },
      { kind: "change-prompt", commandId: uid(), text: "Keep the dashboard.\n\nMy own context" },
      { kind: "change-repair", commandId: uid(), text: "Repair the exact failing check." },
    ] as const;
    const messages: Array<{ id: string; type: string; text: string; time: { created: number } }> =
      [];
    for (const input of inputs) {
      const { turn } = await admission.admit(owned.changeID, owned.userID, input);
      const intent = await admission.intent(turn.id);
      expect(intent.text).toContain("Kabiro development browser:");
      messages.unshift({
        id: intent.promptID,
        type: "user",
        text: intent.text,
        time: { created: messages.length + 1 },
      });
      await claimAndSettle(owned, turn.id, "completed", "Owned history fixture");
    }
    owned.hub.request = async (attemptID, channel, req, path) =>
      new URL(req.url).pathname.endsWith("/message")
        ? Response.json({ data: messages })
        : original(attemptID, channel, req, path);
    const result = await owned.controller().get(owned.changeID);
    expect(result.messagesAvailable).toBe(true);
    expect(result.messages.map((m) => m.text)).toEqual([inputs[1].text, inputs[2].text]);
    expect(owned.requests()).toBe(0);
    expect(owned.commitCalls).toEqual([]);
  },
);

test.each(["uncertain", "failed"] as const)(
  "a saved $state Turn cannot appear working while Session projection lags",
  (state) =>
    withOwned(async (owned) => {
      const { turn } = await admitPrompt(owned, "Owned terminal projection");
      await claimAndSettle(owned, turn.id, state, "Owned lost outcome", async () => {
        await owned.database
          .client`UPDATE kabiro.change SET session_state = 'working', session_active_turn_id = ${turn.id} WHERE id = ${owned.changeID}`;
      });
      expect(await owned.controller().get(owned.changeID)).toMatchObject({
        state: "failed",
        lastError: expect.stringContaining("Owned lost outcome"),
        turn: { id: turn.id, state },
      });
      await owned.database
        .client`UPDATE kabiro.change SET session_state = 'stopped' WHERE id = ${owned.changeID}`;
      expect((await owned.controller().get(owned.changeID)).state).toBe("stopped");
    }),
);

test.each(readCases)(
  "persisted $state remains readable when OpenCode history is $stall",
  ({ state, stall }) =>
    withOwned(async (owned) => {
      const entered = Promise.withResolvers<void>();
      const transport = new RuntimeHub(async () => {});
      const sent: Array<{ type: string; streamId: string; path?: string; method?: string }> = [];
      const child = {
        data: { kind: "connector", role: "child", attemptID: owned.attemptID, generation: 1 },
        close() {},
        send(raw: string) {
          const msg = JSON.parse(raw) as (typeof sent)[number];
          sent.push(msg);
          if (msg.type === "http-request") {
            entered.resolve();
            if (stall !== "before headers") {
              transport.message(
                child,
                JSON.stringify({
                  type: "http-response",
                  streamId: msg.streamId,
                  status: 200,
                  headers: { "content-type": "application/json" },
                }),
              );
              if (stall === "not stalled") {
                const payload =
                  msg.path === "/api/location"
                    ? {
                        directory: "/workspace/project",
                        project: {
                          id: "owned-controlled-project",
                          directory: "/workspace/project",
                          canonical: "/workspace/project",
                        },
                      }
                    : {
                        data: [
                          {
                            id: "owned-output",
                            type: "assistant",
                            content: [{ type: "text", text: "Useful Build output" }],
                            time: { created: 1, completed: 2 },
                            finish: "stop",
                          },
                        ],
                      };
                transport.message(
                  child,
                  JSON.stringify({
                    type: "stream-data",
                    streamId: msg.streamId,
                    data: Buffer.from(JSON.stringify(payload)).toString("base64"),
                  }),
                );
                transport.message(
                  child,
                  JSON.stringify({ type: "stream-end", streamId: msg.streamId }),
                );
              }
            }
          }
          return 1;
        },
      } as unknown as ServerWebSocket<RuntimeSocketData>;
      transport.open(child);
      owned.hub.request = transport.request.bind(transport);
      let read: ReturnType<ReturnType<typeof owned.controller>["get"]> | undefined;
      try {
        const { turn } = await admitPrompt(owned, "Owned completed read");
        if (state === "stopped") {
          await owned.database
            .client`UPDATE kabiro.agent_turn SET state = 'stopped' WHERE id = ${turn.id}`;
          await owned.database
            .client`UPDATE kabiro.change SET session_state = 'stopped' WHERE id = ${owned.changeID}`;
        } else {
          await claimAndSettle(owned, turn.id, "completed", "Owned read fixture");
        }
        read = owned.controller().get(owned.changeID);
        await entered.promise;
        const result = await Promise.race([
          read,
          Bun.sleep(3_000).then(() => "History blocked persisted state" as const),
        ]);
        expect(result).toMatchObject({
          state,
          messagesAvailable: stall === "not stalled",
          messages:
            stall === "not stalled"
              ? [expect.objectContaining({ role: "assistant", text: "Useful Build output" })]
              : [],
          turn: { id: turn.id, state: state === "stopped" ? "stopped" : "completed" },
        });
        expect(sent.some((m) => m.type === "stream-close")).toBe(stall !== "not stalled");
        expect(
          sent
            .filter((m) => m.type === "http-request")
            .map((m) => ({
              method: m.method,
              path: new URL(m.path ?? "", "http://runtime.invalid").pathname,
            })),
        ).toEqual([
          { method: "GET", path: `/api/session/${owned.sessionID}/message` },
          ...(stall === "not stalled" ? [{ method: "GET", path: "/api/location" }] : []),
        ]);
        expect(owned.requests()).toBe(0);
        expect(owned.commitCalls).toEqual([]);
      } finally {
        transport.revoke(owned.attemptID);
        await read?.catch(() => {});
      }
    }),
);

run(
  "Drizzle history keeps native epoch milliseconds and exact Unicode human input",
  async (owned) => {
    const text = 'Prüfe 界 "quoted" \\ path\n🙂';
    const { turn, intent } = await admitPrompt(owned, text);
    const [stored] = await owned.database.client<{ at: number; text: string }[]>`
    SELECT EXTRACT(EPOCH FROM created_at)::float8*1000 AS at,input->>'text' AS text
    FROM kabiro.agent_turn WHERE id=${turn.id}`;
    if (!stored) throw new Error("Owned history row required");
    const result = await owned.controller().get(owned.changeID);
    expect(result.admittedMessages).toEqual([
      { id: intent.promptID, commandId: turn.commandId, role: "user", text, at: stored.at },
    ]);
    expect(typeof result.admittedMessages?.[0]?.at).toBe("number");
    expect(stored.text).toBe(text);
    expect(owned.requests()).toBe(0);
    expect(owned.commitCalls).toEqual([]);
  },
);

test.each([true, false])(
  "failed projection recovery requires the exact retained prompt, match=%s",
  (matches) =>
    withOwned(async (owned) => {
      const { turn, intent } = await admitPrompt(owned, "Retain this exact failure");
      const store = await claimAndSettle(owned, turn.id, "failed", "Prüfe 界 retained failure");
      await owned.database
        .client`UPDATE kabiro.agent_turn SET coding_runtime_attempt_id=${owned.attemptID} WHERE id=${turn.id}`;
      await owned.database.client`UPDATE kabiro.change SET session_state='working',
        session_active_turn_id=${turn.id},opencode_session_id=${intent.sessionID},
        meta=meta || jsonb_build_object('sessionActiveInboxId', ${matches ? intent.promptID : "msg_other"}::text, 'sessionLastError', NULL::text)
        WHERE id=${owned.changeID}`;
      await owned.controller().recover();
      const [session] = await owned.database.client<{ state: string; error: string | null }[]>`
        SELECT session_state AS state,meta->>'sessionLastError' AS error FROM kabiro.change WHERE id=${owned.changeID}`;
      expect(session).toEqual({
        state: matches ? "failed" : "working",
        error: matches ? "Prüfe 界 retained failure" : null,
      });
      expect(await store.get(turn.id)).toMatchObject({
        state: "failed",
        outcomeSummary: "Prüfe 界 retained failure",
      });
      expect(owned.requests()).toBe(0);
      expect(owned.commitCalls).toEqual([]);
    }),
);
