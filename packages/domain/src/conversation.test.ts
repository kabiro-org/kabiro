import { expect, test } from "bun:test";
import { attachmentReferenceCases } from "../../../test/fixtures/attachment-files";
import {
  type AgentTurnCommand,
  agentTurnAuthorityInput,
  agentTurnCommandInput,
  assertAgentTurnAuthority,
  changeAgentPromptInput,
  changeAgentStartInput,
} from "./agent-execution";
import * as CV from "./conversation";

const uid = () => crypto.randomUUID();
const ok = (s: { safeParse(v: unknown): { success: boolean } }, v: unknown) =>
  s.safeParse(v).success;

test("conversation messages, interviews, clarification, epics, and attachments", () => {
  const req = { commandId: uid(), text: "Start Interview", intent: "requirements-interview" };
  expect(
    CV.conversationMessageInput.parse({ text: "  Investigate  ", commandId: uid() }).text,
  ).toBe("Investigate");
  expect([
    ok(CV.conversationMessageInput, { text: "Investigate" }),
    ok(CV.interviewAnswerCommandInput, { questionEntryId: uid(), answer: { customText: "A" } }),
    ok(CV.conversationMessageInput, req),
    ok(CV.conversationMessageInput, { ...req, ticketId: uid() }),
    ok(CV.conversationMessageInput, { ...req, ticketId: uid(), mode: "build" }),
  ]).toEqual([false, false, false, true, false]);

  const q = {
    type: "multi-select" as const,
    prompt: "Clients?",
    options: [
      { id: "desktop", label: "Desktop", description: "" },
      { id: "mobile", label: "Mobile", description: "" },
    ],
    allowCustom: true,
  };
  for (const type of ["single-select", "multi-select"] as const) {
    const dup = {
      ...q,
      type,
      options: [
        { id: "a", label: "R", description: "" },
        { id: "a", label: "E", description: "" },
      ],
    };
    expect(ok(CV.interviewQuestionInput, dup)).toBe(false);
    expect(() =>
      CV.normalizeInterviewAnswer(dup, { selectedOptionIds: ["a"], customText: "" }),
    ).toThrow("unique");
    const firstOpt = dup.options[0];
    if (!firstOpt) throw new Error("Missing option");
    expect(
      CV.normalizeInterviewAnswer(
        { ...dup, options: [firstOpt, { id: "e", label: "E", description: "" }] },
        { selectedOptionIds: ["a"], customText: "" },
      ).labels,
    ).toEqual(["R"]);
  }
  expect(
    CV.normalizeInterviewAnswer(q, {
      selectedOptionIds: ["desktop", "desktop"],
      customText: "Kiosk",
    }),
  ).toEqual({ selectedOptionIds: ["desktop"], customText: "Kiosk", labels: ["Desktop", "Kiosk"] });
  expect(() =>
    CV.normalizeInterviewAnswer(q, { selectedOptionIds: ["server"], customText: "" }),
  ).toThrow("unknown option");
  expect(() => CV.normalizeInterviewAnswer(q, { selectedOptionIds: [], customText: "" })).toThrow(
    "answer is required",
  );
  expect(() =>
    CV.normalizeInterviewAnswer(
      { ...q, type: "single-select" },
      { selectedOptionIds: ["desktop"], customText: "Kiosk" },
    ),
  ).toThrow("option or write a custom answer");
  expect(
    CV.normalizeInterviewAnswer(
      { type: "free-text", prompt: "Out?", placeholder: "N" },
      { selectedOptionIds: [], customText: "No runtime" },
    ),
  ).toEqual({ selectedOptionIds: [], customText: "No runtime", labels: ["No runtime"] });

  const cq = { id: "q", ordinal: 1, kind: "question" };
  expect([
    CV.unansweredClarification([cq, { id: "u", ordinal: 2, kind: "user-message" }]),
    CV.unansweredClarification([
      cq,
      { id: "a", ordinal: 2, kind: "answer", inReplyToEntryId: "q" },
    ]),
  ]).toEqual([undefined, undefined]);
  const cIn = { question: true, working: false, open: false, started: true };
  expect([
    CV.clarificationAction({ question: false, working: false, open: false, started: false }),
    CV.clarificationAction(cIn),
    CV.clarificationAction({ ...cIn, open: true }).status,
    CV.clarificationAction({ ...cIn, working: true }).label,
  ]).toEqual([
    { label: "Ask AI to clarify", status: false },
    { label: "Continue clarification", status: false },
    true,
    "Clarification in progress",
  ]);
  let reads = 0;
  const entries = Array.from({ length: 1000 }, (_, i) => ({
    id: `e-${i}`,
    ordinal: i,
    get kind() {
      reads++;
      return i % 2 ? "answer" : "question";
    },
    inReplyToEntryId: i % 2 ? `e-${i - 1}` : null,
  }));
  const cur = { id: "current", ordinal: 1001, kind: "question" };
  expect([CV.unansweredClarification([...entries, cur]), reads < 8000]).toEqual([cur, true]);

  const prop: CV.EpicProposal = {
    epic: { title: "Invoice workflow", description: "Manage" },
    members: ["export", "download"].map((key) => ({
      key,
      title: key,
      description: "",
      existingTicketId: null,
      expectedVersion: null,
      requirement: { summary: key, acceptanceCriteria: ["Observable"], nonGoals: [] },
      dependsOn: key === "download" ? ["export"] : [],
    })),
  };
  expect(CV.epicProposalInput.parse(prop)).toEqual(prop);
  const etid = "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa";
  for (const members of [
    prop.members.map((m) => ({ ...m, key: "dup" })),
    prop.members.map((m) => ({ ...m, dependsOn: [m.key] })),
    prop.members.map((m) => ({ ...m, dependsOn: ["missing"] })),
    prop.members.map((m) => ({ ...m, dependsOn: m.key === "export" ? ["download"] : ["export"] })),
    prop.members.map((m) => ({ ...m, existingTicketId: etid })),
    prop.members.map((m) => ({ ...m, existingTicketId: etid, expectedVersion: 1 })),
  ])
    expect(ok(CV.epicProposalInput, { ...prop, members })).toBe(false);

  expect(CV.attachmentLimits).toEqual({ fileBytes: 10_485_760, messageBytes: 20_971_520 });
  const aid = uid();
  const md = CV.attachmentMarkdown({
    id: aid,
    name: "Reference[one].pdf",
    mediaType: "application/pdf",
    bytes: 1024,
  });
  expect([
    md.includes("1 KiB"),
    CV.attachmentIDs(`${md}\n${md}`),
    CV.attachmentURL(aid, 2),
  ]).toEqual([true, [aid], `/api/attachments/${aid}/previews/2`]);
  for (const s of [
    `/api/attachments/${aid}x`,
    `\`/api/attachments/${aid}\``,
    `\`\`\`md\n![x](/api/attachments/${aid})\n\`\`\``,
  ])
    expect(CV.attachmentIDs(s)).toEqual([]);
  for (const { content, ids } of attachmentReferenceCases("01994a7d-abcd-7000-8000-000000000010"))
    expect(CV.attachmentIDs(content), content).toEqual(ids);
});

