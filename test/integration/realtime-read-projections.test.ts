import { expect, test } from "bun:test";
import {
  membershipInvalidationEvents,
  notifyInvalidation,
  notifyUserInboxInvalidation,
  ticketInvalidationEvents,
} from "#db/invalidation";
import { appendConversationEntry } from "../../apps/kabiro/src/agents/conversations/store";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/turn-authority/api";
import { createPlanningService } from "../../apps/kabiro/src/planning/board/service";
import { createInboxService } from "../../apps/kabiro/src/planning/inbox/service";
import { editKnowledgeIn } from "../../apps/kabiro/src/planning/knowledge/edit";
import {
  createReadInvalidationHub,
  type ReadInvalidationEvent,
} from "../../apps/kabiro/src/platform/server/invalidation-hub";
import {
  seedMember,
  seedProjectGraph,
  seedUser,
  sha,
  subscribeInvalidationSse,
  type TestDb,
  uid,
  waitForInvalidation,
  withTestDb,
} from "../fixtures/integration-helpers";

const withDb = <T>(maxConnections: number, run: (db: TestDb) => Promise<T>) =>
  withTestDb((db) => run(db), { maxConnections });

test(
  "read invalidations are atomic, content-free, scoped to current membership and private audiences",
  () =>
    withDb(4, async (db) => {
      const hub = createReadInvalidationHub(db);
      const planning = createPlanningService(db);
      const inbox = createInboxService(db);
      const turns = createAgentTurnStore(db);
      const [shared, personal] = [uid(), uid()];
      const userEvents: ReadInvalidationEvent[] = [];
      const colleagueEvents: ReadInvalidationEvent[] = [];
      const contributorEvents: ReadInvalidationEvent[] = [];
      const rawPayloads: string[] = [];
      let rawMeta: { unlisten(): Promise<void> } | undefined;
      try {
        const {
          userId: user,
          projectId: project,
          ticketId: ticket,
        } = await seedProjectGraph(db.client, {
          userName: "Owned read proof",
          projectName: "Read proof",
          membership: { role: "developer", manageProject: false },
          ticket: { title: "Read proof" },
        });
        if (!ticket) throw new Error("Ticket missing");
        const { projectId: foreign } = await seedProjectGraph(db.client, {
          existingUserId: user,
          projectName: "Read proof",
          membership: false,
        });
        const colleague = await seedUser(db.client, { name: "Owned read proof" });
        const contributor = await seedUser(db.client, { name: "Owned read proof" });
        await seedMember(db.client, project, colleague, { role: "developer", updatedBy: user });
        await seedMember(db.client, project, contributor, {
          role: "product-contributor",
          updatedBy: user,
        });
        await db.client`INSERT INTO kabiro.ticket_conversation(id,project_id,ticket_id,created_by)
        VALUES(${shared},${project},${ticket},${user}),(${personal},${project},NULL,${user})`;

        rawMeta = await db.client.listen("kabiro_read_invalidation", (p) => rawPayloads.push(p));
        const unsubs = [
          await subscribeInvalidationSse(hub, user, (e) => userEvents.push(e)),
          await subscribeInvalidationSse(hub, colleague, (e) => colleagueEvents.push(e)),
          await subscribeInvalidationSse(hub, contributor, (e) => contributorEvents.push(e)),
        ];
        const clear = () => {
          userEvents.length = colleagueEvents.length = contributorEvents.length = 0;
        };
        const addMsg = (convId: string, body: string, payload: Record<string, unknown>) =>
          db.client.begin((tx) =>
            appendConversationEntry(tx, convId, {
              kind: "user-message",
              actor: "user",
              mode: "plan",
              body,
              payload,
              citations: [],
              inReplyToEntryId: null,
              requirementRevisionId: null,
              createdBy: user,
            }),
          );

        await expect(
          db.client.begin(async (sql) => {
            await sql`UPDATE kabiro.ticket SET title='Rolled back' WHERE id=${ticket}`;
            await notifyInvalidation(
              sql,
              ticketInvalidationEvents({
                projectId: project,
                ticketId: ticket,
                planning: true,
                conversation: true,
              }),
            );
            throw new Error("rollback");
          }),
        ).rejects.toThrow("rollback");
        await Bun.sleep(100);
        expect(userEvents).toEqual([]);

        await planning.moveTicket(user, {
          projectId: project,
          ticketId: ticket,
          expectedVersion: 1,
          state: "backlog",
        });
        expect([
          Boolean(
            await waitForInvalidation(
              userEvents,
              (e) => e.scope === "ticket" && e.resourceId === ticket,
            ),
          ),
          Boolean(await waitForInvalidation(userEvents, (e) => e.scope === "planning")),
        ]).toEqual([true, true]);
        clear();

        await addMsg(shared, "Developer-only technical source", { visibility: "developer" });
        expect(
          await waitForInvalidation(
            userEvents,
            (e) => e.scope === "conversation" && e.resourceId === ticket,
          ),
        ).toBeDefined();
        await Bun.sleep(100);
        expect(
          contributorEvents.filter((e) => e.scope === "conversation" && e.resourceId === ticket),
        ).toEqual([]);
        clear();

        await addMsg(personal, "Private research prompt", {});
        expect(
          await waitForInvalidation(
            userEvents,
            (e) => e.scope === "conversation" && e.resourceId === project,
          ),
        ).toBeDefined();
        await Bun.sleep(100);
        expect(
          colleagueEvents.filter((e) => e.scope === "conversation" && e.resourceId === project),
        ).toEqual([]);
        clear();

        await inbox.follow(user, ticket, true);
        expect([
          Boolean(await waitForInvalidation(userEvents, (e) => e.scope === "inbox")),
          Boolean(
            await waitForInvalidation(
              userEvents,
              (e) => e.scope === "ticket" && e.resourceId === ticket,
            ),
          ),
        ]).toEqual([true, true]);
        clear();

        await db.client.begin(async (tx) => {
          await tx`INSERT INTO kabiro.inbox_receipt(user_id,item_id,seen_event_id,archived) VALUES(${user},${`ticket:${ticket}`},'evt-1',false)`;
          await notifyUserInboxInvalidation(tx, user);
        });
        expect(await waitForInvalidation(userEvents, (e) => e.scope === "inbox")).toBeDefined();
        await Bun.sleep(100);
        expect(colleagueEvents.filter((e) => e.scope === "inbox")).toEqual([]);
        clear();

        const admitted = await turns.admit(
          {
            kind: "project-message",
            commandId: uid(),
            projectId: project,
            ticketId: ticket,
            conversationId: shared,
            createdBy: user,
            text: "Private provider input stays out of sync",
          },
          { mode: "plan", modelId: "test-model", conversationVersion: 1 },
        );
        expect(
          await waitForInvalidation(userEvents, (e) => e.scope === "conversation"),
        ).toBeDefined();
        clear();
        const claimed = await turns.claimPending(admitted.turn.id);
        expect(claimed?.ownerToken).toBeTruthy();
        await turns.renew(admitted.turn.id, claimed?.ownerToken ?? "");
        await Bun.sleep(100);
        expect(userEvents).toEqual([]);

        const pageId = uid();
        await db.client`INSERT INTO kabiro.knowledge_page
        (id,project_id,slug,title,current_body,generated_body,source_commit_sha,created_by)
        VALUES(${pageId},${project},'read-proof','Read Proof','Body','Body',${sha("a")},${user})`;
        await db.client.begin((tx) =>
          editKnowledgeIn(
            tx,
            pageId,
            { expectedVersion: 1, title: "Read Proof Updated", body: "Updated body" },
            user,
          ),
        );
        expect(await waitForInvalidation(userEvents, (e) => e.scope === "knowledge")).toBeDefined();
        await Bun.sleep(100);
        expect(userEvents.filter((e) => e.scope === "inbox")).toEqual([]);
        clear();

        await db.client`DELETE FROM kabiro.project WHERE id=${foreign}`;
        await Bun.sleep(100);
        expect(userEvents).toEqual([]);

        const joined = rawPayloads.join("\n");
        for (const secret of [
          "Private research prompt",
          "technical source",
          "Private provider input",
        ])
          expect(joined).not.toContain(secret);

        await db.client.begin(async (tx) => {
          await tx`DELETE FROM kabiro.project_membership WHERE project_id=${project} AND user_id=${user}`;
          await notifyInvalidation(tx, membershipInvalidationEvents(project, user));
        });
        await Bun.sleep(150);
        clear();
        await planning.moveTicket(colleague, {
          projectId: project,
          ticketId: ticket,
          expectedVersion: 2,
          state: "ready",
        });
        await Bun.sleep(150);
        expect(userEvents).toEqual([]);

        for (const unsub of unsubs) unsub();
      } finally {
        await rawMeta?.unlisten().catch(() => {});
        await hub.close();
      }
    }),
  60_000,
);

