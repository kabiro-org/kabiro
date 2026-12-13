import { expect, test } from "bun:test";
import {
  membershipInvalidationEvents,
  notifyInvalidation,
  notifyUserInboxInvalidation,
  ticketInvalidationEvents,
} from "#db/invalidation";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/agent/turn-store";
import { appendConversationEntry } from "../../apps/kabiro/src/agents/conversations/store";
import { createPlanningService } from "../../apps/kabiro/src/planning/board/api";
import { createInboxService } from "../../apps/kabiro/src/planning/inbox/service";
import { editKnowledgeIn } from "../../apps/kabiro/src/planning/knowledge/edit";
import {
  createReadInvalidationHub,
  type ReadInvalidationEvent,
} from "../../apps/kabiro/src/platform/server/invalidation-hub";
import { seedProjectGraph, withOwnedResource } from "../fixtures/integration-helpers";
import { kabiroProcess } from "../fixtures/kabiro-process";

const uid = () => crypto.randomUUID();

async function subscribeSse(
  hub: ReturnType<typeof createReadInvalidationHub>,
  userID: string,
  onEvent: (event: ReadInvalidationEvent) => void,
): Promise<() => void> {
  const controller = new AbortController();
  const response = await hub.handleRoute(
    new Request("http://localhost/api/events/invalidation", {
      method: "GET",
      signal: controller.signal,
    }),
    userID,
  );
  if (response?.status !== 200 || !response.body) return () => {};
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  void (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        for (let sep = buffer.indexOf("\n\n"); sep >= 0; sep = buffer.indexOf("\n\n")) {
          const frame = buffer.slice(0, sep);
          buffer = buffer.slice(sep + 2);
          let eventName = "",
            data = "";
          for (const line of frame.split("\n")) {
            if (line.startsWith("event: ")) eventName = line.slice(7);
            else if (line.startsWith("data: ")) data = line.slice(6);
          }
          if (eventName === "invalidate" && data)
            onEvent(JSON.parse(data) as ReadInvalidationEvent);
        }
      }
    } catch {
      /* Stream aborted on cleanup. */
    }
  })();
  return () => {
    controller.abort();
    void reader.cancel().catch(() => {});
  };
}

async function waitForEvent(
  events: ReadInvalidationEvent[],
  predicate: (event: ReadInvalidationEvent) => boolean,
  timeoutMs = 3_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = events.find(predicate);
    if (found) return found;
    await Bun.sleep(20);
  }
  return undefined;
}

const withDb = <T>(
  maxConnections: number,
  run: (db: ReturnType<Awaited<ReturnType<typeof kabiroProcess>>["connect"]>) => Promise<T>,
) =>
  withOwnedResource(kabiroProcess, async (host) => {
    const database = host.connect(maxConnections);
    try {
      return await run(database);
    } finally {
      await database.client.end();
    }
  });

