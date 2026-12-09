import { expect, test } from "bun:test";
import type { AgentTurnRecord } from "../../apps/kabiro/src/agents/agent/turn-record";
import { appendConversationEntry } from "../../apps/kabiro/src/agents/conversations/store";
import {
  admittedProjectContext,
  admittedTicketContext,
} from "../../apps/kabiro/src/agents/orchestrator/ticket-context";
import { persistProjectOutput } from "../../apps/kabiro/src/agents/orchestrator/turn-publication";
import { createTicketDocumentController } from "../../apps/kabiro/src/coding/change/document";
import { fixture } from "../fixtures/change-agent-turns";
import { kabiroProcess } from "../fixtures/kabiro-process";

const uid = () => crypto.randomUUID();

async function withReqDb<T>(
  run: (ctx: {
    db: ReturnType<Awaited<ReturnType<typeof kabiroProcess>>["connect"]>;
    owned: Awaited<ReturnType<typeof fixture>>;
    documents: ReturnType<typeof createTicketDocumentController>;
  }) => Promise<T>,
) {
  const host = await kabiroProcess();
  const db = host.connect();
  try {
    const owned = await fixture(undefined, undefined, db);
    return await run({ db, owned, documents: createTicketDocumentController(db) });
  } finally {
    await db.client.end();
    await host.dispose();
  }
}

test("Requirements output stages a proposal; confirmation is atomic, exact and retry-safe", async () => {
  await withReqDb(async ({ db, owned, documents }) => {
    const actorTemplatePath = "ops/native/project-actor.json";
    await db.client`UPDATE kabiro.project SET actor_template_path=${actorTemplatePath} WHERE id=${owned.projectID}`;
    const ticketID = uid(),
      conversationID = uid(),
      commandID = uid();
    await db.client`INSERT INTO kabiro.ticket(id,project_id,title,description,state,created_by)
      VALUES (${ticketID},${owned.projectID},'Original title','Human intent','ready',${owned.userID})`;
    await db.client`INSERT INTO kabiro.ticket_conversation(id,project_id,ticket_id,mode,created_by)
      VALUES (${conversationID},${owned.projectID},${ticketID},'plan',${owned.userID})`;
    const turn: AgentTurnRecord = {
      id: uid(),
      commandId: commandID,
      state: "running",
      ownerToken: null,
      ownerExpiresAt: null,
      outcomeSummary: null,
      command: {
        kind: "project-message",
        commandId: commandID,
        conversationId: conversationID,
        projectId: owned.projectID,
        ticketId: ticketID,
        createdBy: owned.userID,
        text: "Elaborate this Ticket",
        intent: "requirements-interview",
      },
      authority: {
        mode: "plan",
        modelId: "owned-model",
        conversationVersion: 1,
        skillRevisionIds: [],
        requiredSkillRevisionIds: [],
      },
    };
    const output = {
      kind: "requirement" as const,
      message: "Requirements are ready for confirmation.",
      ticket: {
        title: "Clear intended outcome",
        description: "Readable for product and developers",
      },
      requirement: {
        summary: "A specific outcome",
        acceptanceCriteria: ["A user can observe the outcome"],
        nonGoals: [],
      },
      citations: [],
    };
    await db.client.begin(async (sql) => {
      const ticketContext = await admittedTicketContext(sql, owned.projectID, ticketID);
      expect(ticketContext).toMatchObject({
        documentId: null,
        revisionId: null,
        requirement: null,
        implementationAdmitted: false,
      });
      expect(await admittedProjectContext(sql, owned.projectID, ticketID)).toMatchObject({
        project: { id: owned.projectID, defaultBranch: "main", actorTemplatePath },
        relationships: [],
      });
      await expect(admittedTicketContext(sql, uid(), ticketID)).rejects.toThrow(
        "Selected Ticket context unavailable",
      );
      await appendConversationEntry(sql, conversationID, {
        kind: "user-message",
        actor: "user",
        mode: "plan",
        body: turn.command.kind === "project-message" ? turn.command.text : "",
        payload: { commandId: commandID, ticketContext },
        citations: [],
        inReplyToEntryId: null,
        requirementRevisionId: null,
      });
      await persistProjectOutput(sql, turn, output);
    });
    const [before] = await db.client`
      SELECT title,description,state,(SELECT count(*)::int FROM kabiro.requirement_revision WHERE ticket_id=${ticketID}) AS revisions
      FROM kabiro.ticket WHERE id=${ticketID}`;
    expect(before).toEqual({
      title: "Original title",
      description: "Human intent",
      state: "ready",
      revisions: 0,
    });
    const [proposal] = await db.client<
      Array<{ id: string }>
    >`SELECT id FROM kabiro.conversation_entry WHERE conversation_id=${conversationID} AND kind='requirement'`;
    if (!proposal) throw new Error("Missing staged proposal");

    const input = {
      commandId: uid(),
      expectedVersion: 1,
      expectedDocumentId: null,
      requirementRevisionId: null,
      proposalEntryId: proposal.id,
      title: "Human-edited intended outcome",
      description: "Human-reviewed proposal with a clarified description",
      requirement: output.requirement,
    };
    await documents.save(ticketID, owned.userID, input);
    await documents.save(ticketID, owned.userID, input);
    await expect(
      documents.save(ticketID, owned.userID, { ...input, title: "Different replay" }),
    ).rejects.toThrow("another document");
    const [accepted] = await db.client`
      SELECT ticket.title,ticket.state,(SELECT count(*)::int FROM kabiro.requirement_revision WHERE ticket_id=${ticketID}) AS revisions,
        (SELECT count(*)::int FROM kabiro.ticket_revision WHERE ticket_id=${ticketID} AND kind='document') AS documents,document.author_kind AS "authorKind"
      FROM kabiro.ticket ticket JOIN kabiro.ticket_revision document ON document.ticket_id=ticket.id AND document.kind='document' WHERE ticket.id=${ticketID}`;
    expect(accepted).toEqual({
      title: input.title,
      state: "ready",
      revisions: 1,
      documents: 1,
      authorKind: "ai",
    });
    expect(
      (await db.client`SELECT description FROM kabiro.ticket WHERE id=${ticketID}`)[0]?.[
        "description"
      ],
    ).toBe(input.description);

    const refinement = {
      ...input,
      proposalEntryId: undefined,
      commandId: uid(),
      expectedVersion: 2,
      expectedDocumentId: input.commandId,
      requirementRevisionId: input.commandId,
      description: "Human refinement",
    };
    await documents.save(ticketID, owned.userID, refinement);
    const retained = await db.client.begin((sql) =>
      admittedTicketContext(sql, owned.projectID, ticketID),
    );
    expect(retained).toMatchObject({
      documentId: refinement.commandId,
      revisionId: input.commandId,
      version: 3,
      description: "Human refinement",
    });
    expect(retained?.requirement).toContain("A specific outcome");
    const [refined] = await db.client`
      SELECT (SELECT count(*)::int FROM kabiro.ticket_revision WHERE ticket_id=${ticketID} AND kind='document') AS documents,
        (SELECT count(*)::int FROM kabiro.requirement_revision WHERE ticket_id=${ticketID}) AS requirements`;
    expect(refined).toEqual({ documents: 2, requirements: 1 });
    await expect(
      documents.save(ticketID, owned.userID, {
        ...input,
        commandId: uid(),
        expectedVersion: 2,
        expectedDocumentId: input.commandId,
        requirementRevisionId: input.commandId,
      }),
    ).rejects.toThrow("changed elsewhere");

    const changed = {
      ...refinement,
      commandId: uid(),
      expectedVersion: 3,
      expectedDocumentId: refinement.commandId,
      requirement: { ...output.requirement, summary: "Another scope" },
    };
    await documents.save(ticketID, owned.userID, changed);
    const restored = {
      ...changed,
      commandId: uid(),
      expectedVersion: 4,
      expectedDocumentId: changed.commandId,
      requirementRevisionId: changed.commandId,
      requirement: output.requirement,
    };
    await documents.save(ticketID, owned.userID, restored);
    expect(
      await db.client`SELECT id FROM kabiro.requirement_revision WHERE ticket_id=${ticketID}`,
    ).toHaveLength(3);
    const [counts] = await db.client`
      SELECT (SELECT count(*)::int FROM kabiro.change WHERE ticket_id=${ticketID}) AS changes,
        (SELECT count(*)::int FROM kabiro.ticket WHERE id=${ticketID} AND requirement_approval_id IS NOT NULL) AS approvals`;
    expect(counts).toEqual({ changes: 0, approvals: 0 });

    const partial = {
      ...refinement,
      commandId: uid(),
      expectedVersion: 5,
      expectedDocumentId: restored.commandId,
      requirementRevisionId: restored.commandId,
      requirement: { ...output.requirement, acceptanceCriteria: [] },
    };
    await documents.save(ticketID, owned.userID, partial);
    expect(
      (
        await db.client`SELECT requirement_revision_id AS revision FROM kabiro.ticket_revision WHERE id=${partial.commandId} AND kind='document'`
      )[0]?.["revision"],
    ).toBeNull();
    const writes = await Promise.allSettled(
      ["Human A", "Human B"].map((title) =>
        documents.save(ticketID, owned.userID, {
          ...partial,
          commandId: uid(),
          expectedVersion: 6,
          expectedDocumentId: partial.commandId,
          title,
        }),
      ),
    );
    expect(writes.filter((v) => v.status === "fulfilled")).toHaveLength(1);
    expect(writes.filter((v) => v.status === "rejected")).toHaveLength(1);
    const stranger = uid();
    await db.client`INSERT INTO auth."user"(id,name,email,email_verified) VALUES(${stranger},'Stranger',${`stranger-${stranger}@example.invalid`},true)`;
    await expect(
      documents.save(ticketID, stranger, { ...partial, commandId: uid() }),
    ).rejects.toThrow("not found");
  });
}, 60_000);

