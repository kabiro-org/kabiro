import { describe, expect, test } from "bun:test";
import type { AgentTurnAuthority, AgentTurnCommand } from "#domain/agent-execution";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { appendConversationEntry } from "../../apps/kabiro/src/agents/conversations/store";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/turn-authority/api";
import { buildModelID, fixture as changeFixture } from "../fixtures/change-agent-turns";
import { seedProjectGraph, withOwnedResource } from "../fixtures/integration-helpers";
import { kabiroProcess } from "../fixtures/kabiro-process";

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
      const store = createAgentTurnStore(database);
      const { turn } = await store.admit(command, authority);
      const owner = await store.claimPending(turn.id);
      if (!owner?.ownerToken) throw new Error("Ownership required");
      await store.beginDispatch(turn.id, owner.ownerToken);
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

const runRead = (name: string, fn: (owned: OwnedChange) => Promise<void>) =>
  test(name, () =>
    withOwnedResource(changeFixture, async (owned) => {
      const original = owned.hub.request.bind(owned.hub);
      try {
        await fn(owned);
      } finally {
        owned.hub.request = original;
      }
    }),
  );

describe("Agent turn store", () => {
  runTurn(
    "admission commits atomically with user input and replays idempotently by commandId",
    async (owned) => {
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
          throw new Error("Injected failure");
        }),
      ).rejects.toThrow("Injected failure");
      expect(await owned.store().getByCommand(owned.command.commandId)).toBeNull();
      expect(await owned.entries()).toHaveLength(0);

      const admissions = await Promise.all(
        Array.from({ length: 6 }, () => owned.store().admit(owned.command, owned.authority, input)),
      );
      expect(new Set(admissions.map((r) => r.turn.id)).size).toBe(1);
      expect(admissions.filter((r) => !r.replayed)).toHaveLength(1);
      expect(await owned.entries()).toHaveLength(1);
    },
  );

  runTurn("enforces single active owner per conversation boundary", async (owned) => {
    const admissions = await Promise.allSettled(
      Array.from({ length: 6 }, () =>
        owned.store().admit({ ...owned.command, commandId: crypto.randomUUID() }, owned.authority),
      ),
    );
    expect(admissions.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(admissions.filter((r) => r.status === "rejected")).toHaveLength(5);
  });

  runTurn(
    "transitions pending -> dispatching -> running -> completed and rejects stale owners",
    async (owned) => {
      const store = owned.store();
      const { turn } = await store.admit(owned.command, owned.authority);
      const claims = await Promise.all(
        Array.from({ length: 4 }, () => store.claimPending(turn.id)),
      );
      const first = claims.find((c) => c !== null);
      expect(claims.filter((c) => c !== null)).toHaveLength(1);
      if (!first?.ownerToken) throw new Error("Missing owner");

      await owned.expire(turn.id);
      const recovered = await store.claimPending(turn.id);
      if (!recovered?.ownerToken) throw new Error("Missing recovered owner");
      expect(recovered.ownerToken).not.toBe(first.ownerToken);

      expect(await store.beginDispatch(turn.id, first.ownerToken)).toBeNull();
      expect(await store.beginDispatch(turn.id, recovered.ownerToken)).toMatchObject({
        state: "dispatching",
      });
      expect(await store.markRunning(turn.id, recovered.ownerToken, async () => {})).toBe(true);
      expect(await store.settle(turn.id, first.ownerToken, "completed", "Stale")).toBe(false);
      expect(await store.settle(turn.id, recovered.ownerToken, "completed", "Owned result")).toBe(
        true,
      );
      expect(await store.settle(turn.id, recovered.ownerToken, "completed", "Repeat")).toBe(false);
      expect(await store.get(turn.id)).toMatchObject({
        state: "completed",
        ownerToken: null,
        outcomeSummary: "Owned result",
      });
    },
  );

  runTurn(
    "quarantines expired Project turns and allows explicit follow-up admission",
    async (owned) => {
      const store = owned.store();
      const { turn } = await owned.admitDispatch();
      expect(await store.quarantineExpiredProject(turn.id)).toBe(false);
      await owned.expire(turn.id);
      expect(await store.claimExternalRecovery(turn.id)).toBeNull();
      expect(await store.quarantineExpiredProject(turn.id)).toBe(true);
      expect(await store.get(turn.id)).toMatchObject({ state: "failed", ownerToken: null });
      const next = await store.admit(
        { ...owned.command, commandId: crypto.randomUUID() },
        owned.authority,
      );
      expect(next.turn.id).not.toBe(turn.id);
    },
  );
});

