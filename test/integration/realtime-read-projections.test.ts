import { expect, test } from "bun:test";
import type { JsonObject } from "#domain/schema-primitives";
import { sql as expression } from "drizzle-orm";
import {
  mcpSourceInvalidationEvents,
  membershipInvalidationEvents,
  notifyInvalidation,
  notifyPersonalWorkspaceInvalidation,
  notifyRuntimeAttemptById,
  notifyUserInboxInvalidation,
  ticketInvalidationEvents,
} from "#db/invalidation";
import { appendConversationEntry } from "../../apps/kabiro/src/agents/conversations/store";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/turn-authority/api";
import { createPlanningService } from "../../apps/kabiro/src/planning/board/service";
import { createInboxService } from "../../apps/kabiro/src/planning/inbox/service";
import { editKnowledgeIn } from "../../apps/kabiro/src/planning/knowledge/page-operations";
import { createMembershipCommands } from "../../apps/kabiro/src/platform/access/service";
import {
  createReadInvalidationHub,
  type ReadInvalidationEvent,
  SYSTEM_SCOPE_PROJECT_ID,
} from "../../apps/kabiro/src/platform/server/invalidation-hub";
import {
  seedMember,
  seedProjectGraph,
  seedUser,
  sha,
  subscribeInvalidationSse,
  uid,
  waitForInvalidation,
  withOwnedResource,
  withTestDb,
} from "../fixtures/integration-helpers";
import { monitoringFixture } from "../fixtures/monitoring";

const waitScope = (
  events: ReadInvalidationEvent[],
  scope: ReadInvalidationEvent["scope"],
  opts: { pid?: string; resourceId?: string } = {},
) =>
  waitForInvalidation(
    events,
    (e) =>
      e.scope === scope &&
      (opts.pid === undefined || e.projectId === opts.pid) &&
      (opts.resourceId === undefined || e.resourceId === opts.resourceId),
  );
const expectScopes = async (
  events: ReadInvalidationEvent[],
  scopes: readonly ReadInvalidationEvent["scope"][],
  opts: { pid?: string; resourceId?: string } = {},
) => {
  for (const scope of scopes) expect(await waitScope(events, scope, opts)).toBeDefined();
};
const expectQuiet = async (check: () => unknown, clear?: () => void) => {
  await Bun.sleep(80);
  expect(check()).toEqual([]);
  clear?.();
};

