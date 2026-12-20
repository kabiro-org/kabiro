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
  waitForInvalidation,
  withOwnedResource,
} from "../fixtures/integration-helpers";
import { monitoringFixture } from "../fixtures/monitoring";

const expectScopes = async (
  events: ReadInvalidationEvent[],
  scopes: readonly ReadInvalidationEvent["scope"][],
  opts: { pid?: string; resourceId?: string } = {},
) => {
  for (const scope of scopes)
    expect(
      await waitForInvalidation(
        events,
        (e) =>
          e.scope === scope &&
          (opts.pid === undefined || e.projectId === opts.pid) &&
          (opts.resourceId === undefined || e.resourceId === opts.resourceId),
      ),
    ).toBeDefined();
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
              requirementRevisionId: null,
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
          expectedVersion: 1,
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
        await expectScopes(userEvents, ["inbox", "system", "inputs"], { pid: project });
        clear();

        const pageId = uid();
        await db.client`INSERT INTO kabiro.knowledge_page(id,project_id,slug,title,current_body,generated_body,source_commit_sha,created_by) VALUES(${pageId},${project},'read-proof','Read Proof','Secret body','Secret body',${sha("a")},${user})`;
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
          (await planning.getKnowledgePage(user, project, pageId))?.currentRevision?.body,
        ]).toEqual([1, false, "Updated body"]);

        const [workspaceId, attemptId] = [uid(), uid()];
        await db.client`INSERT INTO kabiro.development_workspace(id,project_id,kind,owner_user_id,source_branch,source_revision,created_by) VALUES(${workspaceId},${project},'personal',${user},'main',${sha("a")},${user})`;
        await notifyPersonalWorkspaceInvalidation(db.db, { workspaceId });
        await expectScopes(userEvents, ["personal-coding"], {
          pid: project,
          resourceId: workspaceId,
        });
        await db.client`INSERT INTO kabiro.runtime_attempt(id,project_id,workspace_id,generation,revision,state,created_by,atespace,actor_name) VALUES(${attemptId},${project},${workspaceId},1,${sha("a")},'starting',${user},${`proj-${project.replaceAll("-", "")}`},${`runtime-${attemptId.replaceAll("-", "")}`})`;
        await notifyRuntimeAttemptById(db.db, attemptId);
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
          expectedVersion: 2,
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
