import { expect, test } from "bun:test";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { createChangeAgentStop } from "../../apps/kabiro/src/agents/agent/stop";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/agent/turn-store";
import { createTicketTrashController } from "../../apps/kabiro/src/coding/change/trash";
import { buildModelID, fixture } from "../fixtures/change-agent-turns";
import { eventually, kabiroProcess } from "../fixtures/kabiro-process";
import { nativeJobsFixture } from "../fixtures/native-jobs";

const uid = () => crypto.randomUUID();

async function withTrashDb<T>(
  run: (ctx: {
    db: ReturnType<Awaited<ReturnType<typeof kabiroProcess>>["connect"]>;
    owned: Awaited<ReturnType<typeof fixture>>;
    track: (
      c: ReturnType<typeof createTicketTrashController>,
    ) => ReturnType<typeof createTicketTrashController>;
    onCleanup: (fn: () => Promise<void> | void) => void;
  }) => Promise<T>,
) {
  const process = await kabiroProcess();
  const db = process.connect();
  let scope: Awaited<ReturnType<typeof fixture>> | undefined;
  const controllers: ReturnType<typeof createTicketTrashController>[] = [];
  const cleanups: Array<() => Promise<void> | void> = [];
  try {
    scope = await fixture(undefined, undefined, db);
    return await run({
      db,
      owned: scope,
      track: (c) => {
        controllers.push(c);
        return c;
      },
      onCleanup: (fn) => cleanups.push(fn),
    });
  } finally {
    for (const fn of cleanups.reverse()) await fn();
    for (const c of controllers) c.close();
    try {
      await db.client.end();
      await process.dispose();
    } finally {
      scope?.restoreEnvironment();
    }
  }
}