describe("Agent read projections", () => {
  runRead(
    "keeps admitted human inputs readable when runtime history is unavailable and hides bootstrap prompts",
    async (owned) => {
      const original = owned.hub.request.bind(owned.hub);
      const admission = createChangeAdmission(owned.database, buildModelID);
      const { turn: startTurn } = await admission.admit(owned.changeID, owned.userID, {
        kind: "change-start",
        commandId: crypto.randomUUID(),
      });
      const startIntent = await admission.intent(startTurn.id);
      const store = createAgentTurnStore(owned.database);
      const startOwner = await store.claimPending(startTurn.id);
      if (!startOwner?.ownerToken) throw new Error("Missing claim");
      await store.beginDispatch(startTurn.id, startOwner.ownerToken);
      await store.settle(startTurn.id, startOwner.ownerToken, "completed", "Done");

      const { turn: promptTurn } = await admission.admit(owned.changeID, owned.userID, {
        kind: "change-prompt",
        commandId: crypto.randomUUID(),
        text: "Prüfe 界 exact human input",
      });
      const promptIntent = await admission.intent(promptTurn.id);

      owned.hub.request = async (attempt, channel, input, path) =>
        new URL(input.url).pathname.endsWith("/message")
          ? Response.json({ error: "Unavailable" }, { status: 503 })
          : original(attempt, channel, input, path);
      expect(await owned.controller().get(owned.changeID)).toMatchObject({
        messagesAvailable: false,
        admittedMessages: [
          { id: promptIntent.promptID, role: "user", text: "Prüfe 界 exact human input" },
        ],
      });

      owned.hub.request = async (attempt, channel, input, path) =>
        new URL(input.url).pathname.endsWith("/message")
          ? Response.json({
              data: [
                {
                  id: promptIntent.promptID,
                  type: "user",
                  text: promptIntent.text,
                  time: { created: 2 },
                },
                {
                  id: startIntent.promptID,
                  type: "user",
                  text: startIntent.text,
                  time: { created: 1 },
                },
              ],
            })
          : original(attempt, channel, input, path);
      const live = await owned.controller().get(owned.changeID);
      expect(live.messagesAvailable).toBe(true);
      expect(live.messages.map((m) => m.text)).toEqual(["Prüfe 界 exact human input"]);
    },
  );

  runRead(
    "terminal failed/stopped turns never appear working while session state lags",
    async (owned) => {
      const admission = createChangeAdmission(owned.database, buildModelID);
      const { turn } = await admission.admit(owned.changeID, owned.userID, {
        kind: "change-prompt",
        commandId: crypto.randomUUID(),
        text: "Terminal check",
      });
      const store = createAgentTurnStore(owned.database);
      const claimed = await store.claimPending(turn.id);
      if (!claimed?.ownerToken) throw new Error("Missing claim");
      await store.beginDispatch(turn.id, claimed.ownerToken);
      await owned.database
        .client`UPDATE kabiro.change SET session_state = 'working', session_active_turn_id = ${turn.id} WHERE id = ${owned.changeID}`;
      expect(await store.settle(turn.id, claimed.ownerToken, "failed", "Owned failure")).toBe(true);
      expect(await owned.controller().get(owned.changeID)).toMatchObject({
        state: "failed",
        lastError: expect.stringContaining("Owned failure"),
        turn: { id: turn.id, state: "failed" },
      });
    },
  );
});