test("preimplementation manual document saves retain partial intent and never invoke an Agent", async () => {
  await withReqDb(async ({ db, owned, documents }) => {
    const ticketID = uid();
    await db.client`INSERT INTO kabiro.ticket(id,project_id,title,created_by) VALUES (${ticketID},${owned.projectID},'An idea',${owned.userID})`;
    const input = {
      commandId: uid(),
      expectedVersion: 1,
      expectedDocumentId: null,
      requirementRevisionId: null,
      title: "An edited idea",
      description: "Human text",
      requirement: null,
    };
    await documents.save(ticketID, owned.userID, input);
    await documents.save(ticketID, owned.userID, input);
    await expect(
      documents.save(ticketID, owned.userID, { ...input, commandId: uid() }),
    ).rejects.toThrow("changed elsewhere");
    const [result] = await db.client`
      SELECT title,(SELECT count(*)::int FROM kabiro.ticket_revision WHERE ticket_id=${ticketID} AND kind='document') AS documents,
        (SELECT count(*)::int FROM kabiro.requirement_revision WHERE ticket_id=${ticketID}) AS requirements,
        (SELECT count(*)::int FROM kabiro.agent_turn WHERE ticket_id=${ticketID}) AS turns FROM kabiro.ticket WHERE id=${ticketID}`;
    expect(result).toEqual({ title: input.title, documents: 1, requirements: 0, turns: 0 });
  });
}, 60_000);
