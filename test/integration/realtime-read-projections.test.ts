import { expect, test } from "bun:test";
import { sql as expression } from "drizzle-orm";
import {
  membershipInvalidationEvents,
  notifyInvalidation,
  notifyPersonalWorkspaceInvalidation,
  notifyRuntimeAttemptById,
  ticketInvalidationEvents,
} from "#db/invalidation";
import type { JsonObject } from "#domain/schema-primitives";
import { workspace, workspaceCodingSession } from "#db/schema";
import { createModelsController } from "../../apps/kabiro/src/agents/models/api";
import { createPersonalCoding } from "../../apps/kabiro/src/coding/workspace/personal-coding";
import { appendConversationEntry } from "../../apps/kabiro/src/agents/conversations/store";
import { createPlanningService } from "../../apps/kabiro/src/planning/board/service";
import { editKnowledgeIn } from "../../apps/kabiro/src/planning/knowledge/page-operations";
import {
  createReadInvalidationHub,
  type ReadInvalidationEvent,
} from "../../apps/kabiro/src/platform/server/invalidation-hub";
import {
  seedMember,
  seedTicket,
  seedUser,
  sha,
  subscribeInvalidationSse,
  uid,
  withOwnedResource,
  withTestDb,
  seedProjectGraph,
} from "../fixtures/integration-helpers";
import { monitoringFixture } from "../fixtures/monitoring";

test.each([0, 50, 51, 110])(
  "Personal Coding pages include every one of %i offline sessions",
  (count) =>
    withTestDb(async (database) => {
      const { projectId, userId } = await seedProjectGraph(database.client);
      const workspaceId = uid();
      await database.db.insert(workspace).values({
        id: workspaceId,
        projectId,
        kind: "personal",
        ownerUserId: userId,
        branch: "main",
        revision: sha("a"),
        atespace: "test",
        actorName: "offline",
        createdBy: userId,
      });
      if (count)
        await database.db.insert(workspaceCodingSession).values(
          Array.from({ length: count }, (_, index) => ({
            id: uid(),
            workspaceId,
            opencodeSessionId: `ses_${index}`,
            offlineTitle: `Session ${index}`,
          })),
        );
      const hub: Parameters<typeof createPersonalCoding>[1] = {
        connected: () => false,
        request: async () => {
          throw new Error("Offline workspace");
        },
        parentOperation: async () => {
          throw new Error("Offline workspace");
        },
      };
      const coding = createPersonalCoding(database, hub, createModelsController(database));
      try {
        let page = await coding.view(userId, workspaceId);
        expect(page.sessions).toHaveLength(Math.min(count, 50));
        expect(page.hasMoreSessions).toBe(count > 50);
        const selected = page.sessionId;
        const ids = page.sessions.map((session) => session.id);
        while (page.hasMoreSessions) {
          page = await coding.view(userId, workspaceId, {
            sessionId: selected ?? undefined,
            beforeUpdatedAt: page.olderSessionsCursor?.updatedAt,
            beforeId: page.olderSessionsCursor?.id,
          });
          expect(page.sessionId).toBe(selected);
          ids.push(
            ...page.sessions
              .filter((session) => session.id !== selected)
              .map((session) => session.id),
          );
        }
        expect(new Set(ids).size).toBe(count);
        expect(ids).toHaveLength(count);
      } finally {
        await coding.shutdown();
      }
    }),
);

const expectScopes = async (
  events: ReadInvalidationEvent[],
  scopes: readonly ReadInvalidationEvent["scope"][],
  opts: { pid?: string; resourceId?: string } = {},
) => {
  for (const scope of scopes) {
    let found: ReadInvalidationEvent | undefined;
    for (const deadline = Date.now() + 3_000; Date.now() < deadline; ) {
      found = events.find(
        (e) =>
          e.scope === scope &&
          (opts.pid === undefined || e.projectId === opts.pid) &&
          (opts.resourceId === undefined || e.resourceId === opts.resourceId),
      );
      if (found) break;
      await Bun.sleep(20);
    }
    expect(found).toBeDefined();
  }
};
const expectQuiet = async (check: () => unknown, clear?: () => void) => {
  await Bun.sleep(80);
  expect(check()).toEqual([]);
  clear?.();
};