test(
  "read invalidations are atomic, content-free, scoped to current membership and private audiences",
  () =>
    withDb(4, async (database) => {
      const hub = createReadInvalidationHub(database);
      const planning = createPlanningService(database);
      const inbox = createInboxService(database);
      const turns = createAgentTurnStore(database);
      const [colleague, contributor, shared, personal] = [uid(), uid(), uid(), uid()];
      const userEvents: ReadInvalidationEvent[] = [];
      const colleagueEvents: ReadInvalidationEvent[] = [];
      const contributorEvents: ReadInvalidationEvent[] = [];
      const rawPayloads: string[] = [];
      const rawListener = database.coordination();
      let rawMeta: { unlisten(): Promise<void> } | undefined;
      try {
        const {
          userId: user,
          projectId: project,
          ticketId: ticket,
        } = await seedProjectGraph(database.client, {
          userName: "Owned read proof",
          projectName: "Read proof",
          membership: { role: "developer", manageProject: false },
          ticket: { title: "Read proof" },
        });
        if (!ticket) throw new Error("Ticket missing");
        const { projectId: foreign } = await seedProjectGraph(database.client, {
          existingUserId: user,
          projectName: "Read proof",
          membership: false,
        });
        for (const [id, role] of [
          [colleague, "developer"],
          [contributor, "product-contributor"],
        ] as const) {
          await database.client`INSERT INTO auth."user"(id,name,email) VALUES(${id},'Owned read proof',${`${id}@read.test`})`;
          await database.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by) VALUES(${project},${id},${role},${user})`;
        }
        await database.client`INSERT INTO kabiro.ticket_conversation(id,project_id,ticket_id,created_by)
        VALUES(${shared},${project},${ticket},${user}),(${personal},${project},NULL,${user})`;

        rawMeta = await rawListener.listen("kabiro_read_invalidation", (p) => rawPayloads.push(p));
        const unsubs = [
          await subscribeSse(hub, user, (e) => userEvents.push(e)),
          await subscribeSse(hub, colleague, (e) => colleagueEvents.push(e)),
          await subscribeSse(hub, contributor, (e) => contributorEvents.push(e)),
        ];
        const clear = () => {
          userEvents.length = colleagueEvents.length = contributorEvents.length = 0;
        };
        const addMsg = (convId: string, body: string, payload: Record<string, unknown>) =>
          database.client.begin((tx) =>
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

        // Rolled-back writes must never emit notifications.
        await expect(
          database.client.begin(async (sql) => {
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
        expect(
          await waitForEvent(userEvents, (e) => e.scope === "ticket" && e.resourceId === ticket),
        ).toBeDefined();
        expect(await waitForEvent(userEvents, (e) => e.scope === "planning")).toBeDefined();
        clear();

        // Developer-only conversation entry reaches developers, never product-contributors.
        await addMsg(shared, "Developer-only technical source", { visibility: "developer" });
        expect(
          await waitForEvent(
            userEvents,
            (e) => e.scope === "conversation" && e.resourceId === ticket,
          ),
        ).toBeDefined();
        await Bun.sleep(100);
        expect(
          contributorEvents.filter((e) => e.scope === "conversation" && e.resourceId === ticket),
        ).toEqual([]);
        clear();

        // Personal conversation entry reaches only its creator, never colleagues.
        await addMsg(personal, "Private research prompt", {});
        expect(
          await waitForEvent(
            userEvents,
            (e) => e.scope === "conversation" && e.resourceId === project,
          ),
        ).toBeDefined();
        await Bun.sleep(100);
        expect(
          colleagueEvents.filter((e) => e.scope === "conversation" && e.resourceId === project),
        ).toEqual([]);
        clear();

        // Ticket follower override updates emit inbox + ticket invalidations.
        await inbox.follow(user, ticket, true);
        expect(await waitForEvent(userEvents, (e) => e.scope === "inbox")).toBeDefined();
        expect(
          await waitForEvent(userEvents, (e) => e.scope === "ticket" && e.resourceId === ticket),
        ).toBeDefined();
        clear();

        // Personal inbox receipt notifies only that user's inbox.
        await database.client.begin(async (tx) => {
          await tx`INSERT INTO kabiro.inbox_receipt(user_id,item_id,seen_event_id,archived) VALUES(${user},${`ticket:${ticket}`},'evt-1',false)`;
          await notifyUserInboxInvalidation(tx, user);
        });
        expect(await waitForEvent(userEvents, (e) => e.scope === "inbox")).toBeDefined();
        await Bun.sleep(100);
        expect(colleagueEvents.filter((e) => e.scope === "inbox")).toEqual([]);
        clear();

        // Agent turn admission emits conversation invalidation; lease-only renewal stays silent.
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
        expect(await waitForEvent(userEvents, (e) => e.scope === "conversation")).toBeDefined();
        clear();
        const claimed = await turns.claimPending(admitted.turn.id);
        expect(claimed?.ownerToken).toBeTruthy();
        await turns.renew(admitted.turn.id, claimed?.ownerToken ?? "");
        await Bun.sleep(100);
        expect(userEvents).toEqual([]);

        // Knowledge page edits emit SSE scope "knowledge" only (never "inbox").
        const pageId = uid();
        await database.client`INSERT INTO kabiro.knowledge_page
        (id,project_id,slug,title,current_body,generated_body,source_commit_sha,created_by)
        VALUES(${pageId},${project},'read-proof','Read Proof','Body','Body',${"a".repeat(40)},${user})`;
        await database.client.begin((tx) =>
          editKnowledgeIn(
            tx,
            pageId,
            { expectedVersion: 1, title: "Read Proof Updated", body: "Updated body" },
            user,
          ),
        );
        expect(await waitForEvent(userEvents, (e) => e.scope === "knowledge")).toBeDefined();
        await Bun.sleep(100);
        expect(userEvents.filter((e) => e.scope === "inbox")).toEqual([]);
        clear();

        await database.client`DELETE FROM kabiro.project WHERE id=${foreign}`;
        await Bun.sleep(100);
        expect(userEvents).toEqual([]);

        const joined = rawPayloads.join("\n");
        for (const secret of [
          "Private research prompt",
          "technical source",
          "Private provider input",
        ])
          expect(joined).not.toContain(secret);

        await database.client.begin(async (tx) => {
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
        await rawListener.end({ timeout: 1 }).catch(() => {});
        await hub.close();
      }
    }),
  60_000,
);

test(
  "bounded planning reads retain history search and subscribe to only the selected Wiki body",
  () =>
    withDb(2, async (database) => {
      const [active, removed, page, revision] = [uid(), uid(), uid(), uid()];
      const reference = "ffffff00-0000-4000-8000-000000000000";
      const leadingZero = "00000100-0000-4000-8000-000000000000";
      const { userId: user, projectId: project } = await seedProjectGraph(database.client, {
        userName: "Owned bounded proof",
        projectName: "Read proof",
        membership: { role: "developer", manageProject: false },
      });
      for (let index = 0; index < 53; index++)
        await database.client`INSERT INTO kabiro.ticket(id,project_id,title,state,created_by,updated_at)
        VALUES(${index === 0 ? reference : index === 1 ? leadingZero : uid()},${project},
        ${index === 0 ? "Old invoice history" : `Completed ${index}`},'done',${user},${new Date(index * 1000).toISOString()}::timestamptz)`;
      await database.client`INSERT INTO kabiro.ticket(id,project_id,title,created_by)
      VALUES(${active},${project},'Current invoice',${user}),(${removed},${project},'Removed invoice',${user})`;
      await database.client`UPDATE kabiro.ticket SET trashed_at=now(),trashed_by=${user} WHERE id=${removed}`;
      const planning = createPlanningService(database);
      const board = await planning.getProjectBoard(user, project, {
        activeLimit: 3,
        historyLimit: 3,
      });
      expect(board.activeTickets.map((row) => row.id)).toEqual([active]);
      expect(board.historyTickets).toHaveLength(3);
      expect(
        (await planning.listTrashTickets(user, project, 3)).tickets.map((row) => row.id),
      ).toEqual([removed]);
      for (const text of ["TCK-FFFFFF", "TCK-FFFF", "old invoice"])
        expect(
          (await planning.findTickets(user, project, text)).tickets.map((row) => row.id),
        ).toContain(reference);
      expect(
        (await planning.findTickets(user, project, "TCK-000001")).tickets.map((row) => row.id),
      ).toEqual([leadingZero]);
      expect((await planning.findTickets(user, project, "")).tickets).toHaveLength(51);
      const revisions = JSON.stringify([
        {
          id: revision,
          ordinal: 1,
          kind: "generated",
          title: "Invoice",
          body: "Selected page body",
          sourceCommitSha: "a".repeat(40),
          citations: [],
          generationId: null,
          createdBy: user,
          createdAt: new Date().toISOString(),
        },
      ]);
      await database.client`INSERT INTO kabiro.knowledge_page
      (id,project_id,slug,title,current_revision_id,current_body,generated_body,source_commit_sha,revisions,created_by)
      VALUES(${page},${project},'invoice','Invoice',${revision},'Selected page body','Selected page body',${"a".repeat(40)},${revisions}::jsonb,${user})`;
      const { pages: outline } = await planning.listKnowledgeOutline(user, project);
      expect(outline).toHaveLength(1);
      expect(outline[0]).not.toHaveProperty("currentBody");
      expect(outline[0]).not.toHaveProperty("currentRevision");
      expect(JSON.stringify(outline)).not.toContain("Selected page body");
      expect((await planning.getKnowledgePage(user, project, page))?.currentRevision?.body).toBe(
        "Selected page body",
      );
      await database.client`UPDATE kabiro.knowledge_page SET title='Revised invoice',version=version+1 WHERE id=${page}`;
      expect((await planning.listKnowledgeOutline(user, project)).pages[0]?.title).toBe(
        "Revised invoice",
      );
      await database.client`UPDATE kabiro.knowledge_page SET state='archived' WHERE id=${page}`;
      expect((await planning.listKnowledgeOutline(user, project)).pages).toEqual([]);
      expect(await planning.getKnowledgePage(user, project, page)).toBeNull();
    }),
  60_000,
);