test(
  "bounded planning reads retain history search and subscribe to only the selected Wiki body",
  () =>
    withDb(2, async (db) => {
      const [active, removed, page, revision] = [uid(), uid(), uid(), uid()];
      const reference = "ffffff00-0000-4000-8000-000000000000";
      const leadingZero = "00000100-0000-4000-8000-000000000000";
      const { userId: user, projectId: project } = await seedProjectGraph(db.client, {
        userName: "Owned bounded proof",
        projectName: "Read proof",
        membership: { role: "developer", manageProject: false },
      });
      for (let index = 0; index < 53; index++)
        await db.client`INSERT INTO kabiro.ticket(id,project_id,title,state,created_by,updated_at)
        VALUES(${index === 0 ? reference : index === 1 ? leadingZero : uid()},${project},
          ${index === 0 ? "Old invoice history" : `Completed ${index}`},'done',${user},${new Date(index * 1000).toISOString()}::timestamptz)`;
      await db.client`INSERT INTO kabiro.ticket(id,project_id,title,created_by)
      VALUES(${active},${project},'Current invoice',${user}),(${removed},${project},'Removed invoice',${user})`;
      await db.client`UPDATE kabiro.ticket SET trashed_at=now(),trashed_by=${user} WHERE id=${removed}`;
      const planning = createPlanningService(db);
      const board = await planning.getProjectBoard(user, project, {
        activeLimit: 3,
        historyLimit: 3,
      });
      expect([
        board.activeTickets.map((r) => r.id),
        board.historyTickets.length,
        (await planning.listTrashTickets(user, project, 3)).tickets.map((r) => r.id),
        (await planning.findTickets(user, project, "TCK-000001")).tickets.map((r) => r.id),
        (await planning.findTickets(user, project, "")).tickets.length,
      ]).toEqual([[active], 3, [removed], [leadingZero], 51]);
      for (const text of ["TCK-FFFFFF", "TCK-FFFF", "old invoice"])
        expect(
          (await planning.findTickets(user, project, text)).tickets.map((r) => r.id),
        ).toContain(reference);

      const revisions = JSON.stringify([
        {
          id: revision,
          ordinal: 1,
          kind: "generated",
          title: "Invoice",
          body: "Selected page body",
          sourceCommitSha: sha("a"),
          citations: [],
          generationId: null,
          createdBy: user,
          createdAt: new Date().toISOString(),
        },
      ]);
      await db.client`INSERT INTO kabiro.knowledge_page
      (id,project_id,slug,title,current_revision_id,current_body,generated_body,source_commit_sha,revisions,created_by)
      VALUES(${page},${project},'invoice','Invoice',${revision},'Selected page body','Selected page body',${sha("a")},${revisions}::jsonb,${user})`;
      const { pages: outline } = await planning.listKnowledgeOutline(user, project);
      expect([
        outline.length,
        "currentBody" in (outline[0] ?? {}),
        "currentRevision" in (outline[0] ?? {}),
        JSON.stringify(outline).includes("Selected page body"),
        (await planning.getKnowledgePage(user, project, page))?.currentRevision?.body,
      ]).toEqual([1, false, false, false, "Selected page body"]);
      await db.client`UPDATE kabiro.knowledge_page SET title='Revised invoice',version=version+1 WHERE id=${page}`;
      expect((await planning.listKnowledgeOutline(user, project)).pages[0]?.title).toBe(
        "Revised invoice",
      );
      await db.client`UPDATE kabiro.knowledge_page SET state='archived' WHERE id=${page}`;
      expect([
        (await planning.listKnowledgeOutline(user, project)).pages,
        await planning.getKnowledgePage(user, project, page),
      ]).toEqual([[], null]);
    }),
  60_000,
);