test(
  "SSE read invalidations are atomic, content-free, visibility/membership-scoped, and planning reads omit Wiki bodies",
  () =>
    withOwnedResource(monitoringFixture, async (fixture) => {
      const { database: db, projectId: project, userId: user } = fixture;
      const [hub, planning] = [createReadInvalidationHub(db), createPlanningService(db)];
      const [userEvents, contribEvents, outsiderEvents]: [
        ReadInvalidationEvent[],
        ReadInvalidationEvent[],
        ReadInvalidationEvent[],
      ] = [[], [], []];
      const rawPayloads: string[] = [];
      const unsubs: Array<() => void> = [];
      let rawMeta: { unlisten(): Promise<void> } | undefined;
      try {
        await seedMember(db.client, project, user, {
          role: "developer",
          manageProject: true,
          updatedBy: user,
        });
        const [contrib, outsider] = [
          await seedUser(db.client, { name: "Contrib" }),
          await seedUser(db.client, { name: "Outsider" }),
        ];
        await seedMember(db.client, project, contrib, {
          role: "product-contributor",
          updatedBy: user,
        });
        const ticket = await seedTicket(db.client, project, user, { title: "Read proof" });
        const [shared, personal] = [uid(), uid()];
        await db.client`INSERT INTO kabiro.ticket_conversation(id,project_id,ticket_id,created_by) VALUES(${shared},${project},${ticket},${user}),(${personal},${project},NULL,${user})`;

        rawMeta = await db.client.listen("kabiro_read_invalidation", (p) => rawPayloads.push(p));
        for (const [id, buf] of [
          [user, userEvents],
          [contrib, contribEvents],
          [outsider, outsiderEvents],
        ] as const)
          unsubs.push(await subscribeInvalidationSse(hub, id, (e) => buf.push(e)));
        const clear = () => {
          userEvents.length = contribEvents.length = outsiderEvents.length = 0;
        };
        const addMsg = (convId: string, body: string, payload: JsonObject) =>
          db.db.transaction((tx) =>
            appendConversationEntry(tx, convId, {
              kind: "user-message",
              actor: "user",
              mode: "plan",
              body,
              payload,
              citations: [],
              inReplyToEntryId: null,
              createdBy: user,
            }),
          );

        // Rolled-back transaction emits zero invalidations.
        await expect(
          db.db.transaction(async (tx) => {
            await notifyInvalidation(
              tx,
              ticketInvalidationEvents({ projectId: project, ticketId: ticket, planning: true }),
            );
            throw new Error("rollback");
          }),
        ).rejects.toThrow("rollback");
        await expectQuiet(() => userEvents);

        await planning.moveTicket(user, {
          projectId: project,
          ticketId: ticket,
          state: "backlog",
        });
        await expectScopes(userEvents, ["ticket", "planning"]);
        await expectQuiet(() => outsiderEvents, clear);

        // Developer-only conversation hides from contributor; personal conversation hides from others.
        await addMsg(shared, "Developer-only technical source", { visibility: "developer" });
        await expectScopes(userEvents, ["conversation"], { resourceId: ticket });
        await expectQuiet(() => contribEvents.filter((e) => e.scope === "conversation"), clear);

        await addMsg(personal, "Private research prompt", {});
        await expectScopes(userEvents, ["conversation"], { resourceId: project });
        await expectQuiet(() => contribEvents.filter((e) => e.scope === "conversation"), clear);

        // Inputs, Wiki, and personal-coding invalidations route cleanly without leaking content.
        await fixture.receive("owned-input-read");
        await expectScopes(userEvents, ["system", "inputs"], { pid: project });
        clear();

        const pageId = uid();
        await db.client`INSERT INTO kabiro.knowledge_page(id,project_id,slug,title,current_body,created_by) VALUES(${pageId},${project},'read-proof','Read Proof','Secret body',${user})`;
        await db.db.transaction((tx) =>
          editKnowledgeIn(
            tx,
            pageId,
            { expectedVersion: 1, title: "Updated", body: "Updated body" },
            user,
          ),
        );
        await expectScopes(userEvents, ["knowledge"]);
        expect(rawPayloads.join("\n")).not.toContain("Private research prompt");

        const { pages: outline } = await planning.listKnowledgeOutline(user, project);
        expect([
          outline.length,
          JSON.stringify(outline).includes("Updated body"),
          (await planning.getKnowledgePage(user, project, pageId))?.body,
        ]).toEqual([1, false, "Updated body"]);

        const workspaceId = uid();
        await db.client`INSERT INTO kabiro.workspace(id,project_id,kind,owner_user_id,branch,revision,atespace,actor_name,created_by) VALUES(${workspaceId},${project},'personal',${user},'main',${sha("a")},${`proj-${project.replaceAll("-", "")}`},${`runtime-${workspaceId.replaceAll("-", "")}`},${user})`;
        await notifyPersonalWorkspaceInvalidation(db.db, { workspaceId });
        await expectScopes(userEvents, ["personal-coding"], {
          pid: project,
          resourceId: workspaceId,
        });
        await notifyRuntimeAttemptById(db.db, workspaceId);
        await expectScopes(userEvents, ["lifecycle"], { pid: project });

        // Revoked membership stops future SSE events.
        await db.db.transaction(async (tx) => {
          await tx.execute(
            expression`DELETE FROM kabiro.project_membership WHERE project_id=${project} AND user_id=${contrib}`,
          );
          await notifyInvalidation(tx, membershipInvalidationEvents(project, contrib));
        });
        await Bun.sleep(100);
        clear();
        await planning.moveTicket(user, {
          projectId: project,
          ticketId: ticket,
          state: "ready",
        });
        await expectQuiet(() => contribEvents);
      } finally {
        for (const unsub of unsubs) unsub();
        await rawMeta?.unlisten().catch(() => {});
        await hub.close();
      }
    }),
  60_000,
);
