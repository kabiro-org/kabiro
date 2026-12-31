import { expect, test } from "bun:test";
import { knowledgePage } from "#db/schema";
import { createPlanningTicketIn, insertInitialTicketIn } from "#db/ticket-authoring";
import { changeIdentity } from "#domain/digests";
import { canonicalRequirementContent } from "#domain/requirement";
import { mentionText } from "#domain/ticket";
import { appendConversationEntry } from "../../apps/kabiro/src/agents/conversations/store";
import { createPlanningService } from "../../apps/kabiro/src/planning/board/service";
import { createInboxService } from "../../apps/kabiro/src/planning/inbox/service";
import {
  createTicketService,
  requireDeliveredPrerequisites,
} from "../../apps/kabiro/src/planning/tickets/service";
import { createTicketTrashController } from "../../apps/kabiro/src/planning/tickets/trash";
import {
  approveTicketRequirement,
  seedMember,
  seedTicket,
  seedTicketWorkspace,
  seedUser,
  sha,
  uid,
  withTestDb,
} from "../fixtures/integration-helpers";
import { eventually } from "../fixtures/kabiro-process";

test.each(["epic", "dependency", "wiki"] as const)(
  "concurrent opposite links cannot create a planning cycle: %s",
  (kind) =>
    withTestDb(async (db) => {
      const owned = await seedTicketWorkspace(db);
      const planning = createPlanningService(db);
      const [a, b] = [uid(), uid()];
      const projectId = owned.projectID;
      let link: (id: string, parentId: string) => Promise<unknown>;
      if (kind === "epic") {
        for (const id of [a, b])
          await planning.createEpic(owned.userID, { id, projectId, title: id });
        link = (epicId, parentId) =>
          planning.updateEpic(owned.userID, { projectId, epicId, parentId });
      } else if (kind === "wiki") {
        await db.db.insert(knowledgePage).values(
          [a, b].map((id) => ({
            id,
            projectId,
            title: id,
            slug: id,
            currentBody: "",
            createdBy: owned.userID,
          })),
        );
        link = (pageId, parentId) =>
          planning.moveKnowledgePage(owned.userID, { projectId, pageId, parentId, beforeId: null });
      } else {
        await db.client`INSERT INTO kabiro.ticket(id,project_id,title,created_by) VALUES
        (${a},${projectId},'A',${owned.userID}),(${b},${projectId},'B',${owned.userID})`;
        link = (ticketId, prerequisiteId) =>
          planning.addTicketDependency(owned.userID, { projectId, ticketId, prerequisiteId });
      }
      const results = await Promise.allSettled([link(a, b), link(b, a)]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const rejected = results.find((r) => r.status === "rejected");
      expect(rejected?.status === "rejected" && rejected.reason).toMatchObject({
        code: "conflict",
      });
    }),
  60_000,
);

test.each(["branch", "queued", "delivered", "cancelled-without-change"] as const)(
  "planning protects lifecycle but permits an unimplemented Ticket to reopen: %s",
  (kind) =>
    withTestDb(async (db) => {
      const owned = await seedTicketWorkspace(db);
      const id = await seedTicket(db.client, owned.projectID, owned.userID, { state: "ready" });
      if (kind === "branch")
        await db.client`UPDATE kabiro.ticket SET branch_name=${`branch-${id}`} WHERE id=${id}`;
      if (kind === "queued")
        await db.client`UPDATE kabiro.ticket SET delivery_approval='{}'::jsonb, delivery_queued_at=now() WHERE id=${id}`;
      if (kind === "delivered")
        await db.client`UPDATE kabiro.ticket SET branch_name=${`branch-${id}`}, merge_sha='merge', delivered_at=now(), state='done' WHERE id=${id}`;
      if (kind === "cancelled-without-change")
        await db.client`UPDATE kabiro.ticket SET state='cancelled' WHERE id=${id}`;
      const move = createPlanningService(db).moveTicket(owned.userID, {
        projectId: owned.projectID,
        ticketId: id,
        state: "inbox",
      });
      if (kind === "cancelled-without-change") expect(await move).toMatchObject({ state: "inbox" });
      else await expect(move).rejects.toMatchObject({ code: "conflict" });
    }),
  60_000,
);

test.each([
  [null, 0],
  ["malformed legacy draft", 0],
  [
    JSON.stringify({ summary: "Initial", acceptanceCriteria: ["First", "Second"], nonGoals: [] }),
    2,
  ],
] as const)(
  "criteria count is maintained on create/save and board reads: %s",
  (content, count) =>
    withTestDb(async (db) => {
      const owned = await seedTicketWorkspace(db);
      const id = uid();
      await db.db.transaction((tx) =>
        insertInitialTicketIn(tx, {
          id,
          projectId: owned.projectID,
          title: "Criteria",
          description: "",
          currentContent: content,
          state: "inbox",
          createdBy: owned.userID,
        }),
      );
      const board = createPlanningService(db);
      const findCount = async () =>
        (await board.getProjectBoard(owned.userID, owned.projectID)).activeTickets.find(
          (t) => t.id === id,
        )?.criteriaCount;
      expect(await findCount()).toBe(count);
      await createTicketService({ database: db }).save(owned.userID, id, {
        expectedVersion: 1,
        title: "Criteria",
        description: "",
        requirement: { summary: "Updated", acceptanceCriteria: ["Only"], nonGoals: [] },
      });
      expect(await findCount()).toBe(1);
      const [saved] = await db.client`SELECT criteria_count FROM kabiro.ticket WHERE id=${id}`;
      expect(saved?.["criteria_count"]).toBe(1);
    }),
  60_000,
);

test.each(["cancelled", "backlog"] as const)(
  "planning retires only cancelled Ticket Workspaces after commit (%s)",
  (state) =>
    withTestDb(async (db) => {
      const owned = await seedTicketWorkspace(db);
      const ticketID = await seedTicket(db.client, owned.projectID, owned.userID, {
        title: "Retirement",
        state: "ready",
      });
      const retired = Promise.withResolvers<string>();
      let calls = 0;
      const planning = createPlanningService(db, {
        onRetireTicketWorkspace: async (id) => {
          calls++;
          const [saved] = await db.client`SELECT state FROM kabiro.ticket WHERE id=${id}`;
          retired.resolve(String(saved?.["state"]));
        },
      });
      await planning.moveTicket(owned.userID, {
        projectId: owned.projectID,
        ticketId: ticketID,
        state,
      });
      if (state === "cancelled") expect(await retired.promise).toBe("cancelled");
      expect(calls).toBe(state === "cancelled" ? 1 : 0);
    }),
  60_000,
);

test(
  "authoring, requirement CAS/follow-ups, Inbox items, Trash/Restore quiescence, dependencies, and Epics",
  () =>
    withTestDb(async (db) => {
      const owned = await seedTicketWorkspace(db);
      const tickets = createTicketService({ database: db });
      const planning = createPlanningService(db);
      const inbox = createInboxService(db);
      let trash: ReturnType<typeof createTicketTrashController> | undefined;
      try {
        // 1. Atomic rollback & idempotent planning ticket creation.
        const input = {
          id: uid(),
          projectId: owned.projectID,
          title: "Initial",
          description: "Save.",
          state: "ready" as const,
        };
        await expect(
          db.db.transaction(async (tx) => {
            await insertInitialTicketIn(tx, {
              ...input,
              createdBy: owned.userID,
              currentContent: canonicalRequirementContent({
                summary: "Save.",
                acceptanceCriteria: ["Ok."],
                nonGoals: [],
              }),
            });
            throw new Error("Rejected");
          }),
        ).rejects.toThrow("Rejected");
        expect(await db.client`SELECT id FROM kabiro.ticket WHERE id=${input.id}`).toHaveLength(0);
        const create = (val = input) =>
          db.db.transaction((tx) => createPlanningTicketIn(tx, owned.userID, val));
        const [first, second] = await Promise.all([create(), create()]);
        expect(first).toEqual(second);
        await expect(create({ ...input, title: "Conflicting" })).rejects.toThrow(
          "different content",
        );

        // 2. Manual requirement saves enforce CAS and follow-ups require delivered ticket.
        const ticketID = await seedTicket(db.client, owned.projectID, owned.userID, {
          title: "Inline",
          state: "inbox",
        });
        const partial = await tickets.save(owned.userID, ticketID, {
          expectedVersion: 1,
          title: "Inline",
          description: "Intent.",
          requirement: { summary: "Intent.", acceptanceCriteria: [], nonGoals: [] },
        });
        expect(partial.ticketVersion).toBe(2);
        await expect(
          tickets.save(owned.userID, ticketID, {
            expectedVersion: 1,
            title: "Stale",
            description: "Intent.",
            requirement: null,
          }),
        ).rejects.toMatchObject({ code: "conflict" });
        const complete = await tickets.save(owned.userID, ticketID, {
          expectedVersion: 2,
          title: "Inline",
          description: "Intent.",
          requirement: { summary: "Intent.", acceptanceCriteria: ["One"], nonGoals: [] },
        });
        expect(complete.ticketVersion).toBe(3);
        await expect(tickets.followUp(owned.userID, ticketID)).rejects.toThrow("delivered Ticket");

        // 3. Write-time inbox_item tracks responsibility, mentions, questions, receipts, and membership revocation.
        const colleague = await seedUser(db.client, { name: "Colleague" });
        await seedMember(db.client, owned.projectID, colleague, {
          role: "developer",
          updatedBy: owned.userID,
        });
        await inbox.responsibility(owned.userID, owned.ticketID, {
          responsibleId: colleague,
        });
        const respId = `responsibility:${owned.ticketID}`;
        await inbox.setState(colleague, { itemId: respId, action: "archive" });
        expect((await inbox.list(colleague)).items.find((i) => i.id === respId)).toBeUndefined();
        const convID = uid();
        await db.client`INSERT INTO kabiro.ticket_conversation(id,project_id,ticket_id,mode,created_by) VALUES(${convID},${owned.projectID},${owned.ticketID},'plan',${owned.userID})`;
        await db.db.transaction((tx) =>
          appendConversationEntry(tx, convID, {
            kind: "user-message",
            actor: "user",
            mode: "plan",
            body: `Check ${mentionText({ id: colleague, name: "Colleague" })}`,
            payload: {},
            citations: [],
            inReplyToEntryId: null,
            createdBy: owned.userID,
          }),
        );
        expect(
          (await inbox.list(colleague)).items.some((i) => i.kind === "conversation-mention"),
        ).toBe(true);
        const question = await db.db.transaction((tx) =>
          appendConversationEntry(tx, convID, {
            kind: "question",
            actor: "project-agent",
            mode: "plan",
            body: "Which database?",
            payload: {},
            citations: [],
            inReplyToEntryId: null,
          }),
        );
        await expect(
          inbox.setState(owned.userID, { itemId: `question:${question.id}`, action: "archive" }),
        ).rejects.toThrow("Resolve this request");
        await db.db.transaction((tx) =>
          appendConversationEntry(tx, convID, {
            kind: "answer",
            actor: "user",
            mode: "plan",
            body: "PostgreSQL",
            payload: {},
            citations: [],
            inReplyToEntryId: question.id,
            createdBy: owned.userID,
          }),
        );
        expect(
          (await inbox.list(owned.userID)).items.some((i) => i.id === `question:${question.id}`),
        ).toBe(false);
        await db.client`DELETE FROM kabiro.project_membership WHERE project_id=${owned.projectID} AND user_id=${colleague}`;
        expect((await inbox.list(colleague)).items).toEqual([]);

        // 4. Trash stops active runtime/agent/verification before allowing Restore.
        const stopped: string[] = [];
        trash = createTicketTrashController(
          db,
          {
            retireTicketWorkspace: async (id) => {
              stopped.push(`rt:${id}`);
            },
          },
          { stop: async (id) => void stopped.push(`ag:${id}`) },
          { stopForTrash: async (id) => void stopped.push(`vr:${id}`) },
        );
        await trash.trash(owned.ticketID, owned.userID);
        await eventually(
          async () => stopped.length,
          (count) => count === 3,
        );
        expect(stopped.sort()).toEqual([
          `ag:${owned.ticketID}`,
          `rt:${owned.workspaceID}`,
          `vr:${owned.ticketID}`,
        ]);
        await trash.restore(owned.ticketID, owned.userID);

        // 5. Dependencies reject cycles, require delivered prerequisites, and Epics reject cycles.
        const [t1, t2] = [
          await seedTicket(db.client, owned.projectID, owned.userID, { title: "Prereq" }),
          await seedTicket(db.client, owned.projectID, owned.userID, { title: "Dependent" }),
        ];
        await planning.addTicketDependency(owned.userID, {
          projectId: owned.projectID,
          ticketId: t2,
          prerequisiteId: t1,
        });
        await expect(
          planning.addTicketDependency(owned.userID, {
            projectId: owned.projectID,
            ticketId: t1,
            prerequisiteId: t2,
          }),
        ).rejects.toThrow("cycle");
        await expect(
          db.db.transaction((tx) => requireDeliveredPrerequisites(tx, owned.projectID, t2)),
        ).rejects.toThrow("Prerequisites must be delivered");
        await db.client`UPDATE kabiro.ticket SET state='done' WHERE id=${t1}`;
        await expect(
          db.db.transaction((tx) => requireDeliveredPrerequisites(tx, owned.projectID, t2)),
        ).rejects.toThrow("Prerequisites must be delivered");
        await approveTicketRequirement(
          db.client,
          t1,
          owned.userID,
          canonicalRequirementContent({ summary: "S1", acceptanceCriteria: ["C1"], nonGoals: [] }),
        );
        const { branchName: b1 } = changeIdentity(t1);
        await db.client`UPDATE kabiro.ticket
          SET branch_name=${b1}, base_sha=${sha("a")}, head_sha=${sha("b")}, pr_number=1,
              merge_sha=${sha("b")},
              delivered_at=now(), state='done'
          WHERE id=${t1}`;
        await db.client`INSERT INTO kabiro.verification(id,ticket_id,commit_sha,action_run_id,created_by,completed_at)
          VALUES(${uid()},${t1},${sha("b")},1,${owned.userID},now())`;
        await db.db.transaction((tx) => requireDeliveredPrerequisites(tx, owned.projectID, t2));

        const [rootId, childId] = [uid(), uid()];
        await planning.createEpic(owned.userID, {
          id: rootId,
          projectId: owned.projectID,
          title: "Root",
          description: "",
        });
        await planning.createEpic(owned.userID, {
          id: childId,
          projectId: owned.projectID,
          title: "Child",
          description: "",
          parentId: rootId,
        });
        await expect(
          planning.updateEpic(owned.userID, {
            projectId: owned.projectID,
            epicId: rootId,
            parentId: childId,
          }),
        ).rejects.toThrow("cycle");
      } finally {
        trash?.close();
      }
    }),
  60_000,
);
