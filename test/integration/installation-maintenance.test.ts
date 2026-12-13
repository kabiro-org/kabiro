import { expect, test } from "bun:test";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { unknownCounters } from "#domain/usage";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/agent/turn-store";
import {
  assertInstallationAdmittingIn,
  assertUntrashedTicketIn,
  beginInstallationMaintenance,
  finishInstallationMaintenance,
  installationInMaintenance,
} from "../../apps/kabiro/src/platform/installation/maintenance";
import { createUsageJournal } from "../../apps/kabiro/src/platform/usage/journal";
import {
  type SqlExecutor,
  seedProjectGraph,
  withOwnedResource,
} from "../fixtures/integration-helpers";
import { eventually, kabiroProcess } from "../fixtures/kabiro-process";

type Db = ReturnType<typeof createDatabase>;

async function withDb<T>(run: (database: Db) => Promise<T>): Promise<T> {
  return withOwnedResource(kabiroProcess, async (host) => {
    const database = host.connect();
    try {
      return await run(database);
    } finally {
      await database.client.end();
    }
  });
}

function setKnowledgeGeneration(
  sql: SqlExecutor,
  projectId: string,
  userId: string,
  id: string,
  state: "pending" | "failed",
) {
  const now = new Date().toISOString();
  const payload = JSON.stringify({
    id,
    projectId,
    state,
    sourceCommitSha: "a".repeat(40),
    pageCount: null,
    conflictCount: null,
    failure: null,
    createdBy: userId,
    modelId: null,
    attemptId: null,
    modelConnectionId: null,
    modelConnectionVersion: null,
    progress: null,
    createdAt: now,
    updatedAt: now,
    completedAt: state === "failed" ? now : null,
  });
  return sql`UPDATE kabiro.project SET knowledge_state = jsonb_build_object('generations', jsonb_build_array(${payload}::jsonb)) WHERE id = ${projectId}`;
}

test(
  "upgrade admission serializes against real inference intent and never discards pending work",
  () =>
    withDb(async (database) => {
      const { userId: userID, projectId: projectID } = await seedProjectGraph(database.client, {
        userName: "Owned maintenance fixture",
        projectName: "Owned maintenance fixture",
        membership: false,
      });
      const generationID = crypto.randomUUID();
      const [entered, release] = [Promise.withResolvers<number>(), Promise.withResolvers<void>()];
      let writing: Promise<unknown> | undefined;
      try {
        writing = database.client.begin(async (sql) => {
          await assertInstallationAdmittingIn(drizzleTransaction(sql));
          await setKnowledgeGeneration(sql, projectID, userID, generationID, "pending");
          const [owner] = await sql<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
          if (!owner) throw new Error("Owned inference transaction is missing");
          entered.resolve(owner.pid);
          await release.promise;
        });
        const writerPID = await entered.promise;
        const maintenance = beginInstallationMaintenance(database).then(
          () => ({ allowed: true, message: "" }),
          (cause: Error) => ({ allowed: false, message: cause.message }),
        );
        await eventually(
          async () =>
            (
              await database.client<{ waiting: boolean }[]>`
              SELECT EXISTS(SELECT 1 FROM pg_stat_activity
                WHERE datname=current_database() AND wait_event_type='Lock'
                  AND ${writerPID}=ANY(pg_blocking_pids(pid))) AS waiting`
            )[0]?.waiting,
          Boolean,
          "Maintenance did not wait for the actual concurrent admission transaction",
        );
        release.resolve();
        await writing;
        const result = await maintenance;
        expect(result.allowed).toBe(false);
        expect(result.message).toContain("Finish or explicitly stop");
        expect(await installationInMaintenance(database)).toBe(false);
        const [retained] = await database.client<{ state: string }[]>`
        SELECT gen->>'state' AS state
        FROM kabiro.project p, jsonb_array_elements(COALESCE(p.knowledge_state->'generations', '[]'::jsonb)) AS gen
        WHERE p.id = ${projectID} AND gen->>'id' = ${generationID}`;
        expect(retained?.state).toBe("pending");

        await setKnowledgeGeneration(database.client, projectID, userID, generationID, "failed");
        await beginInstallationMaintenance(database);
        expect(await installationInMaintenance(database)).toBe(true);
        await expect(
          database.client.begin(async (sql) => {
            await assertInstallationAdmittingIn(drizzleTransaction(sql));
            await setKnowledgeGeneration(sql, projectID, userID, crypto.randomUUID(), "pending");
          }),
        ).rejects.toThrow("maintenance");
        await finishInstallationMaintenance(database);
        expect(await installationInMaintenance(database)).toBe(false);
        await database.client.begin(async (sql) => {
          await assertInstallationAdmittingIn(drizzleTransaction(sql));
          await setKnowledgeGeneration(sql, projectID, userID, crypto.randomUUID(), "pending");
        });

        const trashedTicketID = crypto.randomUUID();
        await database.client`INSERT INTO kabiro.ticket(id,project_id,title,created_by,trashed_at)
        VALUES(${trashedTicketID},${projectID},'Trashed maintenance fixture',${userID},now())`;
        await expect(
          database.client.begin((sql) =>
            assertUntrashedTicketIn(drizzleTransaction(sql), trashedTicketID),
          ),
        ).rejects.toThrow("Restore the Ticket before starting work");
      } finally {
        release.resolve();
        await writing?.catch(() => {});
      }
    }),
  60_000,
);

