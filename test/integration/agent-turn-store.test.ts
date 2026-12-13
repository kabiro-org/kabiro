import { describe, expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import type { AgentTurnAuthority, AgentTurnCommand } from "#domain/agent-execution";
import { runtimeIdentity } from "#domain/runtime";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/agent/turn-store";
import { appendConversationEntry } from "../../apps/kabiro/src/agents/conversations/store";
import { RuntimeHub, type RuntimeSocketData } from "../../apps/kabiro/src/coding/runtime/hub";
import { buildModelID, fixture as changeFixture } from "../fixtures/change-agent-turns";
import { seedProjectGraph, withOwnedResource } from "../fixtures/integration-helpers";
import { kabiroProcess } from "../fixtures/kabiro-process";
import { recordRuntimeEnvironmentIntent } from "../fixtures/substrate";

type TurnFixture = Awaited<ReturnType<typeof turnFixture>>;
type OwnedChange = Awaited<ReturnType<typeof changeFixture>>;
type EntryTx = Parameters<typeof appendConversationEntry>[0];

async function turnFixture() {
  const processFixture = await kabiroProcess();
  const database = processFixture.connect();
  const sql = database.client;
  const projectID = crypto.randomUUID();
  const suffix = projectID.slice(0, 8);
  const email = `admission-${suffix}@kabiro.local`;
  const conversationID = crypto.randomUUID();
  let userID = "";
  await sql
    .begin(async (tx) => {
      const seeded = await seedProjectGraph(tx, {
        projectId: projectID,
        projectSlug: `admission-${suffix}`,
        projectName: "Owned Admission Regression",
        userName: "Owned Admission Regression",
        email,
        repositoryUrl: "https://example.invalid/admission.git",
        membership: { role: "developer", manageProject: false },
      });
      userID = seeded.userId;
      await tx`INSERT INTO kabiro.ticket_conversation(id, project_id, created_by) VALUES (${conversationID}, ${projectID}, ${userID})`;
    })
    .catch(async (cause) => {
      await sql.end();
      await processFixture.dispose();
      throw cause;
    });
  const command = {
    kind: "project-message",
    commandId: crypto.randomUUID(),
    projectId: projectID,
    createdBy: userID,
    conversationId: conversationID,
    ticketId: null,
    text: "Investigate this owned Project",
  } satisfies AgentTurnCommand;
  const authority = {
    mode: "plan",
    conversationVersion: 1,
    modelId: "owned-admission-model",
    skillRevisionIds: [],
    requiredSkillRevisionIds: [],
  } satisfies AgentTurnAuthority;
  return {
    database,
    sql,
    command,
    authority,
    store: () => createAgentTurnStore(database),
    async admitDispatch() {
      const { turn } = await createAgentTurnStore(database).admit(command, authority);
      const owner = await createAgentTurnStore(database).claimPending(turn.id);
      if (!owner?.ownerToken) throw new Error("Ownership required");
      await createAgentTurnStore(database).beginDispatch(turn.id, owner.ownerToken);
      return { turn, ownerToken: owner.ownerToken };
    },
    expire: (turnID: string, tx: typeof sql | EntryTx = sql) =>
      tx`UPDATE kabiro.agent_turn SET owner_expires_at = clock_timestamp() - interval '1 second' WHERE id = ${turnID}`,
    entries: () =>
      sql`SELECT id FROM kabiro.conversation_entry WHERE conversation_id = ${conversationID}`,
    async dispose() {
      try {
        await sql.begin(async (tx) => {
          await tx`DELETE FROM kabiro.project WHERE id = ${projectID} AND created_by = ${userID}`;
          await tx`DELETE FROM auth."user" WHERE id = ${userID} AND email = ${email}`;
        });
      } finally {
        await sql.end();
        await processFixture.dispose();
      }
    },
  };
}

const runTurn = (name: string, fn: (owned: TurnFixture) => Promise<void>) =>
  test(name, () => withOwnedResource(turnFixture, fn));

const agentMsg = (body: string) => ({
  kind: "agent-message" as const,
  actor: "project-agent" as const,
  mode: "plan" as const,
  body,
  payload: {},
  citations: [],
  inReplyToEntryId: null,
  requirementRevisionId: null,
});

async function withOwnedChange<T>(fn: (owned: OwnedChange) => Promise<T>) {
  return withOwnedResource(changeFixture, async (owned) => {
    const original = owned.hub.request.bind(owned.hub);
    try {
      return await fn(owned);
    } finally {
      owned.hub.request = original;
    }
  });
}

const runRead = (name: string, fn: (owned: OwnedChange) => Promise<void>) =>
  test(name, () => withOwnedChange(fn));

async function admitPrompt(owned: OwnedChange, text: string) {
  const admission = createChangeAdmission(owned.database, buildModelID);
  const { turn } = await admission.admit(owned.changeID, owned.userID, {
    kind: "change-prompt",
    commandId: crypto.randomUUID(),
    text,
  });
  return { turn, intent: await admission.intent(turn.id) };
}

async function claimAndSettle(
  owned: OwnedChange,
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

describe("Agent turn store", () => {
  runTurn("admission and its user input commit together or both roll back", async (owned) => {
    const input = async (tx: EntryTx) => {
      await appendConversationEntry(tx, owned.command.conversationId, {
        kind: "user-message",
        actor: "user",
        mode: "plan",
        body: owned.command.text,
        payload: {},
        citations: [],
        inReplyToEntryId: null,
        requirementRevisionId: null,
        createdBy: owned.command.createdBy,
      });
    };
    await expect(
      owned.store().admit(owned.command, owned.authority, async (tx) => {
        await input(tx);
        throw new Error("Injected admission failure");
      }),
    ).rejects.toThrow("Injected admission failure");
    expect(await owned.store().getByCommand(owned.command.commandId)).toBeNull();
    expect(await owned.entries()).toHaveLength(0);
    await owned.store().admit(owned.command, owned.authority, input);
    await owned.store().admit(owned.command, owned.authority, input);
    expect(await owned.entries()).toHaveLength(1);
  });

  test.each(["settle", "markRunning"] as const)(
    "%s rolls back its product callback when ownership expires during persistence",
    (method) =>
      withOwnedResource(turnFixture, async (owned) => {
        const { turn, ownerToken } = await owned.admitDispatch();
        const callback = async (tx: EntryTx) => {
          await appendConversationEntry(
            tx,
            owned.command.conversationId,
            agentMsg("Must roll back"),
          );
          await owned.expire(turn.id, tx);
        };
        const call =
          method === "settle"
            ? owned.store().settle(turn.id, ownerToken, "completed", "Owned result", callback)
            : owned.store().markRunning(turn.id, ownerToken, callback);
        await expect(call).rejects.toMatchObject({ code: "conflict" });
        expect(await owned.entries()).toHaveLength(0);
        expect(await owned.store().get(turn.id)).toMatchObject({
          state: "dispatching",
          ownerToken,
        });
        if (method === "settle") {
          expect(await owned.store().settle(turn.id, ownerToken, "completed", "Owned result")).toBe(
            true,
          );
          let effects = 0;
          expect(
            await owned
              .store()
              .settle(turn.id, ownerToken, "completed", "Repeated result", async () => {
                effects += 1;
              }),
          ).toBe(false);
          expect(effects).toBe(0);
        } else {
          expect(await owned.store().markRunning(turn.id, ownerToken, async () => {})).toBe(true);
        }
      }),
  );

  runTurn("concurrent duplicate command IDs replay one immutable admission", async (owned) => {
    const admissions = await Promise.all(
      Array.from({ length: 8 }, () => owned.store().admit(owned.command, owned.authority)),
    );
    expect(new Set(admissions.map((r) => r.turn.id)).size).toBe(1);
    expect(admissions.filter((r) => !r.replayed)).toHaveLength(1);
    expect(
      (await owned.store().admit(owned.command, { ...owned.authority, modelId: "changed-default" }))
        .turn.authority,
    ).toEqual(owned.authority);
    await expect(
      owned.store().admit({ ...owned.command, text: "Changed payload" }, owned.authority),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      owned.store().admit({ ...owned.command, projectId: crypto.randomUUID() }, owned.authority),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  runTurn(
    "different commands cannot concurrently own the same execution boundary",
    async (owned) => {
      const admissions = await Promise.allSettled(
        Array.from({ length: 8 }, () =>
          owned
            .store()
            .admit({ ...owned.command, commandId: crypto.randomUUID() }, owned.authority),
        ),
      );
      expect(admissions.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(admissions.filter((r) => r.status === "rejected")).toHaveLength(7);
    },
  );

  runTurn(
    "the database rejects a second active owner even without the admission lock",
    async (owned) => {
      const { turn } = await owned.store().admit(owned.command, owned.authority);
      const otherCommand = { ...owned.command, commandId: crypto.randomUUID() };
      await expect(
        Promise.resolve(owned.sql`
          INSERT INTO kabiro.agent_turn(
            id, command_id, project_id, ticket_id, conversation_id, change_id, created_by, input, authority, meta
          ) SELECT ${crypto.randomUUID()}, ${otherCommand.commandId}, project_id, ticket_id, conversation_id, change_id,
            created_by, ${JSON.stringify(otherCommand)}::jsonb, authority, meta
          FROM kabiro.agent_turn WHERE id = ${turn.id}`),
      ).rejects.toMatchObject({
        code: "23505",
        constraint_name: "agent_turn_active_boundary_uidx",
      });
    },
  );

  test("unrelated personal Project conversations can own work independently", () =>
    withOwnedResource(turnFixture, (first) =>
      withOwnedResource(turnFixture, async (second) => {
        const admissions = await Promise.all([
          first.store().admit(first.command, first.authority),
          second.store().admit(second.command, second.authority),
        ]);
        expect(admissions[0]?.turn.id).not.toBe(admissions[1]?.turn.id);
        expect(admissions.every((a) => !a.replayed)).toBe(true);
      }),
    ));

  runTurn(
    "an expired pre-dispatch owner can be replaced but cannot dispatch or settle",
    async (owned) => {
      const { turn } = await owned.store().admit(owned.command, owned.authority);
      const claims = await Promise.all(
        Array.from({ length: 8 }, () => owned.store().claimPending(turn.id)),
      );
      const owner = claims.find((c) => c !== null);
      expect(claims.filter((c) => c !== null)).toHaveLength(1);
      if (!owner?.ownerToken) throw new Error("Ownership was not recorded");
      await owned.expire(turn.id);
      const recovered = await owned.store().claimPending(turn.id);
      if (!recovered?.ownerToken) throw new Error("Pending intent was not recovered");
      expect(recovered.command).toEqual(owned.command);
      expect(recovered.ownerToken).not.toBe(owner.ownerToken);
      expect(await owned.store().beginDispatch(turn.id, owner.ownerToken)).toBeNull();
      expect(await owned.store().renew(turn.id, owner.ownerToken)).toBe(false);
      expect(await owned.store().beginDispatch(turn.id, recovered.ownerToken)).toMatchObject({
        state: "dispatching",
      });
      expect(
        await owned.store().settle(turn.id, owner.ownerToken, "completed", "Stale result"),
      ).toBe(false);
      expect(
        await owned.store().settle(turn.id, recovered.ownerToken, "completed", "Owned result"),
      ).toBe(true);
      expect(await owned.store().get(turn.id)).toMatchObject({
        state: "completed",
        ownerToken: null,
        outcomeSummary: "Owned result",
      });
      expect(await owned.store().claimPending(turn.id)).toBeNull();
      expect(await owned.store().admit(owned.command, owned.authority)).toMatchObject({
        turn: { id: turn.id, state: "completed" },
      });
    },
  );

  runTurn(
    "dispatching work is not reclassified as undispatched after lease loss",
    async (owned) => {
      const { turn, ownerToken } = await owned.admitDispatch();
      await owned.expire(turn.id);
      expect(await owned.store().claimPending(turn.id)).toBeNull();
      expect(await owned.store().renew(turn.id, ownerToken)).toBe(false);
      expect(await owned.store().settle(turn.id, ownerToken, "completed", "Late result")).toBe(
        false,
      );
      expect(await owned.store().get(turn.id)).toMatchObject({ state: "dispatching" });
    },
  );

  runTurn(
    "a changed Conversation mode fences pending dispatch and admission cannot be rewritten",
    async (owned) => {
      const { turn } = await owned.store().admit(owned.command, owned.authority);
      const owner = await owned.store().claimPending(turn.id);
      if (!owner?.ownerToken) throw new Error("Ownership was not recorded");
      await owned.sql`UPDATE kabiro.ticket_conversation SET version = version + 1 WHERE id = ${owned.command.conversationId}`;
      expect(await owned.store().beginDispatch(turn.id, owner.ownerToken)).toBeNull();
      await owned.sql`UPDATE kabiro.ticket_conversation SET mode = 'build' WHERE id = ${owned.command.conversationId}`;
      expect(await owned.store().beginDispatch(turn.id, owner.ownerToken)).toBeNull();
    },
  );

  runTurn(
    "Drizzle admission retains JSON objects, normalized Unicode input and string lease timestamps",
    async (owned) => {
      const command = { ...owned.command, text: '  Prüfe 界 "quoted" \\ path\n🙂  ' };
      const { turn } = await owned.store().admit(command, {
        mode: "plan",
        conversationVersion: 1,
        modelId: "  owned-model  ",
      });
      const normalized = { ...command, text: command.text.trim() };
      expect(turn.command).toEqual(normalized);
      expect(turn.authority).toEqual({ ...owned.authority, modelId: "owned-model" });
      const [stored] = await owned.sql<
        { input: unknown; authority: unknown; json: string; bytes: number; chars: number }[]
      >`SELECT input,authority,input::text AS json,octet_length(input::text) AS bytes,length(input::text) AS chars
      FROM kabiro.agent_turn WHERE id=${turn.id}`;
      expect(stored?.input).toEqual(normalized);
      expect(stored?.authority).toEqual(turn.authority);
      expect(stored?.bytes).toBe(Buffer.byteLength(stored?.json ?? "", "utf8"));
      expect(stored?.bytes).toBeGreaterThan(stored?.chars ?? 0);
      const owner = await owned.store().claimPending(turn.id);
      if (!owner?.ownerToken || !owner.ownerExpiresAt) throw new Error("Owned lease required");
      expect(typeof owner.ownerExpiresAt).toBe("string");
      expect(new Date(owner.ownerExpiresAt).toISOString()).toBe(owner.ownerExpiresAt);
      expect((await owned.store().get(turn.id))?.ownerExpiresAt).toBe(owner.ownerExpiresAt);
      expect((await owned.store().getByCommand(command.commandId))?.ownerExpiresAt).toBe(
        owner.ownerExpiresAt,
      );
      expect(await owned.store().renew(turn.id, owner.ownerToken, 60_000)).toBe(true);
      expect(await owned.store().beginDispatch(turn.id, owner.ownerToken)).toMatchObject({
        state: "dispatching",
        ownerExpiresAt: expect.any(String),
      });
      const summary = "界".repeat(2_000);
      expect(await owned.store().settle(turn.id, owner.ownerToken, "completed", summary)).toBe(
        true,
      );
      expect(await owned.store().get(turn.id)).toMatchObject({
        outcomeSummary: summary,
        ownerToken: null,
        ownerExpiresAt: null,
      });
    },
  );

  runTurn(
    "the native authority byte limit still rejects a multibyte JSON object accepted by the DTO",
    async (owned) => {
      const revisions = Array.from({ length: 16 }, () => crypto.randomUUID());
      const authority = {
        ...owned.authority,
        modelId: "界".repeat(200),
        modelConnection: { connectionID: crypto.randomUUID(), version: 1 },
        skillRevisionIds: revisions,
        requiredSkillRevisionIds: revisions,
      };
      expect(JSON.stringify(authority).length).toBeLessThan(2_000);
      expect(Buffer.byteLength(JSON.stringify(authority), "utf8")).toBeGreaterThan(2_000);
      await expect(owned.store().admit(owned.command, authority)).rejects.toMatchObject({
        cause: { code: "23514", constraint_name: "agent_turn_authority_check" },
      });
      expect(await owned.store().getByCommand(owned.command.commandId)).toBeNull();
    },
  );

  runTurn(
    "Drizzle admission and reads stay inside the caller's native savepoint",
    async (owned) => {
      await owned.sql.begin(async (tx) => {
        await expect(
          tx.savepoint(async (sp) => {
            const { turn } = await owned.store().admitIn(sp, owned.command, owned.authority);
            expect(await owned.store().getByCommand(owned.command.commandId, sp)).toMatchObject({
              id: turn.id,
            });
            throw new Error("Rollback only the admission savepoint");
          }),
        ).rejects.toThrow("Rollback only the admission savepoint");
        expect(await owned.store().getByCommand(owned.command.commandId, tx)).toBeNull();
        await owned.store().admitIn(tx, owned.command, owned.authority);
      });
      expect(await owned.store().getByCommand(owned.command.commandId)).toMatchObject({
        state: "pending",
      });
    },
  );

  runTurn(
    "expired Project inference stays uncertain and cannot acquire external recovery authority",
    async (owned) => {
      const { turn } = await owned.admitDispatch();
      expect(await owned.store().quarantineExpiredProject(turn.id)).toBe(false);
      await owned.expire(turn.id);
      expect(await owned.store().claimExternalRecovery(turn.id)).toBeNull();
      expect(await owned.store().quarantineExpiredProject(turn.id)).toBe(true);
      expect(await owned.store().quarantineExpiredProject(turn.id)).toBe(false);
      expect(await owned.store().claimPending(turn.id)).toBeNull();
      expect(await owned.store().claimExternalRecovery(turn.id)).toBeNull();
      expect(await owned.store().get(turn.id)).toMatchObject({
        state: "uncertain",
        ownerToken: null,
        ownerExpiresAt: null,
        outcomeSummary: expect.stringContaining("new explicit attempt"),
      });
      expect(await owned.store().admit(owned.command, owned.authority)).toMatchObject({
        replayed: true,
        turn: { id: turn.id, state: "uncertain" },
      });
      expect(
        (
          await owned
            .store()
            .admit({ ...owned.command, commandId: crypto.randomUUID() }, owned.authority)
        ).turn.id,
      ).not.toBe(turn.id);
    },
  );
});

describe("Agent read projections", () => {
  const readCases = (["committed", "stopped"] as const).flatMap((state) =>
    (["before headers", "during body", "not stalled"] as const).map((stall) => ({ state, stall })),
  );

  runRead(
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

  runRead(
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
          await recordRuntimeEnvironmentIntent(tx, replacementID);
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

  runRead(
    "Build history uses immutable human input and hides injected bootstrap instructions",
    async (owned) => {
      const original = owned.hub.request.bind(owned.hub);
      const admission = createChangeAdmission(owned.database, buildModelID);
      const inputs = [
        { kind: "change-start", commandId: crypto.randomUUID() },
        {
          kind: "change-prompt",
          commandId: crypto.randomUUID(),
          text: "Keep the dashboard.\n\nMy own context",
        },
        {
          kind: "change-repair",
          commandId: crypto.randomUUID(),
          text: "Repair the exact failing check.",
        },
      ] as const;
      const messages: Array<{ id: string; type: string; text: string; time: { created: number } }> =
        [];
      for (const input of inputs) {
        const { turn } = await admission.admit(owned.changeID, owned.userID, input);
        const intent = await admission.intent(turn.id);
        expect(intent.text).toContain("Development browser (turn ");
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
      withOwnedChange(async (owned) => {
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
      withOwnedChange(async (owned) => {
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

  runRead(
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
      withOwnedChange(async (owned) => {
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
});
