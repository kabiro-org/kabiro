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
import { eventually, kabiroProcess } from "../fixtures/kabiro-process";

test("upgrade admission serializes against real inference intent and never discards pending work", async () => {
  const host = await kabiroProcess();
  const database = host.connect();
  const userID = crypto.randomUUID();
  const projectID = crypto.randomUUID();
  const generationID = crypto.randomUUID();
  const entered = Promise.withResolvers<number>();
  const release = Promise.withResolvers<void>();
  let writing: Promise<unknown> | undefined;
  try {
    await database.client`
      INSERT INTO auth."user"(id,name,email,email_verified)
      VALUES(${userID},'Owned maintenance fixture',${`maintenance-${userID}@kabiro.local`},true)`;
    await database.client`
      INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
      VALUES(${projectID},${`maintenance-${projectID}`},'Owned maintenance fixture',
        'https://example.invalid/maintenance','main','.kabiro/actor-template.json',${userID})`;
    writing = database.client.begin(async (sql) => {
      await assertInstallationAdmittingIn(drizzleTransaction(sql));
      await sql`
        UPDATE kabiro.project
        SET knowledge_state = jsonb_build_object(
          'generations', jsonb_build_array(
            ${JSON.stringify({ id: generationID, projectId: projectID, state: "pending", sourceCommitSha: "a".repeat(40), pageCount: null, conflictCount: null, failure: null, createdBy: userID, modelId: null, attemptId: null, modelConnectionId: null, modelConnectionVersion: null, progress: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), completedAt: null })}::jsonb
          )
        )
        WHERE id = ${projectID}`;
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
      async () => {
        const [waiting] = await database.client<{ waiting: boolean }[]>`
          SELECT EXISTS(SELECT 1 FROM pg_stat_activity
            WHERE datname=current_database() AND wait_event_type='Lock'
              AND ${writerPID}=ANY(pg_blocking_pids(pid))) AS waiting`;
        return waiting?.waiting;
      },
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

    await database.client`
      UPDATE kabiro.project
      SET knowledge_state = jsonb_build_object(
        'generations', jsonb_build_array(
          ${JSON.stringify({ id: generationID, projectId: projectID, state: "failed", sourceCommitSha: "a".repeat(40), pageCount: null, conflictCount: null, failure: null, createdBy: userID, modelId: null, attemptId: null, modelConnectionId: null, modelConnectionVersion: null, progress: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), completedAt: new Date().toISOString() })}::jsonb
        )
      )
      WHERE id = ${projectID}`;
    await beginInstallationMaintenance(database);
    expect(await installationInMaintenance(database)).toBe(true);
    const admitWhilePaused = () =>
      database.client.begin(async (sql) => {
        await assertInstallationAdmittingIn(drizzleTransaction(sql));
        const nextID = crypto.randomUUID();
        await sql`
          UPDATE kabiro.project
          SET knowledge_state = jsonb_build_object(
            'generations', jsonb_build_array(
              ${JSON.stringify({ id: nextID, projectId: projectID, state: "pending", sourceCommitSha: "a".repeat(40), pageCount: null, conflictCount: null, failure: null, createdBy: userID, modelId: null, attemptId: null, modelConnectionId: null, modelConnectionVersion: null, progress: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), completedAt: null })}::jsonb
            )
          )
          WHERE id = ${projectID}`;
      });
    await expect(admitWhilePaused()).rejects.toThrow("maintenance");
    await finishInstallationMaintenance(database);
    expect(await installationInMaintenance(database)).toBe(false);
    await database.client.begin(async (sql) => {
      await assertInstallationAdmittingIn(drizzleTransaction(sql));
      const resumedID = crypto.randomUUID();
      await sql`
        UPDATE kabiro.project
        SET knowledge_state = jsonb_build_object(
          'generations', jsonb_build_array(
            ${JSON.stringify({ id: resumedID, projectId: projectID, state: "pending", sourceCommitSha: "a".repeat(40), pageCount: null, conflictCount: null, failure: null, createdBy: userID, modelId: null, attemptId: null, modelConnectionId: null, modelConnectionVersion: null, progress: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), completedAt: null })}::jsonb
          )
        )
        WHERE id = ${projectID}`;
    });
    const trashedTicketID = crypto.randomUUID();
    await database.client`
      INSERT INTO kabiro.ticket(id,project_id,title,created_by,trashed_at)
      VALUES(${trashedTicketID},${projectID},'Trashed maintenance fixture',${userID},now())`;
    await expect(
      database.client.begin((sql) =>
        assertUntrashedTicketIn(drizzleTransaction(sql), trashedTicketID),
      ),
    ).rejects.toThrow("Restore the Ticket before starting work");
  } finally {
    release.resolve();
    await writing?.catch(() => {});
    await database.client.end();
    await host.dispose();
  }
}, 60_000);

async function dispatchedProject(database: ReturnType<typeof createDatabase>) {
  const userID = crypto.randomUUID();
  const projectID = crypto.randomUUID();
  const conversationID = crypto.randomUUID();
  await database.client`INSERT INTO auth."user"(id,name,email,email_verified)
    VALUES(${userID},'Owned expired planning',${`planning-${userID}@kabiro.local`},true)`;
  await database.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
    VALUES(${projectID},${`planning-${projectID}`},'Owned expired planning',
      'https://example.invalid/planning','main','.kabiro/actor-template.json',${userID})`;
  await database.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by)
    VALUES(${projectID},${userID},'developer',${userID})`;
  await database.client`INSERT INTO kabiro.ticket_conversation(id,project_id,mode,created_by)
    VALUES(${conversationID},${projectID},'plan',${userID})`;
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

for (const observed of [false, true]) {
  test(`upgrade reconciles expired Project dispatch without replay or lost usage (${observed ? "interrupted" : "unobserved"})`, async () => {
    const host = await kabiroProcess();
    const database = host.connect();
    try {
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
      // Only this fixture's lease expires. No retained installation is modified.
      await database.client`UPDATE kabiro.agent_turn
        SET owner_expires_at=clock_timestamp()-interval '1 second' WHERE id=${turn.id}`;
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
      const [operation] = await database.client<{ outcome: string }[]>`
        SELECT outcome FROM kabiro.usage_operation WHERE id=${operationID}`;
      expect(operation?.outcome).toBe(observed ? "interrupted" : "unknown");
      const entries = await database.client<{ event_id: string; outcome: string }[]>`
        SELECT e.key AS event_id,e.value->>'outcome' AS outcome FROM kabiro.usage_operation op, jsonb_each(op.entries) e WHERE op.id=${operationID}`;
      expect([...entries]).toEqual([
        {
          event_id: observed ? "unobserved" : "recovery:unobserved",
          outcome: observed ? "interrupted" : "unknown",
        },
      ]);
    } finally {
      await database.client.end();
      await host.dispose();
    }
  }, 60_000);
}

test("upgrade never quarantines a live Project owner to pass its admission guard", async () => {
  const host = await kabiroProcess();
  const database = host.connect();
  try {
    const { store, turn, owner } = await dispatchedProject(database);
    await expect(beginInstallationMaintenance(database)).rejects.toThrow(
      "Finish or explicitly stop",
    );
    expect(await installationInMaintenance(database)).toBe(false);
    expect(await store.get(turn.id)).toMatchObject({
      state: "dispatching",
      ownerToken: owner.ownerToken,
    });
  } finally {
    await database.client.end();
    await host.dispose();
  }
}, 60_000);
