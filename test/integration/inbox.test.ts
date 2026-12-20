import { expect, test } from "bun:test";
import { mentionText } from "#domain/ticket";
import { appendConversationEntry } from "../../apps/kabiro/src/agents/conversations/store";
import { createInboxService } from "../../apps/kabiro/src/planning/inbox/service";
import { fixture } from "../fixtures/change-agent-turns";
import { seedMember, seedUser, withTestDb } from "../fixtures/integration-helpers";

test("write-time inbox_item tracks responsibility, mentions, questions, receipts, and membership revocation", async () => {
  await withTestDb(async (db) => {
    const o = await fixture(undefined, undefined, db);
    try {
      const svc = createInboxService(db);
      const colleague = await seedUser(db.client, { name: "Colleague" });
      await seedMember(db.client, o.projectID, colleague, {
        role: "developer",
        manageProject: false,
        updatedBy: o.userID,
      });

      // Responsibility assignment writes a responsibility inbox item
      const attn = await svc.responsibility(o.userID, o.ticketID, {
        commandId: crypto.randomUUID(),
        responsibleId: colleague,
      });
      expect(attn.responsibleId).toBe(colleague);
      const respItem = (await svc.list(colleague)).items.find(
        (i) => i.id === `responsibility:${o.ticketID}`,
      );
      expect(respItem).toMatchObject({
        kind: "responsibility",
        needsAction: false,
        unread: true,
        archived: false,
        target: "ticket",
      });

      // Receipts toggle read / unread / archive on activity items
      await svc.setState(colleague, {
        itemId: `responsibility:${o.ticketID}`,
        action: "read",
      });
      expect((await svc.list(colleague)).items.find((i) => i.id === respItem?.id)?.unread).toBe(
        false,
      );
      await svc.setState(colleague, {
        itemId: `responsibility:${o.ticketID}`,
        action: "archive",
      });
      expect((await svc.list(colleague)).items.find((i) => i.id === respItem?.id)?.archived).toBe(
        true,
      );

      // Conversation mentions & questions write/resolve inbox_item rows directly
      const convID = crypto.randomUUID();
      await db.client`INSERT INTO kabiro.ticket_conversation(id,project_id,ticket_id,mode,created_by)
      VALUES(${convID},${o.projectID},${o.ticketID},'plan',${o.userID})`;
      await db.db.transaction((tx) =>
        appendConversationEntry(tx, convID, {
          kind: "user-message",
          actor: "user",
          mode: "plan",
          body: `Please check ${mentionText({ id: colleague, name: "Colleague" })}`,
          payload: {},
          citations: [],
          inReplyToEntryId: null,
          requirementRevisionId: null,
          createdBy: o.userID,
        }),
      );
      expect((await svc.list(colleague)).items.some((i) => i.kind === "conversation-mention")).toBe(
        true,
      );

      const question = await db.db.transaction((tx) =>
        appendConversationEntry(tx, convID, {
          kind: "question",
          actor: "project-agent",
          mode: "plan",
          body: "Which database engine?",
          payload: {},
          citations: [],
          inReplyToEntryId: null,
          requirementRevisionId: null,
        }),
      );
      const qItem = (await svc.list(o.userID)).items.find(
        (i) => i.id === `question:${question.id}`,
      );
      expect(qItem).toMatchObject({ kind: "question", needsAction: true });
      await expect(
        svc.setState(o.userID, {
          itemId: `question:${question.id}`,
          action: "archive",
        }),
      ).rejects.toThrow("Resolve this request in its source");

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
          createdBy: o.userID,
        }),
      );
      expect((await svc.list(o.userID)).items.some((i) => i.id === `question:${question.id}`)).toBe(
        false,
      );

      // Revoking project membership hides project inbox items immediately
      await db.client`DELETE FROM kabiro.project_membership WHERE project_id=${o.projectID} AND user_id=${colleague}`;
      expect((await svc.list(colleague)).items).toEqual([]);
    } finally {
      o.restoreEnvironment();
    }
  });
}, 60_000);
