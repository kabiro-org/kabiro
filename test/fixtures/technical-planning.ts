import type { AgentTurnRecord } from "#domain/agent-execution";
import type { ProjectAgentOutput } from "#domain/conversation";
import type { TechnicalDesignContent } from "#domain/requirement";
import { appendConversationEntry } from "../../apps/kabiro/src/agents/conversations/store";
import { admittedTicketContext } from "../../apps/kabiro/src/agents/orchestrator/ticket-context";
import { persistProjectOutput } from "../../apps/kabiro/src/agents/orchestrator/turn-publication";
import { type TestDb, uid } from "./integration-helpers";

export async function seedStagedRequirementProposal(
  db: TestDb,
  opts: {
    projectId: string;
    ticketId: string;
    userId: string;
    intent: "full-planning" | "requirements-interview";
    text: string;
    sourceCommit?: string;
    output: Extract<ProjectAgentOutput, { kind: "requirement" }>;
  },
) {
  const [convID, cmdID] = [uid(), uid()];
  await db.client`INSERT INTO kabiro.ticket_conversation(id,project_id,ticket_id,mode,created_by) VALUES(${convID},${opts.projectId},${opts.ticketId},'plan',${opts.userId})`;
  const turn: AgentTurnRecord = {
    id: uid(),
    commandId: cmdID,
    state: opts.intent === "full-planning" ? "completed" : "running",
    outcomeSummary: null,
    command: {
      kind: "project-message",
      commandId: cmdID,
      conversationId: convID,
      projectId: opts.projectId,
      ticketId: opts.ticketId,
      createdBy: opts.userId,
      text: opts.text,
      intent: opts.intent,
      ...(opts.sourceCommit && { sourceCommit: opts.sourceCommit }),
    },
    authority: {
      mode: "plan",
      modelId: "owned-planner",
      conversationVersion: 1,
      skillRevisionIds: [],
      requiredSkillRevisionIds: [],
    },
  };
  await db.db.transaction(async (tx) => {
    const ticketContext = await admittedTicketContext(tx, opts.projectId, opts.ticketId);
    await appendConversationEntry(tx, convID, {
      kind: "user-message",
      actor: "user",
      mode: "plan",
      body: opts.text,
      payload: {
        commandId: cmdID,
        ticketContext,
        ...(opts.intent === "full-planning" && { intent: opts.intent }),
        ...(opts.sourceCommit && { sourceCommit: opts.sourceCommit }),
      },
      citations: [],
      inReplyToEntryId: null,
      requirementRevisionId: null,
    });
    await persistProjectOutput(tx, turn, opts.output, false, undefined, opts.sourceCommit);
  });
  const [proposal] = await db.client<
    { id: string; payload: { ticket: { description: string } } }[]
  >`SELECT id,payload FROM kabiro.conversation_entry WHERE conversation_id=${convID} AND kind='requirement'`;
  if (!proposal) throw new Error("Staged proposal missing");
  return { convID, cmdID, proposal };
}

export const planningProduct = {
  summary:
    "Export the invoices for a selected billing period as one CSV file. Keep the current invoice permissions and make empty periods explicit.",
  acceptanceCriteria: [
    "Export includes invoice numbers, issue dates and totals for the selected billing period.",
    "An empty period explains that there are no invoices and does not download a file.",
    "A person without invoice access cannot create or download an export.",
  ],
  nonGoals: ["No scheduled exports or new billing permissions."],
};

export const planningDesign: TechnicalDesignContent = {
  context:
    "The invoice list already resolves the selected billing period and checks account access. The invoice store returns records in issue-date order. Keep those existing boundaries.",
  proposedChanges:
    "Add an authenticated **export command** beside the existing invoice reads. It reuses the account-access check, selects invoices for the requested period and writes a CSV response.\n\nThe list shows an empty-period message when the command returns no records. It starts the download only after a successful response.",
  decisions: [
    "Generate the CSV in the authenticated command. A browser-only export would duplicate access and formatting rules.",
    "Reuse the selected billing period instead of adding a second date picker.",
  ],
  assumptions: ["Invoice totals already have a canonical decimal representation."],
  risks: ["A failed export must not leave a download link pointing at a partial file."],
  validation: [
    {
      criterion: 1,
      check:
        "Run the export integration test with invoices inside and outside the selected period. Parse the CSV and compare every number, date and total.",
    },
    {
      criterion: 2,
      check:
        "Open an empty billing period in the browser. Export shows the empty message and creates no download.",
    },
    {
      criterion: 3,
      check:
        "Call the export command as a member without invoice access. Expect permission denied and no invoice data.",
    },
  ],
};