async function dispatchedProject(database: Db) {
  const { userId: userID, projectId: projectID } = await seedProjectGraph(database.client, {
    userName: "Owned expired planning",
    projectName: "Owned expired planning",
    membership: { role: "developer", manageProject: false },
  });
  const conversationID = crypto.randomUUID();
  await database.client`INSERT INTO kabiro.ticket_conversation(id,project_id,mode,created_by) VALUES(${conversationID},${projectID},'plan',${userID})`;
  const store = createAgentTurnStore(database);
  const { turn } = await store.admit(
    {
      kind: "project-message",
      commandId: crypto.randomUUID(),
      projectId: projectID,
      ticketId: null,
      conversationId: conversationID,
      createdBy: userID,
      text: "Owned planning dispatch",
    },
    { mode: "plan", conversationVersion: 1, modelId: "owned-maintenance" },
  );
  const owner = await store.claimPending(turn.id);
  if (!owner?.ownerToken) throw new Error("Owned planning owner required");
  expect(await store.beginDispatch(turn.id, owner.ownerToken)).not.toBeNull();
  return { store, turn, owner, userID, projectID };
}

test.each([
  { observed: false, label: "unobserved" },
  { observed: true, label: "interrupted" },
])(
  "upgrade reconciles expired Project dispatch without replay or lost usage ($label)",
  ({ observed }) =>
    withDb(async (database) => {
      const { store, turn, owner, userID, projectID } = await dispatchedProject(database);
      const journal = createUsageJournal(database);
      const operationID = `turn:${turn.id}`;
      await journal.begin({
        id: operationID,
        projectID,
        userID,
        purpose: "requirements",
        engine: "mastra",
        provider: "openai",
        model: "owned-maintenance",
        rate: null,
      });
      if (observed) {
        await journal.record(operationID, {
          eventID: "unobserved",
          source: "unobserved",
          outcome: "interrupted",
          counters: unknownCounters(),
          occurredAt: new Date().toISOString(),
        });
        await journal.settle(operationID, "interrupted");
      }
      await database.client`UPDATE kabiro.agent_turn SET owner_expires_at=clock_timestamp()-interval '1 second' WHERE id=${turn.id}`;
      await beginInstallationMaintenance(database);
      expect(await installationInMaintenance(database)).toBe(true);
      expect(await store.get(turn.id)).toMatchObject({
        state: "uncertain",
        ownerToken: null,
        ownerExpiresAt: null,
      });
      expect(await store.settle(turn.id, owner.ownerToken ?? "", "completed", "Late result")).toBe(
        false,
      );
      const [operation] = await database.client<
        {
          outcome: string;
          steps: number;
          has_unknown: boolean;
          active_event_ids: Record<string, string>;
        }[]
      >`SELECT outcome,steps,has_unknown,active_event_ids FROM kabiro.usage_operation WHERE id=${operationID}`;
      expect(operation).toEqual({
        outcome: observed ? "interrupted" : "unknown",
        steps: 0,
        has_unknown: true,
        active_event_ids: {},
      });
    }),
  60_000,
);

test(
  "upgrade never quarantines a live Project owner to pass its admission guard",
  () =>
    withDb(async (database) => {
      const { store, turn, owner } = await dispatchedProject(database);
      await expect(beginInstallationMaintenance(database)).rejects.toThrow(
        "Finish or explicitly stop",
      );
      expect(await installationInMaintenance(database)).toBe(false);
      expect(await store.get(turn.id)).toMatchObject({
        state: "dispatching",
        ownerToken: owner.ownerToken,
      });
    }),
  60_000,
);
