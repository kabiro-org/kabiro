import { expect, test } from "bun:test";
import { createPlanningTicketIn, insertInitialTicketIn } from "#db/ticket-authoring";
import { changeIdentity } from "#domain/change";
import { canonicalRequirementContent } from "#domain/requirement";
import { mentionText } from "#domain/ticket";
import { appendConversationEntry } from "../../apps/kabiro/src/agents/conversations/store";
import { requireDeliveredPrerequisites } from "../../apps/kabiro/src/coding/change/api";
import { createTicketDocumentController } from "../../apps/kabiro/src/coding/change/document";
import { createTicketTrashController } from "../../apps/kabiro/src/coding/change/trash";
import { createPlanningService } from "../../apps/kabiro/src/planning/board/service";
import { createInboxService } from "../../apps/kabiro/src/planning/inbox/service";
import { fixture } from "../fixtures/change-agent-turns";
import {
  approveTicketRequirement,
  deliveryPromotionJson,
  seedApprovalAndMerge,
  seedMember,
  seedTicket,
  seedUser,
  seedVerification,
  sha,
  uid,
  withOwnedResource,
} from "../fixtures/integration-helpers";
import { eventually } from "../fixtures/kabiro-process";

test(
  "authoring, requirement CAS/follow-ups, Inbox items, Trash/Restore quiescence, dependencies, and Epics",
  () =>
    withOwnedResource(fixture, async (owned) => {
      const db = owned.database;
      const documents = createTicketDocumentController(db);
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
              authoring: {
                id: uid(),
                canonicalContent: canonicalRequirementContent({
                  summary: "Save.",
                  acceptanceCriteria: ["Ok."],
                  nonGoals: [],
                }),
                authorKind: "ai",
              },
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
        const partial = await documents.save(ticketID, owned.userID, {
          commandId: uid(),
          expectedVersion: 1,
          expectedDocumentId: null,
          requirementRevisionId: null,
          title: "Inline",
          description: "Intent.",
          requirement: { summary: "Intent.", acceptanceCriteria: [], nonGoals: [] },
        });
        expect(partial.requirementRevisionId).toBeNull();
        const complete = await documents.save(ticketID, owned.userID, {
          commandId: uid(),
          expectedVersion: 2,
          expectedDocumentId: partial.id,
          requirementRevisionId: null,
          title: "Inline",
          description: "Intent.",
          requirement: { summary: "Intent.", acceptanceCriteria: ["One"], nonGoals: [] },
        });
        const revID = complete.requirementRevisionId;
        if (!revID) throw new Error("Expected revision");
        await expect(
          documents.followUp(ticketID, owned.userID, {
            commandId: uid(),
            expectedDocumentId: complete.id,
            requirementRevisionId: revID,
          }),
        ).rejects.toThrow("delivered Ticket");

        // 3. Write-time inbox_item tracks responsibility, mentions, questions, receipts, and membership revocation.
        const colleague = await seedUser(db.client, { name: "Colleague" });
        await seedMember(db.client, owned.projectID, colleague, {
          role: "developer",
          updatedBy: owned.userID,
        });
        await inbox.responsibility(owned.userID, owned.ticketID, {
          commandId: uid(),
          responsibleId: colleague,
        });
        const respId = `responsibility:${owned.ticketID}`;
        await inbox.setState(colleague, { itemId: respId, action: "archive" });
        expect((await inbox.list(colleague)).items.find((i) => i.id === respId)?.archived).toBe(
          true,
        );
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
            requirementRevisionId: null,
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
            requirementRevisionId: null,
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
            requirementRevisionId: null,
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
            stop: async (id) => {
              stopped.push(`rt:${id}`);
              await db.client`UPDATE kabiro.runtime_attempt SET state='stopped' WHERE id=${id}`;
              return null;
            },
          },
          { stop: async (id) => void stopped.push(`ag:${id}`) },
          { stopForTrash: async (id) => void stopped.push(`vr:${id}`) },
        );
        await trash.trash(owned.ticketID, owned.userID);
        await eventually(
          async () =>
            (
              await db.client<
                { state: string }[]
              >`SELECT state FROM kabiro.runtime_attempt WHERE id=${owned.attemptID}`
            )[0],
          (r) => r?.state === "stopped",
        );
        expect(stopped.sort()).toEqual([
          `ag:${owned.changeID}`,
          `rt:${owned.attemptID}`,
          `vr:${owned.changeID}`,
        ]);
        const [trashed] = await db.client<
          { version: number }[]
        >`SELECT version::int AS version FROM kabiro.ticket WHERE id=${owned.ticketID}`;
        if (!trashed) throw new Error("Missing trashed ticket");
        await expect(
          trash.restore(owned.ticketID, owned.userID, trashed.version - 1),
        ).rejects.toThrow("Refresh Trash");
        await trash.restore(owned.ticketID, owned.userID, trashed.version);

        // 5. Dependencies reject cycles, require delivered prerequisites, and Epics reject cycles.
        const [t1, t2] = [
          await seedTicket(db.client, owned.projectID, owned.userID, { title: "Prereq" }),
          await seedTicket(db.client, owned.projectID, owned.userID, { title: "Dependent" }),
        ];
        await planning.addTicketDependency(owned.userID, {
          projectId: owned.projectID,
          ticketId: t2,
          prerequisiteId: t1,
          expectedVersion: 1,
        });
        await expect(
          planning.addTicketDependency(owned.userID, {
            projectId: owned.projectID,
            ticketId: t1,
            prerequisiteId: t2,
            expectedVersion: 1,
          }),
        ).rejects.toThrow("cycle");
        await expect(
          db.db.transaction((tx) => requireDeliveredPrerequisites(tx, owned.projectID, t2)),
        ).rejects.toThrow("Prerequisites must be delivered");
        const rev1 = await approveTicketRequirement(
          db.client,
          t1,
          owned.userID,
          canonicalRequirementContent({ summary: "S1", acceptanceCriteria: ["C1"], nonGoals: [] }),
        );
        const { changeID: c1, branchName: b1 } = changeIdentity(t1, rev1);
        await db.client`INSERT INTO kabiro.change(id,project_id,ticket_id,approved_requirement_revision_id,branch_name,base_sha,head_sha,state,created_by) VALUES(${c1},${owned.projectID},${t1},${rev1},${b1},${sha("a")},${sha("b")},'delivered',${owned.userID})`;
        const v1 = await seedVerification(db.client, c1, sha("b"), owned.userID);
        await seedApprovalAndMerge(db.client, {
          changeID: c1,
          verificationID: v1,
          commitSha: sha("b"),
          userID: owned.userID,
          mergeState: "succeeded",
          stagingPromotion: deliveryPromotionJson({
            id: uid(),
            changeID: c1,
            commitSha: sha("b"),
            state: "succeeded",
            userID: owned.userID,
          }),
        });
        await db.client`UPDATE kabiro.ticket SET state='done' WHERE id=${t1}`;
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
            expectedVersion: 1,
            parentId: childId,
          }),
        ).rejects.toThrow("cycle");
      } finally {
        trash?.close();
      }
    }),
  60_000,
);
