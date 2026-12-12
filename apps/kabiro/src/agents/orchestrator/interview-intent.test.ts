import { expect, test } from "bun:test";
import type { AgentTurnCommand } from "#domain/agent-execution";
import type { ConversationEntry } from "../conversations/store";
import {
  canAdvanceInterviewRound,
  isRequirementsInterview,
  resolveResponseLocale,
} from "./turn-execution";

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

test.each<
  [
    string,
    Parameters<typeof resolveResponseLocale>[0],
    Parameters<typeof resolveResponseLocale>[1],
    Parameters<typeof resolveResponseLocale>[2],
    ReturnType<typeof resolveResponseLocale>,
  ]
>([
  [
    "command locale overrides request and history",
    { ...ids, kind: "project-message", ticketId: null, text: "Hi", locale: "de" },
    mk(1, "user-message", { locale: "en" }),
    [mk(1, "user-message", { locale: "en" })],
    "de",
  ],
  [
    "request locale applies when command has none",
    {
      ...ids,
      kind: "project-answer",
      ticketId: ids.ticketId,
      answer: { selectedOptionIds: ["a"], customText: "" },
    },
    mk(1, "user-message", { locale: "de" }),
    [mk(1, "user-message", { locale: "de" })],
    "de",
  ],
  [
    "latest user history locale carries into auto-admitted technical design",
    {
      ...ids,
      kind: "project-message",
      ticketId: ids.ticketId,
      text: "Prepare the technical design for the confirmed product specification.",
    },
    undefined,
    [
      mk(1, "user-message", { locale: "en" }),
      mk(2, "user-message", { locale: "de" }),
      mk(3, "agent-message", { locale: "en" }),
    ],
    "de",
  ],
  [
    "invalid or missing locale resolves to undefined",
    { ...ids, kind: "project-message", ticketId: null, text: "Hi" },
    mk(1, "user-message", { locale: "fr" }),
    [mk(1, "user-message", { locale: "fr" })],
    undefined,
  ],
])("resolveResponseLocale: %s", (_name, command, request, history, expected) => {
  expect(resolveResponseLocale(command, request, history)).toBe(expected);
});
