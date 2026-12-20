import { expect, test } from "bun:test";
import { sql as expression } from "drizzle-orm";
import type { DbExecutor } from "#db/client";
import { defaultExecutionPolicy } from "#domain/usage";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/turn-authority/api";
import {
  assertInstallationAdmittingIn,
  assertUntrashedTicketIn,
  beginInstallationMaintenance,
  finishInstallationMaintenance,
  installationInMaintenance,
} from "../../apps/kabiro/src/platform/installation/maintenance";
import { createUsageJournal } from "../../apps/kabiro/src/platform/usage/journal";
import { createUsagePolicy } from "../../apps/kabiro/src/platform/usage/policy";
import {
  seedMember,
  seedProjectGraph,
  seedUser,
  uid,
  withTestDb,
} from "../fixtures/integration-helpers";

const setGen = (
  db: DbExecutor,
  projectId: string,
  userId: string,
  id: string,
  state: "pending" | "failed",
) => {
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
  return db.execute(
    expression`UPDATE kabiro.project SET knowledge_state = jsonb_build_object('generation', ${payload}::text::jsonb) WHERE id = ${projectId}`,
  );
};

test(
  "maintenance blocks live work/trashed tickets and 2-scope usage policy tightens & aggregates current-month tokens",
  () =>
    withTestDb(async (database) => {
      const adminID = await seedUser(database.client, {
        name: "Admin",
        email: "admin@usage.test",
        admin: true,
      });
      const { userId: userID, projectId: projectID } = await seedProjectGraph(database.client, {
        userName: "Dev",
        email: "dev@usage.test",
        projectName: "Maintenance fixture",
        membership: { role: "developer", manageProject: false },
      });
      await seedMember(database.client, projectID, adminID, {
        role: "developer",
        manageProject: true,
      });

      // 1. Maintenance gates pending knowledge generation, live dispatching turns, new admissions, and trashed tickets.
      const generationID = uid();
      await database.db.transaction(async (tx) => {
        await assertInstallationAdmittingIn(tx);
        await setGen(tx, projectID, userID, generationID, "pending");
      });
      await expect(beginInstallationMaintenance(database)).rejects.toThrow(
        "Finish or explicitly stop",
      );
      expect(await installationInMaintenance(database)).toBe(false);

      await setGen(database.db, projectID, userID, generationID, "failed");
      const convID = uid();
      await database.client`INSERT INTO kabiro.ticket_conversation(id,project_id,mode,created_by) VALUES(${convID},${projectID},'plan',${userID})`;
      const store = createAgentTurnStore(database);
      const { turn } = await store.admit(
        {
          kind: "project-message",
          commandId: uid(),
          projectId: projectID,
          ticketId: null,
          conversationId: convID,
          createdBy: userID,
          text: "Dispatch",
        },
        { mode: "plan", conversationVersion: 1, modelId: "owned-maintenance" },
      );
      await store.getPending(turn.id);
      expect(await store.beginDispatch(turn.id)).not.toBeNull();
      await expect(beginInstallationMaintenance(database)).rejects.toThrow(
        "Finish or explicitly stop",
      );
      expect((await store.get(turn.id))?.state).toBe("dispatching");
      await store.settle(turn.id, "completed", "Done");

      await beginInstallationMaintenance(database);
      expect(await installationInMaintenance(database)).toBe(true);
      await expect(
        database.db.transaction((tx) => assertInstallationAdmittingIn(tx)),
      ).rejects.toThrow("maintenance");
      await finishInstallationMaintenance(database);
      expect(await installationInMaintenance(database)).toBe(false);

      const trashedTicketID = uid();
      await database.client`INSERT INTO kabiro.ticket(id,project_id,title,created_by,trashed_at) VALUES(${trashedTicketID},${projectID},'Trashed',${userID},now())`;
      await expect(
        database.db.transaction((tx) => assertUntrashedTicketIn(tx, trashedTicketID)),
      ).rejects.toThrow("Restore the Ticket");

      // 2. 2-scope usage policy tightens cleanly and summarizes current-month usage only.
      const [policy, journal] = [createUsagePolicy(database), createUsageJournal(database)];
      const instView = await policy.set(adminID, null, {
        commandID: uid(),
        version: 0,
        policy: { ...defaultExecutionPolicy(), sandboxes: 10 },
        timezone: "Europe/Berlin",
      });
      expect([instView.version, instView.kabiro.sandboxes]).toEqual([1, 10]);
      await expect(
        policy.set(adminID, projectID, {
          commandID: uid(),
          version: 0,
          policy: { ...defaultExecutionPolicy(), sandboxes: 25 },
        }),
      ).rejects.toThrow("tighten");
      expect(
        (
          await policy.set(adminID, projectID, {
            commandID: uid(),
            version: 0,
            policy: { ...defaultExecutionPolicy(), sandboxes: 2 },
          })
        ).effective.sandboxes,
      ).toBe(2);

      await database.client`
        INSERT INTO kabiro.usage_operation(id,project_id,user_id,purpose,provider,model,steps,input_tokens,output_tokens,created_at,settled_at)
        VALUES('owned:expired',${projectID},${adminID},'coding','openai','gpt-test',1,5000,500,
          date_trunc('month',now() AT TIME ZONE 'Europe/Berlin') AT TIME ZONE 'Europe/Berlin' - interval '1 second',now())`;
      expect((await policy.get(adminID, projectID)).summary).toEqual([]);

      const op = {
        id: `turn:${uid()}`,
        projectID,
        userID,
        purpose: "coding" as const,
        provider: "openai",
        model: "gpt-test",
      };
      await journal.upsert(op);
      for (let i = 0; i < 2; i++)
        await journal.upsert(op, { steps: 1, input: 2_000_000, output: 100 });
      await journal.settle(op.id);
      const summaryView = await policy.get(adminID, projectID);
      expect([summaryView.summary.length, summaryView.totalTokens]).toEqual([
        1,
        expect.objectContaining({ input: "2000000", output: "100", steps: 1 }),
      ]);
    }),
  60_000,
);
