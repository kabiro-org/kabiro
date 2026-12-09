import { attachmentReferenceCases } from "../../../test/fixtures/attachment-references";
import { fixtureValue } from "../../../test/fixtures/value";
import {
  agentTurnAuthorityInput,
  agentTurnBoundary,
  type AgentTurnCommand,
  agentTurnCommandInput,
  assertAgentTurnAuthority,
  changeAgentPromptInput,
  changeAgentStartInput,
  changeAgentStopConfirmationInput,
} from "./agent-execution";
import * as A from "./conversation";
import * as CL from "./conversation";
import * as CV from "./conversation";
import { type EpicProposal, epicProposalInput, turnObservationInput } from "./conversation";
import { expect, test } from "bun:test";

const uid = () => crypto.randomUUID();

const ok = (s: { safeParse(v: unknown): { success: boolean } }, v: unknown) =>
  s.safeParse(v).success;

test("conversation, interviews, agent turns, clarification, epics, and attachments", () => {
  expect(ok(CV.conversationMessageInput, { text: "Investigate" })).toBe(false);
  expect(
    CV.conversationMessageInput.parse({ text: "  Investigate  ", commandId: uid() }).text,
  ).toBe("Investigate");
  expect(
    ok(CV.interviewAnswerCommandInput, { questionEntryId: uid(), answer: { customText: "A" } }),
  ).toBe(false);
  const req = { commandId: uid(), text: "Start Interview", intent: "requirements-interview" };
  expect([
    ok(CV.conversationMessageInput, req),
    ok(CV.conversationMessageInput, { ...req, ticketId: uid() }),
    ok(CV.conversationMessageInput, { ...req, ticketId: uid(), mode: "build" }),
  ]).toEqual([false, true, false]);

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
        { id: "access", label: "Read only", description: "N" },
        { id: "access", label: "Edit", description: "Y" },
      ],
    };
    expect(ok(CV.interviewQuestionInput, dup)).toBe(false);
    expect(() =>
      CV.normalizeInterviewAnswer(dup, { selectedOptionIds: ["access"], customText: "" }),
    ).toThrow("unique");
    const fixed = {
      ...dup,
      options: [
        fixtureValue(dup.options[0], "o0"),
        { ...fixtureValue(dup.options[1], "o1"), id: "edit" },
      ],
    };
    expect(
      CV.normalizeInterviewAnswer(fixed, { selectedOptionIds: ["access"], customText: "" }).labels,
    ).toEqual(["Read only"]);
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
      { selectedOptionIds: [], customText: "No runtime changes" },
    ),
  ).toEqual({
    selectedOptionIds: [],
    customText: "No runtime changes",
    labels: ["No runtime changes"],
  });

  const cmd: AgentTurnCommand = {
    kind: "project-message",
    commandId: uid(),
    projectId: uid(),
    createdBy: uid(),
    conversationId: uid(),
    ticketId: null,
    text: "Investigate",
  };
  const other = { ...cmd, createdBy: uid() };
  const tid = uid();
  expect([
    agentTurnBoundary(other) !== agentTurnBoundary(cmd),
    agentTurnBoundary({ ...other, ticketId: tid }) === agentTurnBoundary({ ...cmd, ticketId: tid }),
    agentTurnBoundary({ ...cmd, ticketId: tid, projectId: uid() }) !==
      agentTurnBoundary({ ...cmd, ticketId: tid }),
  ]).toEqual([true, true, true]);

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
  expect(ok(changeAgentStartInput, {})).toBe(false);
  expect(changeAgentStartInput.parse({ commandId: cid })).toEqual({ commandId: cid });
  expect(
    changeAgentStartInput.parse({ commandId: cid, codingReasoning: "high" }).codingReasoning,
  ).toBe("high");
  for (const codingReasoning of ["none", "low", "invalid"])
    expect(ok(changeAgentStartInput, { commandId: cid, codingReasoning })).toBe(false);
  expect(changeAgentPromptInput.parse({ commandId: cid, text: "  Build this  " }).text).toBe(
    "Build this",
  );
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

  const stopId = uid();
  expect(changeAgentStopConfirmationInput.parse({ stopId })).toEqual({ stopId });
  for (const b of [{}, { stopId: "invalid" }, { stopId, restart: true }])
    expect(ok(changeAgentStopConfirmationInput, b)).toBe(false);
  expect(() =>
    assertAgentTurnAuthority(cmd, {
      mode: "build",
      conversationVersion: null,
      modelId: "m",
      requirementRevisionId: uid(),
    }),
  ).toThrow("do not match");

  const obs = {
    id: uid(),
    commandId: uid(),
    state: "running",
    engine: "mastra",
    mode: "plan",
    modelId: "o",
    skills: [],
    progress: { phase: "reading", completedLookups: 16 },
  };
  expect([
    turnObservationInput.parse(obs).progress?.completedLookups,
    ok(turnObservationInput, { ...obs, progress: { phase: "reading", completedLookups: -1 } }),
  ]).toEqual([16, false]);

  const cq = { id: "q", ordinal: 1, kind: "question" };
  expect([
    CL.unansweredClarification([cq, { id: "u", ordinal: 2, kind: "user-message" }]),
    CL.unansweredClarification([
      cq,
      { id: "a", ordinal: 2, kind: "answer", inReplyToEntryId: "q" },
    ]),
  ]).toEqual([undefined, undefined]);
  const cIn = { question: true, working: false, open: false, started: true };
  expect(
    CL.clarificationAction({ question: false, working: false, open: false, started: false }),
  ).toEqual({ label: "Ask AI to clarify", status: false });
  expect(CL.clarificationAction(cIn)).toEqual({ label: "Continue clarification", status: false });
  expect([
    CL.clarificationAction({ ...cIn, open: true }).status,
    CL.clarificationAction({ ...cIn, working: true }).label,
  ]).toEqual([true, "Clarification in progress"]);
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
  expect([CL.unansweredClarification([...entries, cur]), reads < 8000]).toEqual([cur, true]);

  const prop: EpicProposal = {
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
  expect(epicProposalInput.parse(prop)).toEqual(prop);
  const etid = "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa";
  const badM = [
    prop.members.map((m) => ({ ...m, key: "dup" })),
    prop.members.map((m) => ({ ...m, dependsOn: [m.key] })),
    prop.members.map((m) => ({ ...m, dependsOn: ["missing"] })),
    prop.members.map((m) => ({ ...m, dependsOn: m.key === "export" ? ["download"] : ["export"] })),
    prop.members.map((m) => ({ ...m, existingTicketId: etid })),
    prop.members.map((m) => ({ ...m, existingTicketId: etid, expectedVersion: 1 })),
  ];
  for (const members of badM) expect(ok(epicProposalInput, { ...prop, members })).toBe(false);

  expect(A.attachmentLimits).toEqual({ fileBytes: 10_485_760, messageBytes: 20_971_520 });
  const aid = uid();
  const md = A.attachmentMarkdown({
    id: aid,
    name: "Reference[one].pdf",
    mediaType: "application/pdf",
    bytes: 1024,
  });
  expect([md.includes("1 KiB"), A.attachmentIDs(`${md}\n${md}`), A.attachmentURL(aid, 2)]).toEqual([
    true,
    [aid],
    `/api/attachments/${aid}/previews/2`,
  ]);
  for (const s of [
    `/api/attachments/${aid}x`,
    `\`/api/attachments/${aid}\``,
    `\`\`\`md\n![x](/api/attachments/${aid})\n\`\`\``,
  ])
    expect(A.attachmentIDs(s)).toEqual([]);
  for (const { content, ids } of attachmentReferenceCases("01994a7d-abcd-7000-8000-000000000010"))
    expect(A.attachmentIDs(content), content).toEqual(ids);
});