test("Trash fences admission before Stop, retains workspace and approval, and Restore dispatches nothing", async () => {
  await withTrashDb(async ({ db, owned, track, onCleanup }) => {
    const release = Promise.withResolvers<void>();
    onCleanup(() => release.resolve());
    const readSource = async () =>
      (
        await db.client<
          Array<{
            id: string;
            branch: string;
            revision: string;
            atespace: string;
            actor: string;
            intent: unknown;
          }>
        >`SELECT workspace.id,workspace.source_branch AS branch,workspace.source_revision AS revision,
          attempt.atespace,attempt.meta->>'actorName' AS actor,attempt.meta->'bindingIntent' AS intent
          FROM kabiro.development_workspace workspace
          JOIN kabiro.runtime_attempt attempt ON attempt.workspace_id=workspace.id AND attempt.id=${owned.attemptID}
          WHERE workspace.id=${owned.workspaceID} AND attempt.atespace IS NOT NULL`
      )[0];
    const originalWorkspace = await readSource();
    if (!originalWorkspace) throw new Error("Owned Workspace is missing");

    const admission = createChangeAdmission(db, buildModelID);
    const admitted = await admission.admit(owned.changeID, owned.userID, {
      kind: "change-prompt",
      commandId: uid(),
      text: "A bounded correction",
    });
    const verificationID = uid();
    await db.client`INSERT INTO kabiro.verification(id,change_id,commit_sha,pull_request_number,action_run_id,created_by,meta)
      VALUES(${verificationID},${owned.changeID},${"d".repeat(40)},1,1,${owned.userID},
        ${JSON.stringify({ runnerUuid: uid(), runnerToken: "owned-token", runnerJobHandle: "owned-trash-job" })}::jsonb)`;
    const jobs = await nativeJobsFixture(db, owned.projectID);
    onCleanup(() => jobs.close());
    const verificationAttemptID = await jobs.startVerification(verificationID, owned.userID);
    const stop = createChangeAgentStop(db, owned.hub);
    const stopped: string[] = [];
    const reached = Promise.withResolvers<void>();
    const controller = track(
      createTicketTrashController(
        db,
        {
          async stop(id) {
            stopped.push(id);
            if (id === verificationAttemptID) await jobs.stop(id);
            else {
              expect(id).toBe(owned.attemptID);
              await db.client`UPDATE kabiro.runtime_attempt SET state='stopped' WHERE id=${id}`;
            }
          },
        },
        {
          async stop(id) {
            const [ticket] = await db.client<
              Array<{ trashed: boolean }>
            >`SELECT trashed_at IS NOT NULL AS trashed FROM kabiro.ticket WHERE id = ${owned.ticketID}`;
            expect(ticket?.trashed).toBe(true);
            await stop.persist(id);
            reached.resolve();
            await release.promise;
          },
        },
        { async stopForTrash() {} },
      ),
    );
    const waitStopSettled = (label: string) =>
      eventually(
        async () =>
          (
            await db.client<
              Array<{ pending: boolean }>
            >`SELECT trash_stop_pending AS pending FROM kabiro.ticket WHERE id = ${owned.ticketID}`
          )[0],
        (t) => t?.pending === false,
        label,
      );

    await controller.trash(owned.ticketID, owned.userID);
    await reached.promise;
    await expect(controller.restore(owned.ticketID, owned.userID, 2)).rejects.toThrow(
      "stop confirmation",
    );
    await expect(
      admission.admit(owned.changeID, owned.userID, {
        kind: "change-prompt",
        commandId: uid(),
        text: "Cannot run from Trash",
      }),
    ).rejects.toThrow("latest approved");
    expect(
      (
        await db.client<
          Array<{ state: string }>
        >`SELECT state FROM kabiro.agent_turn WHERE id = ${admitted.turn.id}`
      )[0]?.state,
    ).toBe("stopped");
    release.resolve();
    await waitStopSettled("Trash stop did not finish");
    expect(stopped.toSorted()).toEqual([owned.attemptID, verificationAttemptID].toSorted());
    expect(
      (
        await db.client`SELECT deleted_at IS NOT NULL AS confirmed FROM kabiro.runtime_attempt WHERE id=${verificationAttemptID}`
      )[0],
    ).toEqual({
      confirmed: true,
    });

    const afterStop = jobs.calls.length;
    await controller.restore(owned.ticketID, owned.userID, 2);
    await controller.trash(owned.ticketID, owned.userID);
    await expect(controller.restore(owned.ticketID, owned.userID, 2)).rejects.toThrow(
      "Refresh Trash",
    );
    await waitStopSettled("Repeated Trash stop did not finish");
    await controller.restore(owned.ticketID, owned.userID, 4);
    const [retained] = await db.client`
      SELECT ticket.trashed_at IS NOT NULL AS trashed, attempt.state AS "attemptState", workspace.id AS "workspaceID",
        ticket.approved_requirement_revision_id AS "revisionID", (SELECT count(*)::integer FROM kabiro.agent_turn WHERE change_id = ${owned.changeID}) AS "turnCount"
      FROM kabiro.ticket ticket
      JOIN kabiro.development_workspace workspace ON workspace.ticket_id = ticket.id
      JOIN kabiro.runtime_attempt attempt ON attempt.workspace_id = workspace.id WHERE ticket.id = ${owned.ticketID} AND ticket.requirement_approval_id IS NOT NULL`;
    expect(retained).toEqual({
      trashed: false,
      attemptState: "stopped",
      workspaceID: originalWorkspace.id,
      revisionID: owned.revisionID,
      turnCount: 1,
    });
    expect(await readSource()).toEqual(originalWorkspace);
    expect(originalWorkspace.atespace).toBe(`fa-${owned.attemptID.replaceAll("-", "")}`);
    expect(originalWorkspace.actor).toBe(`runtime-${owned.attemptID.replaceAll("-", "")}`);
    expect(jobs.calls).toHaveLength(afterStop);
    expect(jobs.calls.filter((c) => c.method === "CreateActor")).toHaveLength(1);
    expect(jobs.calls.filter((c) => c.method === "DeleteActor")).toHaveLength(1);
    expect(owned.requests()).toBe(0);
    await expect(
      admission.admit(owned.changeID, owned.userID, {
        kind: "change-prompt",
        commandId: uid(),
        text: "No implicit resume",
      }),
    ).rejects.toThrow("Stop");
    await db.client`UPDATE kabiro.change SET state = 'delivering' WHERE id = ${owned.changeID}`;
    await expect(controller.trash(owned.ticketID, owned.userID)).rejects.toThrow("Delivery");
  });
}, 60_000);

