import { expect, test } from "bun:test";
import { claimAgentWriterIn } from "../../apps/kabiro/src/access/change-writer";
import { createChangeAdmission } from "../../apps/kabiro/src/agent/change-admission";
import { createCodingContexts } from "../../apps/kabiro/src/agent/conversation-contexts";
import { createAgentTurnStore } from "../../apps/kabiro/src/agent/turn-store";
import {
  appendConversationEntry,
  ensureConversationIn,
} from "../../apps/kabiro/src/conversations/store";
import { createProjectAgentController } from "../../apps/kabiro/src/project-agent/controller";
import { persistProjectOutput } from "../../apps/kabiro/src/project-agent/effects";
import { buildModelID, fixture } from "../fixtures/change-agent-turns";
import { fixtureValue } from "../fixtures/value";

test("fresh Coding retains history on the same Workspace and rejects old or unresolved execution targets", async () => {
  const owned = await fixture();
  try {
    const conversationID = crypto.randomUUID();
    await owned.database
      .client`INSERT INTO kabiro.ticket_conversation(id,project_id,ticket_id,mode,created_by)
      VALUES(${conversationID},${owned.projectID},${owned.ticketID},'build',${owned.userID})`;
    const oldAsset = crypto.randomUUID();
    await owned.database
      .client`INSERT INTO kabiro.attachment(id,project_id,owner_id,name,media_type,
      sha256,byte_length,reserved_bytes,state,text_content,completed_at)
      VALUES(${oldAsset},${owned.projectID},${owned.userID},'original.txt','text/plain',
        ${"a".repeat(64)},1,1,'ready','Original conversation only',now())`;
    const oldFile = `Earlier conversation file: /api/attachments/${oldAsset}`;
    await owned.database.client.begin((sql) =>
      appendConversationEntry(sql, conversationID, {
        kind: "user-message",
        actor: "user",
        mode: "build",
        body: oldFile,
        payload: {},
        citations: [],
        inReplyToEntryId: null,
        requirementRevisionId: null,
        createdBy: owned.userID,
      }),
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
    const active = await project.get(owned.projectID, owned.ticketID, owned.userID);
    expect(active && { ...active, entries: [...active.entries] }).toMatchObject({
      contextId: contextID,
      isActiveCoding: true,
      mode: "build",
      entries: [],
    });
    const original = await project.get(owned.projectID, owned.ticketID, owned.userID, "original");
    expect(original).toMatchObject({ isActiveCoding: false, codingHistory: snapshot });
    expect((await project.get(owned.projectID, owned.ticketID, owned.userID))?.contextId).toBe(
      contextID,
    );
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
      SELECT count(*)::integer AS count FROM kabiro.operation
      WHERE kind='attachment.turn_context' AND scope_type='agent_turn' AND scope_id=${build.turn.id}`;
    expect(attachmentContexts?.count).toBe(0);
    expect(intent.bootstrap).toBe(true);
    expect(intent.sessionID).not.toBe(owned.sessionID);
    expect(build.turn.command.contextId).toBe(contextID);
    await expect(
      rotate(owned.changeID, owned.userID, crypto.randomUUID(), contextID, snapshot),
    ).rejects.toThrow("Finish Coding");

    // Separate read-only conversations do not seize the shared Coding boundary.
    const research = await project.newConversation(
      owned.projectID,
      owned.ticketID,
      owned.userID,
      crypto.randomUUID(),
    );
    if (!research?.contextId) throw new Error("Owned research context missing");
    const store = createAgentTurnStore(owned.database);
    const read = await store.admit(
      {
        kind: "project-message",
        commandId: crypto.randomUUID(),
        conversationId: conversationID,
        contextId: research.contextId,
        projectId: owned.projectID,
        ticketId: owned.ticketID,
        createdBy: owned.userID,
        text: "Read the Project Wiki while Coding continues",
      },
      { mode: "plan", conversationVersion: 1, modelId: "controlled-project-model" },
      async (sql, record) => {
        await appendConversationEntry(sql, conversationID, {
          kind: "user-message",
          actor: "user",
          mode: "plan",
          body: record.command.kind === "project-message" ? record.command.text : "",
          payload: { turnId: record.id, commandId: record.commandId },
          contextId: fixtureValue(research.contextId, "research.contextId"),
          citations: [],
          inReplyToEntryId: null,
          requirementRevisionId: null,
          createdBy: owned.userID,
        });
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
    const readView = await project.get(
      owned.projectID,
      owned.ticketID,
      owned.userID,
      research.contextId,
    );
    expect(readView?.entries.map((entry) => entry.body)).toEqual([
      "Read the Project Wiki while Coding continues",
      "This separate conversation has no Coding authority.",
    ]);
    expect(
      (await project.get(owned.projectID, owned.ticketID, owned.userID, "original"))?.entries.map(
        (entry) => entry.body,
      ),
    ).toEqual([oldFile]);
    expect((await project.get(owned.projectID, owned.ticketID, owned.userID))?.contextId).toBe(
      contextID,
    );
    expect(owned.requests()).toBe(0);
  } finally {
    await owned.dispose();
  }
});

test("personal Project conversations cannot be selected through another person's Project scope", async () => {
  const owned = await fixture();
  const other = crypto.randomUUID();
  try {
    await owned.database.client`INSERT INTO auth."user"(id,name,email,email_verified)
      VALUES(${other},'Other',${`${other}@kabiro.local`},true)`;
    await owned.database
      .client`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by)
      VALUES(${owned.projectID},${other},'developer',${owned.userID})`;
    const project = createProjectAgentController(owned.database);
    const commandID = crypto.randomUUID();
    const personal = await project.newConversation(
      owned.projectID,
      undefined,
      owned.userID,
      commandID,
    );
    expect(
      (await project.newConversation(owned.projectID, undefined, owned.userID, commandID))
        ?.contextId,
    ).toBe(personal?.contextId);
    await project.newConversation(owned.projectID, undefined, other, crypto.randomUUID());
    await expect(
      project.get(
        owned.projectID,
        undefined,
        other,
        fixtureValue(fixtureValue(personal, "personal").contextId, "personal!.contextId"),
      ),
    ).rejects.toThrow("Conversation not found");
    expect(
      (await project.get(owned.projectID, undefined, other))?.contexts.some(
        (context) => context.id === personal?.contextId,
      ),
    ).toBe(false);
    expect(owned.requests()).toBe(0);
  } finally {
    await owned.dispose();
  }
});

test("the first Build creates its shared conversation before parallel research can be admitted", async () => {
  const owned = await fixture();
  try {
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
    await owned.writers.prepareAgent(owned.changeID, coding.id);
    const project = createProjectAgentController(owned.database);
    const context = await project.newConversation(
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
    expect((await owned.writers.status(owned.changeID, owned.userID)).actor?.kind).toBe("agent");
    expect(owned.requests()).toBe(0);
  } finally {
    await owned.dispose();
  }
});

test("adding conversations cannot invalidate an already admitted unversioned Coding turn", async () => {
  const owned = await fixture();
  try {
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
      (sql, record) => claimAgentWriterIn(sql, owned.changeID, record.id, owned.userID),
    );
    const owner = await store.claimPending(admitted.turn.id);
    if (!owner?.ownerToken) throw new Error("Owned retained lease missing");
    const project = createProjectAgentController(owned.database);
    await expect(
      project.newConversation(owned.projectID, owned.ticketID, owned.userID, crypto.randomUUID()),
    ).rejects.toThrow("must settle");
    expect(await store.validateExecution(owner.id, owner.ownerToken)).toBe(true);
    expect((await store.get(owner.id))?.command.conversationId).toBeNull();
    expect(await project.get(owned.projectID, owned.ticketID, owned.userID)).toBeNull();
  } finally {
    await owned.dispose();
  }
});

test("conversation_space isolates project, system, and agents studio conversations per user", async () => {
  const owned = await fixture();
  try {
    const projectConv = await owned.database.client.begin((tx) =>
      ensureConversationIn(tx, owned.projectID, undefined, owned.userID, "project"),
    );
    const systemConv = await owned.database.client.begin((tx) =>
      ensureConversationIn(tx, owned.projectID, undefined, owned.userID, "system"),
    );
    const agentsConv = await owned.database.client.begin((tx) =>
      ensureConversationIn(tx, owned.projectID, undefined, owned.userID, "agents"),
    );

    expect(new Set([projectConv.id, systemConv.id, agentsConv.id]).size).toBe(3);
    expect(projectConv.space).toBe("project");
    expect(systemConv.space).toBe("system");
    expect(agentsConv.space).toBe("agents");

    await owned.database.client.begin(async (tx) => {
      await appendConversationEntry(tx, projectConv.id, {
        kind: "user-message",
        actor: "user",
        mode: "plan",
        body: "Main project message",
        payload: {},
        citations: [],
        inReplyToEntryId: null,
        requirementRevisionId: null,
        createdBy: owned.userID,
      });
      await appendConversationEntry(tx, systemConv.id, {
        kind: "user-message",
        actor: "user",
        mode: "plan",
        body: "Why is orders-api slow?",
        payload: {
          studioFocus: {
            studio: "system",
            kind: "service",
            id: "service:orders-api",
            label: "orders-api",
          },
        },
        citations: [],
        inReplyToEntryId: null,
        requirementRevisionId: null,
        createdBy: owned.userID,
      });
    });

    const controller = createProjectAgentController(owned.database);
    const mainView = await controller.get(
      owned.projectID,
      undefined,
      owned.userID,
      undefined,
      "project",
    );
    const systemView = await controller.get(
      owned.projectID,
      undefined,
      owned.userID,
      undefined,
      "system",
    );
    const agentsView = await controller.get(
      owned.projectID,
      undefined,
      owned.userID,
      undefined,
      "agents",
    );

    expect(mainView?.entries.map((e) => e.body)).toEqual(["Main project message"]);
    expect(systemView?.entries.map((e) => e.body)).toEqual(["Why is orders-api slow?"]);
    expect(systemView?.entries[0]?.payload["studioFocus"]).toMatchObject({
      studio: "system",
      label: "orders-api",
    });
    expect(agentsView?.entries).toEqual([]);
  } finally {
    await owned.dispose();
  }
});
