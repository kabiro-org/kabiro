import { describe, expect, test } from "bun:test";
import type { JsonObject } from "#domain/schema-primitives";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { createCodingContexts } from "../../apps/kabiro/src/agents/agent/conversation-contexts";
import {
  activateCodingContextIn,
  appendConversationEntry,
  archiveContextIn,
  contextCommandIn,
  contextIn,
  contextsIn,
  contextTranscriptIn,
  ensureConversationIn,
  findConversation,
  insertContextIn,
  lockConversation,
  readConversation,
  readConversationEntries,
} from "../../apps/kabiro/src/agents/conversations/store";
import { createProjectAgentController } from "../../apps/kabiro/src/agents/orchestrator/controller";
import { persistProjectOutput } from "../../apps/kabiro/src/agents/orchestrator/turn-publication";
import { createSkillController } from "../../apps/kabiro/src/agents/skills/controller";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/turn-authority/api";
import type { KabiroServices } from "../../apps/kabiro/src/platform/server-functions/context";
import { buildModelID, fixture } from "../fixtures/change-agent-turns";
import {
  seedMember,
  seedTicket,
  seedUser,
  uid,
  withOwnedResource,
} from "../fixtures/integration-helpers";
import { createCompiledCaller } from "../fixtures/server-functions";
import { fixtureValue } from "../fixtures/value";

const userEntry = (
  body: string,
  createdBy: string,
  mode: "plan" | "build",
  extra: { payload?: JsonObject; contextId?: string } = {},
) => ({
  kind: "user-message" as const,
  actor: "user" as const,
  mode,
  body,
  payload: extra.payload ?? {},
  citations: [],
  inReplyToEntryId: null,
  requirementRevisionId: null,
  createdBy,
  ...(extra.contextId && { contextId: extra.contextId }),
});

