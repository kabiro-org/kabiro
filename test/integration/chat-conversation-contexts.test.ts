import { expect, test } from "bun:test";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { createCodingContexts } from "../../apps/kabiro/src/agents/agent/conversation-contexts";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/agent/turn-store";
import {
  appendConversationEntry,
  ensureConversationIn,
} from "../../apps/kabiro/src/agents/conversations/store";
import { createProjectAgentController } from "../../apps/kabiro/src/agents/orchestrator/controller";
import { persistProjectOutput } from "../../apps/kabiro/src/agents/orchestrator/turn-publication";
import { claimAgentWriterIn } from "../../apps/kabiro/src/platform/access/change-writer";
import { buildModelID, fixture } from "../fixtures/change-agent-turns";
import { fixtureValue } from "../fixtures/value";

const uid = () => crypto.randomUUID();
type Owned = Awaited<ReturnType<typeof fixture>>;

async function withOwned<T>(run: (owned: Owned) => Promise<T>) {
  const owned = await fixture();
  try {
    return await run(owned);
  } finally {
    await owned.dispose();
  }
}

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

test("fresh Coding retains history on the same Workspace and rejects old or unresolved execution targets", async () => {
  await withOwned(async (owned) => {
    const conversationID = uid(),
      oldAsset = uid();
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
        { id: "old-assistant", role: "assistant", text: "Retained implementation history", at: 1 },
      ],
      admittedMessages: [],
      messagesAvailable: true,
      turn: null,
    };
    const rotate = createCodingContexts(owned.database);
    const commandID = uid();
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
        commandId: uid(),
        text: "Old draft",
      }),
    ).rejects.toThrow("active Coding conversation changed");
    const build = await admission.admit(owned.changeID, owned.userID, {
      kind: "change-prompt",
      commandId: uid(),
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
    await expect(rotate(owned.changeID, owned.userID, uid(), contextID, snapshot)).rejects.toThrow(
      "Finish Coding",
    );

    const research = await project.newConversation(
      owned.projectID,
      owned.ticketID,
      owned.userID,
      uid(),
    );
    const researchID = fixtureValue(research?.contextId, "research.contextId");
    const store = createAgentTurnStore(owned.database);
    const read = await store.admit(
      {
        kind: "project-message",
        commandId: uid(),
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
});

test("personal Project conversations cannot be selected through another person's Project scope", async () => {
  await withOwned(async (owned) => {
    const other = uid();
    await owned.database
      .client`INSERT INTO auth."user"(id,name,email,email_verified) VALUES(${other},'Other',${`${other}@kabiro.local`},true)`;
    await owned.database
      .client`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by) VALUES(${owned.projectID},${other},'developer',${owned.userID})`;
    const project = createProjectAgentController(owned.database);
    const commandID = uid();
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
    await project.newConversation(owned.projectID, undefined, other, uid());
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
});

test("the first Build creates its shared conversation before parallel research can be admitted", async () => {
  await withOwned(async (owned) => {
    const build = await createChangeAdmission(owned.database, buildModelID).admit(
      owned.changeID,
      owned.userID,
      {
        kind: "change-prompt",
        commandId: uid(),
        text: "Keep Coding in this shared Workspace",
      },
    );
    expect(build.turn.command.conversationId).toBeString();
    const store = createAgentTurnStore(owned.database);
    const coding = await store.claimPending(build.turn.id);
    if (!coding?.ownerToken) throw new Error("Owned Coding lease missing");
    await owned.writers.prepareAgent(owned.changeID, coding.id);
    const context = await createProjectAgentController(owned.database).newConversation(
      owned.projectID,
      owned.ticketID,
      owned.userID,
      uid(),
    );
    if (!context?.contextId) throw new Error("Owned research context missing");
    const read = await store.admit(
      {
        kind: "project-message",
        commandId: uid(),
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
    expect((await owned.writers.status(owned.changeID, owned.userID)).actor?.kind).toBe("agent");
    expect(owned.requests()).toBe(0);
  });
});

test("adding conversations cannot invalidate an already admitted unversioned Coding turn", async () => {
  await withOwned(async (owned) => {
    const store = createAgentTurnStore(owned.database);
    const admitted = await store.admit(
      {
        kind: "change-prompt",
        commandId: uid(),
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
      (sql, record) => claimAgentWriterIn(sql, owned.changeID, record.id, owned.userID),
    );
    const owner = await store.claimPending(admitted.turn.id);
    if (!owner?.ownerToken) throw new Error("Owned retained lease missing");
    const project = createProjectAgentController(owned.database);
    await expect(
      project.newConversation(owned.projectID, owned.ticketID, owned.userID, uid()),
    ).rejects.toThrow("must settle");
    expect(await store.validateExecution(owner.id, owner.ownerToken)).toBe(true);
    expect((await store.get(owner.id))?.command.conversationId).toBeNull();
    expect(await project.get(owned.projectID, owned.ticketID, owned.userID)).toBeNull();
  });
});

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
});