test(
  "read invalidations are atomic, content-free, membership-scoped, and bounded planning reads retain history search",
  () =>
    withTestDb(
      async (db) => {
        const [hub, planning, inbox, turns] = [
          createReadInvalidationHub(db),
          createPlanningService(db),
          createInboxService(db),
          createAgentTurnStore(db),
        ];
        const [shared, personal] = [uid(), uid()];
        const [userEvents, colleagueEvents, contributorEvents]: [
          ReadInvalidationEvent[],
          ReadInvalidationEvent[],
          ReadInvalidationEvent[],
        ] = [[], [], []];
        const rawPayloads: string[] = [];
        let rawMeta: { unlisten(): Promise<void> } | undefined;
        try {
          const {
            userId: user,
            projectId: project,
            ticketId: ticket,
          } = await seedProjectGraph(db.client, {
            userName: "Read proof",
            projectName: "Read proof",
            membership: { role: "developer", manageProject: false },
            ticket: { title: "Read proof" },
          });
          if (!ticket) throw new Error("Ticket missing");
          const { projectId: foreign } = await seedProjectGraph(db.client, {
            existingUserId: user,
            projectName: "Foreign",
            membership: false,
          });
          const [colleague, contributor] = [
            await seedUser(db.client, { name: "Colleague" }),
            await seedUser(db.client, { name: "Contrib" }),
          ];
          await seedMember(db.client, project, colleague, { role: "developer", updatedBy: user });
          await seedMember(db.client, project, contributor, {
            role: "product-contributor",
            updatedBy: user,
          });
          await db.client`INSERT INTO kabiro.ticket_conversation(id,project_id,ticket_id,created_by) VALUES(${shared},${project},${ticket},${user}),(${personal},${project},NULL,${user})`;

          rawMeta = await db.client.listen("kabiro_read_invalidation", (p) => rawPayloads.push(p));
          const unsubs = await Promise.all(
            [
              [user, userEvents],
              [colleague, colleagueEvents],
              [contributor, contributorEvents],
            ].map(([id, buf]) =>
              subscribeInvalidationSse(hub, id as string, (e) =>
                (buf as ReadInvalidationEvent[]).push(e),
              ),
            ),
          );
          const clear = () => {
            userEvents.length = colleagueEvents.length = contributorEvents.length = 0;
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

          await expect(
            db.db.transaction(async (tx) => {
              await tx.execute(
                expression`UPDATE kabiro.ticket SET title='Rolled back' WHERE id=${ticket}`,
              );
              await notifyInvalidation(
                tx,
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
          await expectQuiet(() => userEvents);

          await planning.moveTicket(user, {
            projectId: project,
            ticketId: ticket,
            expectedVersion: 1,
            state: "backlog",
          });
          await expectScopes(userEvents, ["ticket"], { resourceId: ticket });
          await expectScopes(userEvents, ["planning"]);
          clear();

          await addMsg(shared, "Developer-only technical source", { visibility: "developer" });
          await expectScopes(userEvents, ["conversation"], { resourceId: ticket });
          await expectQuiet(
            () =>
              contributorEvents.filter(
                (e) => e.scope === "conversation" && e.resourceId === ticket,
              ),
            clear,
          );

          await addMsg(personal, "Private research prompt", {});
          await expectScopes(userEvents, ["conversation"], { resourceId: project });
          await expectQuiet(
            () =>
              colleagueEvents.filter((e) => e.scope === "conversation" && e.resourceId === project),
            clear,
          );

          await inbox.follow(user, ticket, true);
          await expectScopes(userEvents, ["inbox"]);
          await expectScopes(userEvents, ["ticket"], { resourceId: ticket });
          clear();

          await db.db.transaction(async (tx) => {
            await tx.execute(
              expression`INSERT INTO kabiro.inbox_item(id,user_id,item_key,kind,event_id,project_id,ticket_id,title,preview,target) VALUES(${uid()},${user},${`ticket:${ticket}`},'conversation','evt-1',${project},${ticket},'Update','','ticket')`,
            );
            await notifyUserInboxInvalidation(tx, user);
          });
          await expectScopes(userEvents, ["inbox"]);
          await expectQuiet(() => colleagueEvents.filter((e) => e.scope === "inbox"), clear);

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
          await expectScopes(userEvents, ["conversation"]);
          clear();
          expect(await turns.getPending(admitted.turn.id)).toBeTruthy();
          await expectQuiet(() => userEvents);

          const pageId = uid();
          await db.client`INSERT INTO kabiro.knowledge_page(id,project_id,slug,title,current_body,generated_body,source_commit_sha,created_by) VALUES(${pageId},${project},'read-proof','Read Proof','Body','Body',${sha("a")},${user})`;
          await db.db.transaction((tx) =>
            editKnowledgeIn(
              tx,
              pageId,
              { expectedVersion: 1, title: "Updated", body: "Updated body" },
              user,
            ),
          );
          await expectScopes(userEvents, ["knowledge"]);
          await expectQuiet(() => userEvents.filter((e) => e.scope === "inbox"), clear);

          await db.client`DELETE FROM kabiro.project WHERE id=${foreign}`;
          await expectQuiet(() => userEvents);

          const joined = rawPayloads.join("\n");
          for (const secret of [
            "Private research prompt",
            "technical source",
            "Private provider input",
          ])
            expect(joined).not.toContain(secret);

          await db.db.transaction(async (tx) => {
            await tx.execute(
              expression`DELETE FROM kabiro.project_membership WHERE project_id=${project} AND user_id=${user}`,
            );
            await notifyInvalidation(tx, membershipInvalidationEvents(project, user));
          });
          await Bun.sleep(100);
          clear();
          await planning.moveTicket(colleague, {
            projectId: project,
            ticketId: ticket,
            expectedVersion: 2,
            state: "ready",
          });
          await Bun.sleep(100);
          expect(userEvents).toEqual([]);
          for (const unsub of unsubs) unsub();

          // Bounded planning reads: history search, trash, and Wiki outline without bodies.
          const [active, removed, page, revision] = [uid(), uid(), uid(), uid()];
          const [reference, leadingZero] = [
            "ffffff00-0000-4000-8000-000000000000",
            "00000100-0000-4000-8000-000000000000",
          ];
          const { userId: bUser, projectId: bProj } = await seedProjectGraph(db.client, {
            userName: "Bounded",
            projectName: "Bounded",
            membership: { role: "developer", manageProject: false },
          });
          for (let i = 0; i < 53; i++)
            await db.client`INSERT INTO kabiro.ticket(id,project_id,title,state,created_by,updated_at) VALUES(${i === 0 ? reference : i === 1 ? leadingZero : uid()},${bProj},${i === 0 ? "Old invoice history" : `Completed ${i}`},'done',${bUser},${new Date(i * 1000).toISOString()}::timestamptz)`;
          await db.client`INSERT INTO kabiro.ticket(id,project_id,title,created_by) VALUES(${active},${bProj},'Current invoice',${bUser}),(${removed},${bProj},'Removed invoice',${bUser})`;
          await db.client`UPDATE kabiro.ticket SET trashed_at=now() WHERE id=${removed}`;
          const board = await planning.getProjectBoard(bUser, bProj, {
            activeLimit: 3,
            historyLimit: 3,
          });
          expect([
            board.activeTickets.map((r) => r.id),
            board.historyTickets.length,
            (await planning.listTrashTickets(bUser, bProj, 3)).tickets.map((r) => r.id),
            (await planning.findTickets(bUser, bProj, "TCK-000001")).tickets.map((r) => r.id),
            (await planning.findTickets(bUser, bProj, "")).tickets.length,
          ]).toEqual([[active], 3, [removed], [leadingZero], 51]);
          for (const text of ["TCK-FFFFFF", "TCK-FFFF", "old invoice"])
            expect(
              (await planning.findTickets(bUser, bProj, text)).tickets.map((r) => r.id),
            ).toContain(reference);

          await db.client`INSERT INTO kabiro.knowledge_page(id,project_id,slug,title,current_revision_id,current_body,generated_body,source_commit_sha,created_by) VALUES(${page},${bProj},'invoice','Invoice',${revision},'Selected page body','Selected page body',${sha("a")},${bUser})`;
          const { pages: outline } = await planning.listKnowledgeOutline(bUser, bProj);
          expect([
            outline.length,
            "currentBody" in (outline[0] ?? {}),
            "currentRevision" in (outline[0] ?? {}),
            JSON.stringify(outline).includes("Selected page body"),
            (await planning.getKnowledgePage(bUser, bProj, page))?.currentRevision?.body,
          ]).toEqual([1, false, false, false, "Selected page body"]);
          await db.client`UPDATE kabiro.knowledge_page SET title='Revised invoice',version=version+1 WHERE id=${page}`;
          expect((await planning.listKnowledgeOutline(bUser, bProj)).pages[0]?.title).toBe(
            "Revised invoice",
          );
          await db.client`UPDATE kabiro.knowledge_page SET state='archived' WHERE id=${page}`;
          expect([
            (await planning.listKnowledgeOutline(bUser, bProj)).pages,
            await planning.getKnowledgePage(bUser, bProj, page),
          ]).toEqual([[], null]);
        } finally {
          await rawMeta?.unlisten().catch(() => {});
          await hub.close();
        }
      },
      { maxConnections: 4 },
    ),
  60_000,
);

test(
  "SSE invalidations cover inputs, sources, personal-coding and membership changes without leaking secrets",
  () =>
    withOwnedResource(monitoringFixture, async (fixture) => {
      const { database, projectId } = fixture;
      const hub = createReadInvalidationHub(database);
      const rawPayloads: string[] = [];
      const unsubs: Array<() => void> = [];
      let rawMeta: { unlisten(): Promise<void> } | undefined;
      try {
        rawMeta = await database.client.listen("kabiro_read_invalidation", (p) =>
          rawPayloads.push(p),
        );
        const [outsiderId, sysAdminId] = [
          await seedUser(database.client, { name: "Outsider" }),
          await seedUser(database.client, { name: "SysAdmin", admin: true }),
        ];
        await seedMember(database.client, projectId, fixture.userId, {
          role: "developer",
          manageProject: true,
          updatedBy: fixture.userId,
        });
        const [memberEvents, outsiderEvents, adminEvents]: [
          ReadInvalidationEvent[],
          ReadInvalidationEvent[],
          ReadInvalidationEvent[],
        ] = [[], [], []];
        for (const [id, buf] of [
          [fixture.userId, memberEvents],
          [outsiderId, outsiderEvents],
          [sysAdminId, adminEvents],
        ] as const)
          unsubs.push(await subscribeInvalidationSse(hub, id, (e) => buf.push(e)));
        const clear = () => {
          memberEvents.length = outsiderEvents.length = adminEvents.length = 0;
        };

        await fixture.receive("owned-input-read");
        await expectScopes(memberEvents, ["inbox", "system", "inputs"], { pid: projectId });
        await expectQuiet(() => outsiderEvents, clear);

        const personalSource = await fixture.addSource("personal");
        await expectScopes(memberEvents, ["sources"], {
          pid: SYSTEM_SCOPE_PROJECT_ID,
          resourceId: SYSTEM_SCOPE_PROJECT_ID,
        });
        await expectQuiet(() => outsiderEvents.filter((e) => e.scope === "sources"), clear);
        await database.db.transaction(async (tx) => {
          await tx.execute(
            expression`UPDATE kabiro.library_item SET project_grants = jsonb_build_object(${projectId}::text, jsonb_build_object('grantedBy',${fixture.userId}::text,'grantedAt',now()::text)) WHERE id=${personalSource.id}`,
          );
          await notifyInvalidation(
            tx,
            mcpSourceInvalidationEvents({
              scope: "personal",
              ownerId: fixture.userId,
              grantedProjectIds: [projectId],
            }),
          );
        });
        await expectScopes(memberEvents, ["sources", "inputs"], {
          pid: projectId,
          resourceId: projectId,
        });
        clear();

        const [workspaceId, attemptId] = [uid(), uid()];
        await database.client`INSERT INTO kabiro.development_workspace(id,project_id,kind,owner_user_id,source_branch,source_revision,created_by) VALUES(${workspaceId},${projectId},'personal',${fixture.userId},'main',${sha("a")},${fixture.userId})`;
        await notifyPersonalWorkspaceInvalidation(database.db, { workspaceId });
        await expectScopes(memberEvents, ["personal-coding"], {
          pid: projectId,
          resourceId: workspaceId,
        });
        await database.client`INSERT INTO kabiro.runtime_attempt(id,project_id,workspace_id,generation,revision,state,created_by,atespace,actor_name) VALUES(${attemptId},${projectId},${workspaceId},1,${sha("a")},'starting',${fixture.userId},${`proj-${projectId.replaceAll("-", "")}`},${`runtime-${attemptId.replaceAll("-", "")}`})`;
        await notifyRuntimeAttemptById(database.db, attemptId);
        await expectScopes(memberEvents, ["lifecycle"], { pid: projectId });
        await expectQuiet(() => adminEvents.filter((e) => e.scope === "personal-coding"));

        const mgrId = uid();
        const mgrEmail = `${mgrId}@kabiro.test`;
        await seedUser(database.client, { id: mgrId, name: "Mgr", email: mgrEmail });
        await seedMember(database.client, projectId, mgrId, {
          role: "product-contributor",
          manageProject: true,
          updatedBy: fixture.userId,
        });
        const memberships = createMembershipCommands(database);
        clear();
        await memberships.change({
          projectID: projectId,
          actorID: fixture.userId,
          target: { email: mgrEmail, role: "product-contributor", manageProject: false },
        });
        await expectScopes(memberEvents, ["inbox", "system", "releases", "inputs", "sources"], {
          pid: projectId,
        });
        expect(
          rawPayloads.some((l) => {
            const p = JSON.parse(l) as { kind?: string; userId?: string };
            return p.kind === "auth" && p.userId === mgrId;
          }),
        ).toBe(true);
        expect((await fixture.controller.view(projectId, mgrId)).canManage).toBe(false);
        clear();
        await memberships.change({
          projectID: projectId,
          actorID: fixture.userId,
          target: { email: mgrEmail, role: "product-contributor", manageProject: false },
        });
        await expectQuiet(() => memberEvents);
        expect(rawPayloads.join("\n")).not.toContain("Invoice exception");
      } finally {
        for (const unsub of unsubs) unsub();
        await rawMeta?.unlisten().catch(() => {});
        await hub.close();
      }
    }),
  60_000,
);
