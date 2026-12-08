import { expect, test } from "bun:test";
import type { AgentTurnCommand } from "#domain/conversation/agent-turn";
import type { ConversationEntry } from "../conversations/store";
import { isRequirementsInterview } from "./interview-intent";
import { canAdvanceInterviewRound } from "./interview-round";

const ids = {
  commandId: crypto.randomUUID(),
  projectId: crypto.randomUUID(),
  createdBy: crypto.randomUUID(),
  conversationId: crypto.randomUUID(),
  ticketId: crypto.randomUUID(),
  questionEntryId: crypto.randomUUID(),
};
const mk = (
  ordinal: number,
  kind: ConversationEntry["kind"],
  payload: Record<string, unknown> = {},
): ConversationEntry => ({
  id: kind === "question" ? ids.questionEntryId : crypto.randomUUID(),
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
});

test("interview intent is scoped to explicit requests and round advancement replans on custom/corrections", () => {
  const answerCmd: Extract<AgentTurnCommand, { kind: "project-answer" }> = {
    ...ids,
    kind: "project-answer",
    answer: { selectedOptionIds: [], customText: "Keep both follow-ups" },
  };
  const answerHist = [
    mk(1, "user-message", { intent: "requirements-interview" }),
    mk(2, "user-message"),
    mk(3, "question"),
  ];
  for (const ticketId of [null, ids.ticketId])
    expect(isRequirementsInterview({ ...answerCmd, ticketId }, answerHist)).toBe(false);
  const msg = { ...ids, kind: "project-message" as const, ticketId: null, text: "Plan an Epic" };
  const msgHist = [mk(1, "user-message", { intent: "requirements-interview" })];
  expect([
    isRequirementsInterview(msg, msgHist),
    isRequirementsInterview({ ...msg, intent: "requirements-interview" }, msgHist),
  ]).toEqual([false, true]);

  const free = { type: "free-text" as const, prompt: "Who?", placeholder: "Audience" };
  const choice = {
    type: "single-select" as const,
    prompt: "Who?",
    allowCustom: true,
    options: [
      { id: "dev", label: "Developers", description: "Internal" },
      { id: "product", label: "Product", description: "Contributors" },
    ],
  };
  for (const [q, selectedOptionIds, customText, expected] of [
    [free, [], "Product contributors", true],
    [choice, ["dev"], "", true],
    [choice, [], "External customers", false],
    [free, [], "Actually, public customers, not developers", false],
    [free, [], "Correction: no login", false],
    [free, [], "Stattdessen machen wir nur einen Export", false],
    [free, [], "Eigentlich soll das Projekt etwas anderes tun", false],
  ] as const)
    expect(
      canAdvanceInterviewRound(q, { selectedOptionIds: [...selectedOptionIds], customText }),
    ).toBe(expected);
});