describe("chat conversations", () => {
  test(
    "fresh Coding, research isolation, Skill discovery freeze, and PostgreSQL context persistence",
    () =>
      withOwnedResource(fixture, async (owned) => {
        const db = owned.database;
        const store = createAgentTurnStore(db);
        const project = createProjectAgentController(db);

        // 1. Adding conversations cannot invalidate an already admitted unversioned Coding turn.
        const unversioned = await store.admit(
          {
            kind: "change-prompt",
            commandId: uid(),
            projectId: owned.projectID,
            ticketId: owned.ticketID,
            changeId: owned.changeID,
            conversationId: null,
            createdBy: owned.userID,
            text: "Retained",
          },
          {
            mode: "build",
            requirementRevisionId: owned.revisionID,
            modelId: buildModelID,
            conversationVersion: null,
          },
        );
        const unvOwner = fixtureValue(await store.getPending(unversioned.turn.id), "unversioned");
        expect(
          (await project.newConversation(owned.projectID, owned.ticketID, owned.userID, uid()))
            ?.contextId,
        ).toBeString();
        expect([
          await store.validateExecution(unvOwner.id),
          (await store.get(unvOwner.id))?.command.conversationId,
        ]).toEqual([true, null]);
        await db.client`DELETE FROM kabiro.agent_turn WHERE id=${unvOwner.id}`;

        // 2. Chat Skill discovery freezes Change revisions.
        const skills = createSkillController(db);
        const callFn = await createCompiledCaller({
          origin: "http://kabiro.test",
          services: { skills } as KabiroServices,
          session: async () => ({ user: { id: owned.userID } }),
          maintenance: async () => false,
        });
        const [revisionID, libraryID] = [uid(), uid()];
        const [admin] = await db.client<
          { id: string }[]
        >`SELECT id FROM auth."user" WHERE administrator_since IS NOT NULL LIMIT 1`;
        if (!admin) throw new Error("Admin missing");
        const setRoles = async (state: "enable" | "disable") => {
          for (const role of ["planning", "build"])
            await skills.chooseLibrary(
              { libraryId: libraryID, scope: "system", role, state },
              admin.id,
            );
        };
        await skills.library.save(
          {
            libraryId: libraryID,
            scope: "system",
            revisionId: revisionID,
            expectedRevision: 0,
            content: {
              key: "owned-chat-review",
              name: "Owned chat review",
              description: "Review interface.",
              roles: ["planning", "build"],
              instructions: "Private body.",
              references: [],
              manualOnly: true,
            },
          },
          admin.id,
        );
        await setRoles("enable");
        const planned = await skills.invocations(owned.projectID, owned.userID, "planning");
        expect(planned.skills).toEqual([
          {
            id: revisionID,
            key: "owned-chat-review",
            name: "Owned chat review",
            description: "Review interface.",
          },
        ]);
        expect(JSON.stringify(planned)).not.toContain("Private body");

        const admission = createChangeAdmission(db, buildModelID);
        const firstBuild = await admission.admit(owned.changeID, owned.userID, {
          kind: "change-start",
          commandId: uid(),
        });
        await setRoles("disable");
        expect([
          (await skills.invocations(owned.projectID, owned.userID, "planning")).skills,
          (await skills.invocations(owned.projectID, owned.userID, "build", owned.changeID)).skills,
        ]).toEqual([[], planned.skills]);
        await expect(
          skills.invocations(owned.projectID, owned.userID, "build", uid()),
        ).rejects.toThrow("Change not found");
        expect(
          await callFn("getSkillInvocations", { projectId: owned.projectID, role: "unknown" }),
        ).toMatchObject({ ok: false, status: 400 });
        expect(
          await callFn("getSkillInvocations", {
            projectId: owned.projectID,
            role: "build",
            changeId: owned.changeID,
          }),
        ).toEqual({ ok: true, value: planned });
        await db.client`DELETE FROM kabiro.agent_turn WHERE id=${firstBuild.turn.id}`;

        // 3. Fresh Coding rotates context on the same Workspace, rejects stale targets, and allows parallel research.
        const conv = await db.db.transaction((tx) =>
          ensureConversationIn(tx, owned.projectID, owned.ticketID, owned.userID),
        );
        await db.client`UPDATE kabiro.ticket_conversation SET mode='build' WHERE id=${conv.id}`;
        const oldAsset = uid();
        await db.client`INSERT INTO kabiro.attachment(id,project_id,owner_id,name,media_type,sha256,byte_length,state,text_content)
        VALUES(${oldAsset},${owned.projectID},${owned.userID},'original.txt','text/plain',${"a".repeat(64)},1,'ready','Original only')`;
        const oldFile = `Earlier conversation file: /api/attachments/${oldAsset}`;
        await db.db.transaction((tx) =>
          appendConversationEntry(tx, conv.id, userEntry(oldFile, owned.userID, "build")),
        );

        const snapshot = {
          messages: [{ id: "old-assistant", role: "assistant", text: "Retained history", at: 1 }],
          admittedMessages: [],
          messagesAvailable: true,
          turn: null,
        };
        const rotate = createCodingContexts(db);
        const rotCmd = uid();
        const contextID = await rotate(owned.changeID, owned.userID, rotCmd, null, snapshot);
        expect(await rotate(owned.changeID, owned.userID, rotCmd, null, snapshot)).toBe(contextID);
        await expect(
          rotate(owned.changeID, owned.userID, rotCmd, contextID, snapshot),
        ).rejects.toThrow("different input");
        expect(
          (
            await db.client`SELECT (SELECT count(*)::int FROM kabiro.development_workspace WHERE change_id=${owned.changeID}) AS count, runtime_attempt_id AS "attemptID" FROM kabiro.change WHERE id=${owned.changeID}`
          )[0],
        ).toEqual({ count: 1, attemptID: owned.attemptID });

        const getView = (ctx?: string) =>
          project.get(owned.projectID, owned.ticketID, owned.userID, ctx);
        const active = await getView();
        expect(active && { ...active, entries: [...active.entries] }).toMatchObject({
          contextId: contextID,
          isActiveCoding: true,
          mode: "build",
          entries: [],
        });
        expect(await getView("original")).toMatchObject({
          isActiveCoding: false,
          codingHistory: snapshot,
        });

        await expect(
          admission.admit(owned.changeID, owned.userID, {
            kind: "change-prompt",
            commandId: uid(),
            text: "Old draft",
          }),
        ).rejects.toThrow("active Coding conversation changed");
        const build = await admission.admit(owned.changeID, owned.userID, {
          kind: "change-prompt",
          commandId: uid(),
          text: "Continue",
          contextId: contextID,
        });
        const intent = await admission.intent(build.turn.id);
        expect([
          (
            await db.client<
              { count: number }[]
            >`SELECT count(*)::int AS count FROM kabiro.agent_turn WHERE id=${build.turn.id} AND COALESCE(meta->'attachmentContexts','{}'::jsonb)<>'{}'::jsonb`
          )[0]?.count,
          intent.bootstrap,
          intent.sessionID !== owned.sessionID,
          build.turn.command.contextId,
        ]).toEqual([0, true, true, contextID]);
        await expect(
          rotate(owned.changeID, owned.userID, uid(), contextID, snapshot),
        ).rejects.toThrow("Finish Coding");

        const researchID = fixtureValue(
          (await project.newConversation(owned.projectID, owned.ticketID, owned.userID, uid()))
            ?.contextId,
          "research",
        );
        const read = await store.admit(
          {
            kind: "project-message",
            commandId: uid(),
            conversationId: conv.id,
            contextId: researchID,
            projectId: owned.projectID,
            ticketId: owned.ticketID,
            createdBy: owned.userID,
            text: "Read Wiki",
          },
          { mode: "plan", conversationVersion: 1, modelId: "controlled-project-model" },
          async (sql, rec) => {
            await appendConversationEntry(
              sql,
              conv.id,
              userEntry(
                rec.command.kind === "project-message" ? rec.command.text : "",
                owned.userID,
                "plan",
                { payload: { turnId: rec.id, commandId: rec.commandId }, contextId: researchID },
              ),
            );
          },
        );
        const [codingOwner, readOwner] = [
          fixtureValue(await store.getPending(build.turn.id), "coding"),
          fixtureValue(await store.getPending(read.turn.id), "read"),
        ];
        expect(
          await Promise.all([
            store.validateExecution(codingOwner.id),
            store.validateExecution(readOwner.id),
          ]),
        ).toEqual([true, true]);
        await db.db.transaction((tx) =>
          persistProjectOutput(tx, readOwner, {
            kind: "answer",
            message: "No Coding authority.",
            citations: [],
          }),
        );
        expect([
          (await getView(researchID))?.entries.map((e) => e.body),
          (await getView("original"))?.entries.map((e) => e.body),
          (await getView())?.contextId,
        ]).toEqual([["Read Wiki", "No Coding authority."], [oldFile], contextID]);

        // 4. Personal Project conversations isolate across users & conversation_space isolates project vs system.
        const other = await seedUser(db.client, { name: "Other" });
        await seedMember(db.client, owned.projectID, other, { updatedBy: owned.userID });
        const cmdID = uid();
        const personalID = fixtureValue(
          (await project.newConversation(owned.projectID, undefined, owned.userID, cmdID))
            ?.contextId,
          "personal",
        );
        expect(
          (await project.newConversation(owned.projectID, undefined, owned.userID, cmdID))
            ?.contextId,
        ).toBe(personalID);
        await project.newConversation(owned.projectID, undefined, other, uid());
        await expect(project.get(owned.projectID, undefined, other, personalID)).rejects.toThrow(
          "Conversation not found",
        );
        expect(
          (await project.get(owned.projectID, undefined, other))?.contexts.some(
            (c) => c.id === personalID,
          ),
        ).toBe(false);

        const ensureSpace = (space: "project" | "system") =>
          db.db.transaction((tx) =>
            ensureConversationIn(tx, owned.projectID, undefined, owned.userID, space),
          );
        const [projectConv, systemConv] = await Promise.all([
          ensureSpace("project"),
          ensureSpace("system"),
        ]);
        expect([projectConv.id !== systemConv.id, projectConv.space, systemConv.space]).toEqual([
          true,
          "project",
          "system",
        ]);
        await db.db.transaction(async (tx) => {
          await appendConversationEntry(
            tx,
            projectConv.id,
            userEntry("Main project message", owned.userID, "plan"),
          );
          await appendConversationEntry(
            tx,
            systemConv.id,
            userEntry("Why is orders-api slow?", owned.userID, "plan", {
              payload: {
                studioFocus: {
                  studio: "system",
                  kind: "service",
                  id: "service:orders-api",
                  label: "orders-api",
                },
              },
            }),
          );
        });
        const sysView = await project.get(
          owned.projectID,
          undefined,
          owned.userID,
          undefined,
          "system",
        );
        expect([
          (
            await project.get(owned.projectID, undefined, owned.userID, undefined, "project")
          )?.entries.map((e) => e.body),
          sysView?.entries.map((e) => e.body),
          owned.requests(),
        ]).toEqual([["Main project message"], ["Why is orders-api slow?"], 0]);
        expect(sysView?.entries[0]?.payload["studioFocus"]).toMatchObject({
          studio: "system",
          label: "orders-api",
        });

        // 5. PostgreSQL contexts, JSON-null archives, savepoints, serialized ordinals, and 10-archive cap.
        const pgTicket = await seedTicket(db.client, owned.projectID, owned.userID, {
          title: "PG contexts",
        });
        const pgConv = await db.db.transaction((tx) =>
          ensureConversationIn(tx, owned.projectID, pgTicket, owned.userID),
        );
        expect((await findConversation(db, owned.projectID, pgTicket, owned.userID))?.id).toBe(
          pgConv.id,
        );
        const [ctxA, cmdA] = [uid(), uid()];
        await db.db.transaction(async (tx) => {
          await lockConversation(tx, pgConv.id);
          await insertContextIn(tx, {
            id: ctxA,
            conversationID: pgConv.id,
            commandID: cmdA,
            createdBy: owned.userID,
            kind: "research",
            mode: "plan",
            title: "First",
          });
          await activateCodingContextIn(tx, pgConv.id, ctxA);
          await archiveContextIn(tx, pgConv.id, ctxA, { session: null, transcript: null });
          await expect(
            tx.transaction(async (sp) => {
              await insertContextIn(sp, {
                id: uid(),
                conversationID: pgConv.id,
                commandID: uid(),
                createdBy: owned.userID,
                kind: "research",
                mode: "plan",
                title: "Rolled back",
              });
              throw new Error("savepoint-rollback");
            }),
          ).rejects.toThrow("savepoint-rollback");
        });
        expect([
          (await db.db.transaction((tx) => contextsIn(tx, pgConv.id))).map((c) => c.id),
          await db.db.transaction((tx) =>
            contextCommandIn(tx, {
              conversationID: pgConv.id,
              commandID: cmdA,
              createdBy: owned.userID,
              kind: "research",
            }),
          ),
          await db.db.transaction((tx) => contextTranscriptIn(tx, pgConv.id, ctxA)),
          (
            await db.client`SELECT (archived_session IS NULL OR archived_session = 'null'::jsonb) AS "sessionNull", (transcript IS NULL OR transcript = 'null'::jsonb) AS "transcriptNull" FROM kabiro.conversation_context WHERE id=${ctxA}`
          )[0],
        ]).toEqual([[ctxA], ctxA, undefined, { sessionNull: true, transcriptNull: true }]);
        expect(await db.db.transaction((tx) => contextIn(tx, pgConv.id, ctxA))).toMatchObject({
          id: ctxA,
        });

        await Promise.all(
          Array.from({ length: 6 }, (_, i) =>
            db.db.transaction((tx) =>
              appendConversationEntry(
                tx,
                pgConv.id,
                userEntry(`Concurrent ${i}`, owned.userID, "plan", { contextId: ctxA }),
              ),
            ),
          ),
        );
        expect((await readConversationEntries(db, pgConv.id, ctxA)).map((e) => e.ordinal)).toEqual([
          1, 2, 3, 4, 5, 6,
        ]);
        expect(await readConversation(db, pgConv.id, ctxA)).toMatchObject({ id: pgConv.id });

        const ctxResearch = uid();
        const codingIds = Array.from({ length: 12 }, uid);
        await db.db.transaction(async (tx) => {
          await lockConversation(tx, pgConv.id);
          await insertContextIn(tx, {
            id: ctxResearch,
            conversationID: pgConv.id,
            commandID: uid(),
            createdBy: owned.userID,
            kind: "research",
            mode: "plan",
            title: "Retained",
          });
          for (const [i, id] of codingIds.entries()) {
            await insertContextIn(tx, {
              id,
              conversationID: pgConv.id,
              commandID: uid(),
              createdBy: owned.userID,
              kind: "coding",
              mode: "build",
              changeID: owned.changeID,
              nativeSessionID: `ses_${i}`,
              title: `Coding ${i}`,
            });
            await activateCodingContextIn(tx, pgConv.id, id);
            if (i < 11)
              await archiveContextIn(tx, pgConv.id, id, {
                session: { id: `ses_${i}` },
                transcript: [{ summary: `Archived ${i}` }],
              });
          }
        });
        const after = await db.db.transaction((tx) => contextsIn(tx, pgConv.id));
        expect([
          after.some((c) => c.id === ctxResearch),
          after.some((c) => c.id === codingIds[11]),
          after.filter((c) => c.kind === "coding").length <= 11,
        ]).toEqual([true, true, true]);
      }),
    30_000,
  );
});