test("Trash prevents an already dispatched Interview from publishing or retaining execution authority", async () => {
  await withTrashDb(async ({ db, owned, track }) => {
    const ticketID = uid(),
      conversationID = uid();
    await db.client`INSERT INTO kabiro.ticket(id, project_id, title, created_by) VALUES (${ticketID}, ${owned.projectID}, 'Owned Interview', ${owned.userID})`;
    await db.client`INSERT INTO kabiro.ticket_conversation(id, project_id, ticket_id, created_by) VALUES (${conversationID}, ${owned.projectID}, ${ticketID}, ${owned.userID})`;
    const turns = createAgentTurnStore(db);
    const project = await turns.admit(
      {
        kind: "project-message",
        commandId: uid(),
        projectId: owned.projectID,
        ticketId: ticketID,
        conversationId: conversationID,
        createdBy: owned.userID,
        text: "Investigate",
      },
      { mode: "plan", conversationVersion: 1, modelId: buildModelID, skillRevisionIds: [] },
    );
    const owner = await turns.claimPending(project.turn.id);
    if (!owner?.ownerToken) throw new Error("Project owner required");
    expect(await turns.beginDispatch(project.turn.id, owner.ownerToken)).toBeTruthy();
    const controller = track(
      createTicketTrashController(
        db,
        { async stop() {} },
        { async stop() {} },
        { async stopForTrash() {} },
      ),
    );
    await controller.trash(ticketID, owned.userID);
    expect(await turns.validateExecution(project.turn.id, owner.ownerToken)).toBe(false);
    await eventually(
      () => turns.get(project.turn.id),
      (t) => t?.state === "stopped",
      "Interview did not stop",
    );
    expect(await turns.renew(project.turn.id, owner.ownerToken)).toBe(false);
    let published = false;
    expect(
      await turns.settle(
        project.turn.id,
        owner.ownerToken,
        "completed",
        "Late proposal",
        async () => {
          published = true;
        },
      ),
    ).toBe(false);
    expect(published).toBe(false);
  });
}, 60_000);

test("Trash retains unknown Stop outcomes, rechecks access and recovers only its persisted attempts", async () => {
  await withTrashDb(async ({ db, owned, track }) => {
    let confirm = false;
    const stopped: string[] = [];
    const otherID = uid();
    await db.client`INSERT INTO auth."user"(id,name,email) VALUES(${otherID},'Unrelated author',${`${otherID}@trash.test`})`;
    await db.client`UPDATE kabiro.runtime_attempt SET state='failed' WHERE id=${owned.attemptID}`;
    const controller = track(
      createTicketTrashController(
        db,
        {
          async stop(id) {
            stopped.push(id);
            expect(id).toBe(owned.attemptID);
            if (!confirm) throw new Error("Owned Stop acknowledgement unavailable");
            await db.client`UPDATE kabiro.runtime_attempt SET state='stopped' WHERE id=${id}`;
          },
        },
        { async stop() {} },
        { async stopForTrash() {} },
      ),
    );
    await expect(controller.trash(owned.ticketID, otherID)).rejects.toMatchObject({
      code: "not-found",
    });
    expect(stopped).toHaveLength(0);
    await controller.trash(owned.ticketID, owned.userID);
    const read = async () =>
      (
        await db.client`SELECT version::integer AS version,trashed_at AS at,trashed_by AS author,
          trash_stop_pending AS pending,trash_error AS error FROM kabiro.ticket WHERE id=${owned.ticketID}`
      )[0];
    const first = await eventually(
      read,
      (r) => typeof r?.["error"] === "string",
      "Unknown Stop was not retained",
    );
    expect(first).toMatchObject({ version: 2, author: owned.userID, pending: true });
    await expect(controller.restore(owned.ticketID, owned.userID, 2)).rejects.toThrow(
      "stop confirmation",
    );
    await controller.trash(owned.ticketID, owned.userID);
    expect(
      await eventually(
        read,
        (r) => typeof r?.["error"] === "string",
        "Repeated Stop was not observed",
      ),
    ).toEqual(first);
    await db.client`DELETE FROM kabiro.project_membership WHERE project_id=${owned.projectID} AND user_id=${owned.userID}`;
    await expect(controller.restore(owned.ticketID, owned.userID, 2)).rejects.toMatchObject({
      code: "not-found",
    });
    await expect(controller.trash(owned.ticketID, owned.userID)).rejects.toMatchObject({
      code: "not-found",
    });
    await db.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by) VALUES(${owned.projectID},${owned.userID},'product-contributor',${owned.userID})`;
    confirm = true;
    await controller.recover();
    await eventually(
      read,
      (r) => r?.["pending"] === false,
      "Persisted Stop recovery did not finish",
    );
    const stopCount = stopped.length;
    await controller.restore(owned.ticketID, owned.userID, 2);
    expect(await read()).toMatchObject({
      version: 3,
      at: null,
      author: null,
      pending: false,
      error: null,
    });
    controller.close();
    await controller.recover();
    expect(stopped).toHaveLength(stopCount);
    expect(stopped.every((id) => id === owned.attemptID)).toBe(true);
    expect(owned.requests()).toBe(0);
    expect(
      await db.client`SELECT requirement_approval_id AS id FROM kabiro.ticket WHERE id=${owned.ticketID} AND approved_requirement_revision_id=${owned.revisionID} AND requirement_approval_id IS NOT NULL`,
    ).toHaveLength(1);
    expect(
      await db.client`SELECT id FROM kabiro.agent_turn WHERE ticket_id=${owned.ticketID}`,
    ).toHaveLength(0);
  });
}, 60_000);
