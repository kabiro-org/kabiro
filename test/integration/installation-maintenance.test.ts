import { expect, test } from "bun:test";
import { drizzleTransaction } from "#db/client";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/turn-authority/api";
import {
  assertInstallationAdmittingIn,
  assertUntrashedTicketIn,
  beginInstallationMaintenance,
  finishInstallationMaintenance,
  installationInMaintenance,
} from "../../apps/kabiro/src/platform/installation/maintenance";
import {
  type SqlExecutor,
  seedProjectGraph,
  type TestDb,
  withTestDb,
} from "../fixtures/integration-helpers";

type Db = TestDb;

const withDb = <T>(run: (database: Db) => Promise<T>): Promise<T> =>
  withTestDb((database) => run(database));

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
  return sql`UPDATE kabiro.project SET knowledge_state = jsonb_build_object('generation', ${payload}::text::jsonb) WHERE id = ${projectId}`;
}

test(
  "upgrade admission blocks pending work, gates new work during maintenance, and rejects trashed tickets",
  () =>
    withDb(async (database) => {
      const { userId: userID, projectId: projectID } = await seedProjectGraph(database.client, {
        userName: "Owned maintenance fixture",
        projectName: "Owned maintenance fixture",
        membership: false,
      });
      const generationID = crypto.randomUUID();
      await database.client.begin(async (sql) => {
        await assertInstallationAdmittingIn(drizzleTransaction(sql));
        await setKnowledgeGeneration(sql, projectID, userID, generationID, "pending");
      });
      await expect(beginInstallationMaintenance(database)).rejects.toThrow(
        "Finish or explicitly stop",
      );
      expect(await installationInMaintenance(database)).toBe(false);
      const [retained] = await database.client<{ state: string }[]>`
        SELECT p.knowledge_state->'generation'->>'state' AS state
        FROM kabiro.project p
        WHERE p.id = ${projectID} AND p.knowledge_state->'generation'->>'id' = ${generationID}`;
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
  if (!owner) throw new Error("Owned planning owner required");
  expect(await store.beginDispatch(turn.id)).not.toBeNull();
  return { store, turn, owner, userID, projectID };
}

test(
  "upgrade never quarantines a live Project turn to pass its admission guard",
  () =>
    withDb(async (database) => {
      const { store, turn } = await dispatchedProject(database);
      await expect(beginInstallationMaintenance(database)).rejects.toThrow(
        "Finish or explicitly stop",
      );
      expect(await installationInMaintenance(database)).toBe(false);
      expect(await store.get(turn.id)).toMatchObject({
        state: "dispatching",
      });
    }),
  60_000,
);
