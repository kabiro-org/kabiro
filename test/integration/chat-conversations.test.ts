import { describe, expect, test } from "bun:test";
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
import { createSkillService } from "../../apps/kabiro/src/agents/skills/api";
import { createSkillController } from "../../apps/kabiro/src/agents/skills/controller";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/turn-authority/api";
import { createAccessController } from "../../apps/kabiro/src/platform/access/controller";
import type { KabiroServices } from "../../apps/kabiro/src/platform/server-functions/context";
import { buildModelID, fixture } from "../fixtures/change-agent-turns";
import { seedMember, seedUser, uid, withOwnedResource } from "../fixtures/integration-helpers";
import { createCompiledCaller } from "../fixtures/server-functions";
import { fixtureValue } from "../fixtures/value";

type Owned = Awaited<ReturnType<typeof fixture>>;

const withOwned = <T>(run: (owned: Owned) => Promise<T>) => withOwnedResource(() => fixture(), run);

const userEntry = (
  body: string,
  createdBy: string,
  mode: "plan" | "build",
  extra: { payload?: Record<string, unknown>; contextId?: string } = {},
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
  ...(extra.contextId ? { contextId: extra.contextId } : {}),
});

describe("chat conversation contexts", () => {
  test("fresh Coding retains history on the same Workspace and rejects old or unresolved execution targets", async () => {
    await withOwned(async (owned) => {
      const [conversationID, oldAsset] = [crypto.randomUUID(), crypto.randomUUID()];
      await owned.database
        .client`INSERT INTO kabiro.ticket_conversation(id,project_id,ticket_id,mode,created_by)
        VALUES(${conversationID},${owned.projectID},${owned.ticketID},'build',${owned.userID})`;
      await owned.database
        .client`INSERT INTO kabiro.attachment(id,project_id,owner_id,name,media_type,sha256,byte_length,reserved_bytes,state,text_content,completed_at)
        VALUES(${oldAsset},${owned.projectID},${owned.userID},'original.txt','text/plain',${"a".repeat(64)},1,1,'ready','Original conversation only',now())`;
      const oldFile = `Earlier conversation file: /api/attachments/${oldAsset}`;
      await owned.database.client.begin((sql) =>
        appendConversationEntry(sql, conversationID, userEntry(oldFile, owned.userID, "build")),
      );
      const snapshot = {
        messages: [
          {
            id: "old-assistant",
            role: "assistant",
            text: "Retained implementation history",
            at: 1,
          },
        ],
        admittedMessages: [],
        messagesAvailable: true,
        turn: null,
      };
      const rotate = createCodingContexts(owned.database);
      const commandID = crypto.randomUUID();
      const contextID = await rotate(owned.changeID, owned.userID, commandID, null, snapshot);
      expect(await rotate(owned.changeID, owned.userID, commandID, null, snapshot)).toBe(contextID);
      await expect(
        rotate(owned.changeID, owned.userID, commandID, contextID, snapshot),
      ).rejects.toThrow("different input");
      const [workspace] = await owned.database.client<{ count: number; attemptID: string }[]>`
        SELECT (SELECT count(*)::integer FROM kabiro.development_workspace WHERE change_id=${owned.changeID}) AS count,
          runtime_attempt_id AS "attemptID" FROM kabiro.change WHERE id=${owned.changeID}`;
      expect(workspace).toEqual({ count: 1, attemptID: owned.attemptID });

      const project = createProjectAgentController(owned.database);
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
      expect((await getView())?.contextId).toBe(contextID);

      const admission = createChangeAdmission(owned.database, buildModelID);
      await expect(
        admission.admit(owned.changeID, owned.userID, {
          kind: "change-prompt",
          commandId: crypto.randomUUID(),
          text: "Old draft",
        }),
      ).rejects.toThrow("active Coding conversation changed");
      const build = await admission.admit(owned.changeID, owned.userID, {
        kind: "change-prompt",
        commandId: crypto.randomUUID(),
        text: "Continue from retained source",
        contextId: contextID,
      });
      const intent = await admission.intent(build.turn.id);
      const [attachmentContexts] = await owned.database.client<{ count: number }[]>`
        SELECT count(*)::integer AS count FROM kabiro.agent_turn WHERE id=${build.turn.id} AND COALESCE(meta->'attachmentContexts', '{}'::jsonb) <> '{}'::jsonb`;
      expect(attachmentContexts?.count).toBe(0);
      expect(intent.bootstrap).toBe(true);
      expect(intent.sessionID).not.toBe(owned.sessionID);
      expect(build.turn.command.contextId).toBe(contextID);
      await expect(
        rotate(owned.changeID, owned.userID, crypto.randomUUID(), contextID, snapshot),
      ).rejects.toThrow("Finish Coding");

      const research = await project.newConversation(
        owned.projectID,
        owned.ticketID,
        owned.userID,
        crypto.randomUUID(),
      );
      const researchID = fixtureValue(research?.contextId, "research.contextId");
      const store = createAgentTurnStore(owned.database);
      const read = await store.admit(
        {
          kind: "project-message",
          commandId: crypto.randomUUID(),
          conversationId: conversationID,
          contextId: researchID,
          projectId: owned.projectID,
          ticketId: owned.ticketID,
          createdBy: owned.userID,
          text: "Read the Project Wiki while Coding continues",
        },
        { mode: "plan", conversationVersion: 1, modelId: "controlled-project-model" },
        async (sql, record) => {
          await appendConversationEntry(
            sql,
            conversationID,
            userEntry(
              record.command.kind === "project-message" ? record.command.text : "",
              owned.userID,
              "plan",
              {
                payload: { turnId: record.id, commandId: record.commandId },
                contextId: researchID,
              },
            ),
          );
        },
      );
      const owner = await store.claimPending(read.turn.id);
      if (!owner?.ownerToken) throw new Error("Owned read owner missing");
      expect(await store.validateExecution(owner.id, owner.ownerToken)).toBe(true);
      await owned.database.client.begin((sql) =>
        persistProjectOutput(sql, owner, {
          kind: "answer",
          message: "This separate conversation has no Coding authority.",
          citations: [],
        }),
      );
      expect((await getView(researchID))?.entries.map((e) => e.body)).toEqual([
        "Read the Project Wiki while Coding continues",
        "This separate conversation has no Coding authority.",
      ]);
      expect((await getView("original"))?.entries.map((e) => e.body)).toEqual([oldFile]);
      expect((await getView())?.contextId).toBe(contextID);
      expect(owned.requests()).toBe(0);
    });
  }, 30_000);

  test("personal Project conversations cannot be selected through another person's Project scope", async () => {
    await withOwned(async (owned) => {
      const other = await seedUser(owned.database.client, { name: "Other" });
      await seedMember(owned.database.client, owned.projectID, other, {
        updatedBy: owned.userID,
      });
      const project = createProjectAgentController(owned.database);
      const commandID = crypto.randomUUID();
      const personal = await project.newConversation(
        owned.projectID,
        undefined,
        owned.userID,
        commandID,
      );
      const personalID = fixtureValue(personal?.contextId, "personal.contextId");
      expect(
        (await project.newConversation(owned.projectID, undefined, owned.userID, commandID))
          ?.contextId,
      ).toBe(personalID);
      await project.newConversation(owned.projectID, undefined, other, crypto.randomUUID());
      await expect(project.get(owned.projectID, undefined, other, personalID)).rejects.toThrow(
        "Conversation not found",
      );
      expect(
        (await project.get(owned.projectID, undefined, other))?.contexts.some(
          (c) => c.id === personalID,
        ),
      ).toBe(false);
      expect(owned.requests()).toBe(0);
    });
  }, 30_000);

  test("the first Build creates its shared conversation before parallel research can be admitted", async () => {
    await withOwned(async (owned) => {
      const build = await createChangeAdmission(owned.database, buildModelID).admit(
        owned.changeID,
        owned.userID,
        {
          kind: "change-prompt",
          commandId: crypto.randomUUID(),
          text: "Keep Coding in this shared Workspace",
        },
      );
      expect(build.turn.command.conversationId).toBeString();
      const store = createAgentTurnStore(owned.database);
      const coding = await store.claimPending(build.turn.id);
      if (!coding?.ownerToken) throw new Error("Owned Coding lease missing");
      const context = await createProjectAgentController(owned.database).newConversation(
        owned.projectID,
        owned.ticketID,
        owned.userID,
        crypto.randomUUID(),
      );
      if (!context?.contextId) throw new Error("Owned research context missing");
      const read = await store.admit(
        {
          kind: "project-message",
          commandId: crypto.randomUUID(),
          conversationId: context.id,
          contextId: context.contextId,
          projectId: owned.projectID,
          ticketId: owned.ticketID,
          createdBy: owned.userID,
          text: "Read only Project information",
        },
        { mode: "plan", modelId: "owned-research-model", conversationVersion: 1 },
      );
      const research = await store.claimPending(read.turn.id);
      if (!research?.ownerToken) throw new Error("Owned research lease missing");
      for (let pass = 0; pass < 8; pass++)
        expect(
          await Promise.all([
            store.validateExecution(coding.id, coding.ownerToken),
            store.validateExecution(research.id, research.ownerToken),
          ]),
        ).toEqual([true, true]);
      expect(owned.requests()).toBe(0);
    });
  }, 30_000);

  test("adding conversations cannot invalidate an already admitted unversioned Coding turn", async () => {
    await withOwned(async (owned) => {
      const store = createAgentTurnStore(owned.database);
      const admitted = await store.admit(
        {
          kind: "change-prompt",
          commandId: crypto.randomUUID(),
          projectId: owned.projectID,
          ticketId: owned.ticketID,
          changeId: owned.changeID,
          conversationId: null,
          createdBy: owned.userID,
          text: "Retained original command",
        },
        {
          mode: "build",
          requirementRevisionId: owned.revisionID,
          modelId: buildModelID,
          conversationVersion: null,
        },
      );
      const owner = await store.claimPending(admitted.turn.id);
      if (!owner?.ownerToken) throw new Error("Owned retained lease missing");
      const project = createProjectAgentController(owned.database);
      const created = await project.newConversation(
        owned.projectID,
        owned.ticketID,
        owned.userID,
        crypto.randomUUID(),
      );
      expect(created?.contextId).toBeString();
      expect(await store.validateExecution(owner.id, owner.ownerToken)).toBe(true);
      expect((await store.get(owner.id))?.command.conversationId).toBeNull();
    });
  }, 30_000);

  test("conversation_space isolates project, system, and agents studio conversations per user", async () => {
    await withOwned(async (owned) => {
      const ensure = (space: "project" | "system" | "agents") =>
        owned.database.client.begin((tx) =>
          ensureConversationIn(tx, owned.projectID, undefined, owned.userID, space),
        );
      const [projectConv, systemConv, agentsConv] = await Promise.all([
        ensure("project"),
        ensure("system"),
        ensure("agents"),
      ]);
      expect(new Set([projectConv.id, systemConv.id, agentsConv.id]).size).toBe(3);
      expect([projectConv.space, systemConv.space, agentsConv.space]).toEqual([
        "project",
        "system",
        "agents",
      ]);

      await owned.database.client.begin(async (tx) => {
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
      const controller = createProjectAgentController(owned.database);
      const getSpace = (space: "project" | "system" | "agents") =>
        controller.get(owned.projectID, undefined, owned.userID, undefined, space);
      expect((await getSpace("project"))?.entries.map((e) => e.body)).toEqual([
        "Main project message",
      ]);
      const systemView = await getSpace("system");
      expect(systemView?.entries.map((e) => e.body)).toEqual(["Why is orders-api slow?"]);
      expect(systemView?.entries[0]?.payload["studioFocus"]).toMatchObject({
        studio: "system",
        label: "orders-api",
      });
      expect((await getSpace("agents"))?.entries).toEqual([]);
    });
  }, 30_000);
});

describe("chat skill invocations", () => {
  test("chat Skill discovery follows eligible guidance and freezes an existing Change's exact revisions", async () => {
    await withOwned(async (owned) => {
      const skills = createSkillController(owned.database);
      const callFn = await createCompiledCaller({
        origin: "http://kabiro.test",
        services: {
          skills: createSkillService(skills, createAccessController(owned.database)),
        } as KabiroServices,
        session: async () => ({ user: { id: owned.userID } }),
        maintenance: async () => false,
        requireFresh: async () => {},
      });
      const [revisionID, libraryID] = [crypto.randomUUID(), crypto.randomUUID()];
      const [admin] = await owned.database.client<{ id: string }[]>`
        SELECT id FROM auth."user" WHERE administrator_since IS NOT NULL LIMIT 1`;
      if (!admin) throw new Error("Owned Skill administrator missing");
      const setRoles = async (state: "enable" | "disable") => {
        for (const role of ["planning", "build"])
          await skills.chooseLibrary(
            {
              libraryId: libraryID,
              scope: "system",
              role,
              state,
            },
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
            description: "Review the approved interface.",
            roles: ["planning", "build"],
            instructions: "This exact private instruction body is never part of discovery.",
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
          description: "Review the approved interface.",
        },
      ]);
      expect(JSON.stringify(planned)).not.toContain("private instruction body");

      await createChangeAdmission(owned.database, buildModelID).admit(
        owned.changeID,
        owned.userID,
        {
          kind: "change-start",
          commandId: crypto.randomUUID(),
        },
      );
      await setRoles("disable");
      expect((await skills.invocations(owned.projectID, owned.userID, "planning")).skills).toEqual(
        [],
      );
      expect(
        (await skills.invocations(owned.projectID, owned.userID, "build", owned.changeID)).skills,
      ).toEqual(planned.skills);
      await expect(
        skills.invocations(owned.projectID, owned.userID, "build", crypto.randomUUID()),
      ).rejects.toThrow("Change not found");

      expect(await callFn("getSkillInvocations", [owned.projectID, "unknown"])).toMatchObject({
        ok: false,
        status: 400,
      });
      expect(
        await callFn("getSkillInvocations", [owned.projectID, "build", owned.changeID]),
      ).toEqual({
        ok: true,
        value: planned,
      });
    });
  }, 30_000);
});

describe("conversation persistence", () => {
  test(
    "PostgreSQL retains contexts, JSON-null archives, savepoints, serialized ordinals, and 10-archive cap",
    () =>
      withOwned(async (owned) => {
        const db = owned.database;
        const sql = db.client;
        const conv = await sql.begin((tx) =>
          ensureConversationIn(tx, owned.projectID, owned.ticketID, owned.userID),
        );
        expect(conv.mode).toBe("build");
        expect(
          await findConversation(db, owned.projectID, owned.ticketID, owned.userID),
        ).toMatchObject({
          id: conv.id,
        });

        // Context insertion, replay receipt, JSON-null archive, and savepoint rollback
        const [ctxA, cmdA, ctxB] = [uid(), uid(), uid()];
        await sql.begin(async (tx) => {
          await lockConversation(tx, conv.id);
          await insertContextIn(tx, {
            id: ctxA,
            conversationID: conv.id,
            commandID: cmdA,
            createdBy: owned.userID,
            kind: "research",
            mode: "plan",
            title: "First research",
          });
          await activateCodingContextIn(tx, conv.id, ctxA);
          await archiveContextIn(tx, conv.id, ctxA, { session: null, transcript: null });
          await expect(
            tx.savepoint(async (sp) => {
              await insertContextIn(sp, {
                id: ctxB,
                conversationID: conv.id,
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
        const listed = await sql.begin((tx) => contextsIn(tx, conv.id));
        expect(listed.map((c) => c.id)).toEqual([ctxA]);
        expect(
          await sql.begin((tx) =>
            contextCommandIn(tx, {
              conversationID: conv.id,
              commandID: cmdA,
              createdBy: owned.userID,
              kind: "research",
            }),
          ),
        ).toBe(ctxA);
        expect(await sql.begin((tx) => contextIn(tx, conv.id, ctxA))).toMatchObject({ id: ctxA });
        expect(
          (await sql.begin((tx) => contextTranscriptIn(tx, conv.id, ctxA)))?.transcript,
        ).toBeNull();

        // Concurrent entry writers serialize on Conversation lock with unique sequential ordinals
        await Promise.all(
          Array.from({ length: 6 }, (_, i) =>
            sql.begin((tx) =>
              appendConversationEntry(
                tx,
                conv.id,
                userEntry(`Concurrent ${i}`, owned.userID, "plan", { contextId: ctxA }),
              ),
            ),
          ),
        );
        const entries = await readConversationEntries(db, conv.id, ctxA);
        expect(entries.map((e) => e.ordinal)).toEqual([1, 2, 3, 4, 5, 6]);
        expect(await readConversation(db, conv.id, ctxA)).toMatchObject({ id: conv.id });

        // Archive cap retains at most 10 archived coding contexts while preserving unarchived research & active
        const ctxResearch = uid();
        const codingIds = Array.from({ length: 12 }, () => uid());
        await sql.begin(async (tx) => {
          await lockConversation(tx, conv.id);
          await insertContextIn(tx, {
            id: ctxResearch,
            conversationID: conv.id,
            commandID: uid(),
            createdBy: owned.userID,
            kind: "research",
            mode: "plan",
            title: "Retained research",
          });
          for (const [i, id] of codingIds.entries()) {
            await insertContextIn(tx, {
              id,
              conversationID: conv.id,
              commandID: uid(),
              createdBy: owned.userID,
              kind: "coding",
              mode: "build",
              changeID: owned.changeID,
              nativeSessionID: `ses_${i}`,
              title: `Coding ${i}`,
            });
            await activateCodingContextIn(tx, conv.id, id);
            if (i < 11)
              await archiveContextIn(tx, conv.id, id, {
                session: { id: `ses_${i}` },
                transcript: [{ summary: `Archived ${i}` }],
              });
          }
        });
        const after = await sql.begin((tx) => contextsIn(tx, conv.id));
        expect(after.some((c) => c.id === ctxResearch)).toBe(true);
        expect(after.some((c) => c.id === codingIds[11])).toBe(true);
        expect(after.filter((c) => c.kind === "coding").length).toBeLessThanOrEqual(11);
      }),
    30_000,
  );
});