test("agent turn commands and authority checks", () => {
  const cmd: AgentTurnCommand = {
    kind: "project-message",
    commandId: uid(),
    projectId: uid(),
    createdBy: uid(),
    conversationId: uid(),
    ticketId: null,
    text: "Investigate",
  };
  const revId = uid();
  const auth = {
    mode: "build" as const,
    requirementRevisionId: uid(),
    modelId: "m",
    skillRevisionIds: [revId],
  };
  expect([
    agentTurnAuthorityInput.parse(auth).requiredSkillRevisionIds,
    agentTurnAuthorityInput.parse({ ...auth, requiredSkillRevisionIds: [revId] })
      .requiredSkillRevisionIds,
  ]).toEqual([[], [revId]]);

  const cid = cmd.commandId;
  expect([
    ok(changeAgentStartInput, {}),
    changeAgentStartInput.parse({ commandId: cid }),
    changeAgentStartInput.parse({ commandId: cid, codingReasoning: "high" }).codingReasoning,
    changeAgentPromptInput.parse({ commandId: cid, text: "  Build this  " }).text,
  ]).toEqual([false, { commandId: cid }, "high", "Build this"]);
  for (const codingReasoning of ["none", "low", "invalid"])
    expect(ok(changeAgentStartInput, { commandId: cid, codingReasoning })).toBe(false);
  for (const b of [
    { commandId: cid, text: "C", codingReasoning: "high" },
    { commandId: cid, text: "x".repeat(8_001) },
    { commandId: cid, text: "B", modelId: "unapproved" },
  ])
    expect(ok(changeAgentPromptInput, b)).toBe(false);
  expect(agentTurnCommandInput.parse({ ...cmd, text: "  Investigate  " })).toMatchObject({
    text: "Investigate",
  });
  expect([
    ok(agentTurnCommandInput, { ...cmd, text: "x".repeat(12_001) }),
    ok(agentTurnCommandInput, { ...cmd, arbitraryProvider: "x" }),
  ]).toEqual([false, false]);
  expect(() =>
    assertAgentTurnAuthority(cmd, {
      mode: "build",
      conversationVersion: null,
      modelId: "m",
      requirementRevisionId: uid(),
    }),
  ).toThrow("do not match");
});
