import { expect, test } from "bun:test";
import type { AgentTurnCommand } from "#domain/conversation/agent-turn";
import type { ConversationEntry } from "../conversations/store";
import { isRequirementsInterview } from "./interview-intent";

const command: Extract<AgentTurnCommand, { kind: "project-answer" }> = {
  kind: "project-answer",
  commandId: crypto.randomUUID(),
  projectId: crypto.randomUUID(),
  createdBy: crypto.randomUUID(),
  conversationId: crypto.randomUUID(),
  ticketId: crypto.randomUUID(),
  questionEntryId: crypto.randomUUID(),
  answer: { selectedOptionIds: [], customText: "Keep both follow-ups" },
};
function entry(
  ordinal: number,
  kind: ConversationEntry["kind"],
  payload: Record<string, unknown> = {},
): ConversationEntry {
  return {
    id: kind === "question" ? command.questionEntryId : crypto.randomUUID(),
    ordinal,
    kind,
    actor: kind === "user-message" ? "user" : "project-agent",
    mode: "plan",
    body: "Source text is not task authority",
    payload,
    citations: [],
    inReplyToEntryId: null,
    requirementRevisionId: null,
    createdAt: new Date(0).toISOString(),
  };
}

test("Project and Ticket planning answers can still propose an Epic", () => {
  for (const ticketId of [null, command.ticketId])
    expect(
      isRequirementsInterview({ ...command, ticketId }, [
        entry(1, "user-message", { intent: "requirements-interview" }),
        entry(2, "user-message"),
        entry(3, "question"),
      ]),
    ).toBe(false);
});

test("an explicit new request determines its own task rather than inheriting an old interview", () => {
  const message = {
    kind: "project-message" as const,
    commandId: command.commandId,
    projectId: command.projectId,
    createdBy: command.createdBy,
    conversationId: command.conversationId,
    ticketId: null,
    text: "Plan an Epic",
  };
  const history = [entry(1, "user-message", { intent: "requirements-interview" })];
  expect(isRequirementsInterview(message, history)).toBe(false);
  expect(isRequirementsInterview({ ...message, intent: "requirements-interview" }, history)).toBe(
    true,
  );
});
