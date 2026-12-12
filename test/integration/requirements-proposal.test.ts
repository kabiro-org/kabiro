import { expect, test } from "bun:test";
import type { AgentTurnRecord } from "../../apps/kabiro/src/agents/agent/turn-record";
import { appendConversationEntry } from "../../apps/kabiro/src/agents/conversations/store";
import { admittedTicketContext } from "../../apps/kabiro/src/agents/orchestrator/ticket-context";
import { persistProjectOutput } from "../../apps/kabiro/src/agents/orchestrator/turn-publication";
import { createTicketDocumentController } from "../../apps/kabiro/src/coding/change/document";
import { fixture } from "../fixtures/change-agent-turns";
import { kabiroProcess } from "../fixtures/kabiro-process";

const uid = () => crypto.randomUUID();

test("AI requirements stage a proposal; confirmation is atomic, version-checked, concurrent-safe, and rejects outsiders", async () => {
  const host = await kabiroProcess();
  const db = host.connect();
  try {
    const owned = await fixture(undefined, undefined, db);
    const documents = createTicketDocumentController(db);
    const [ticketID, conversationID, commandID] = [uid(), uid(), uid()];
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
      ticket: { title: "Proposed title", description: "Proposed description" },
      requirement: {
        summary: "A specific outcome",
        acceptanceCriteria: ["A user can observe the outcome"],
        nonGoals: [],
      },
      citations: [],
    };
    await db.client.begin(async (sql) => {
      const ticketContext = await admittedTicketContext(sql, owned.projectID, ticketID);
      await appendConversationEntry(sql, conversationID, {
        kind: "user-message",
        actor: "user",
        mode: "plan",
        body: "Elaborate this Ticket",
        payload: { commandId: commandID, ticketContext },
        citations: [],
        inReplyToEntryId: null,
        requirementRevisionId: null,
      });
      await persistProjectOutput(sql, turn, output);
    });

    // Staging never mutates the Ticket or creates requirement revisions
    const [before] = await db.client`
      SELECT title,(SELECT count(*)::int FROM kabiro.ticket_revision WHERE ticket_id=${ticketID} AND kind='requirement') AS revisions
      FROM kabiro.ticket WHERE id=${ticketID}`;
    expect(before).toEqual({ title: "Original title", revisions: 0 });

    const [proposal] = await db.client<Array<{ id: string }>>`
      SELECT id FROM kabiro.conversation_entry WHERE conversation_id=${conversationID} AND kind='requirement'`;
    if (!proposal) throw new Error("Missing staged proposal");

    const confirmInput = {
      commandId: uid(),
      expectedVersion: 1,
      expectedDocumentId: null,
      requirementRevisionId: null,
      proposalEntryId: proposal.id,
      title: "Human-edited outcome",
      description: "Human-reviewed proposal",
      requirement: output.requirement,
    };
    const confirmed = await documents.save(ticketID, owned.userID, confirmInput);
    expect(await documents.save(ticketID, owned.userID, confirmInput)).toEqual(confirmed);
    const [accepted] = await db.client`
      SELECT ticket.title,
        (SELECT count(*)::int FROM kabiro.ticket_revision WHERE ticket_id=${ticketID} AND kind='requirement') AS revisions,
        document.author_kind AS "authorKind"
      FROM kabiro.ticket ticket
      JOIN kabiro.ticket_revision document ON document.ticket_id=ticket.id AND document.kind='document'
      WHERE ticket.id=${ticketID}`;
    expect(accepted).toEqual({ title: confirmInput.title, revisions: 1, authorKind: "ai" });

    // Stale version rejected; concurrent versioned writes yield exactly 1 winner
    await expect(
      documents.save(ticketID, owned.userID, {
        ...confirmInput,
        proposalEntryId: undefined,
        commandId: uid(),
        expectedVersion: 1,
        expectedDocumentId: confirmInput.commandId,
        requirementRevisionId: confirmed.requirementRevisionId,
      }),
    ).rejects.toThrow("changed elsewhere");

    const writes = await Promise.allSettled(
      ["Human A", "Human B"].map((title) =>
        documents.save(ticketID, owned.userID, {
          commandId: uid(),
          expectedVersion: 2,
          expectedDocumentId: confirmInput.commandId,
          requirementRevisionId: confirmed.requirementRevisionId,
          title,
          description: "Concurrent edit",
          requirement: output.requirement,
        }),
      ),
    );
    expect(writes.filter((w) => w.status === "fulfilled")).toHaveLength(1);
    expect(writes.filter((w) => w.status === "rejected")).toHaveLength(1);

    // Outsider rejected; no unsolicited approval or change created
    const stranger = uid();
    await db.client`INSERT INTO auth."user"(id,name,email,email_verified) VALUES(${stranger},'Stranger',${`stranger-${stranger}@example.invalid`},true)`;
    await expect(
      documents.save(ticketID, stranger, { ...confirmInput, commandId: uid(), expectedVersion: 3 }),
    ).rejects.toThrow("not found");
    expect(
      await db.client`SELECT id FROM kabiro.ticket WHERE id=${ticketID} AND approved_requirement_revision_id IS NOT NULL`,
    ).toHaveLength(0);
  } finally {
    await db.client.end();
    await host.dispose();
  }
}, 60_000);
