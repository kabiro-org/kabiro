import { expect, test } from "bun:test";
import { ErrorCategory, ErrorDomain, MastraError } from "@mastra/core/error";
import { z } from "zod";
import { planningDesign } from "../../../../../test/fixtures/technical-planning";
import {
  isStructuredOutputFailure,
  ProjectAgentOutputError,
  parseProjectAgentOutput,
  projectAgentProviderOutputFor,
} from "./structured-output";

const id = crypto.randomUUID();
const ans = (citation: unknown) => ({
  output: { kind: "answer", message: "Fact.[^1]", citations: [citation] },
});
const choiceQ = (type: "single-select" | "multi-select", allowCustom = true) => ({
  type,
  prompt: "Choose?",
  options: [
    { id: "a", label: "A", description: "First." },
    { id: "b", label: "B", description: "Second." },
  ],
  allowCustom,
});
const techVal = (message: string, citations: unknown[] = []) => ({
  output: { kind: "technical-design", message, design: planningDesign, citations },
});
const sdkErr = (value: string) =>
  new MastraError({
    id: "STRUCTURED_OUTPUT_SCHEMA_VALIDATION_FAILED",
    domain: ErrorDomain.AGENT,
    category: ErrorCategory.SYSTEM,
    text: "SDK validation failed with private-provider-content",
    details: { value },
  });

test("interview schema, custom choices, citations, epic refinements, and Technical Planning gate", () => {
  const iv = projectAgentProviderOutputFor(true);
  const free = { type: "free-text", prompt: "Which?", placeholder: "Describe" };
  const promiseOnly = { output: { kind: "answer", message: "Will prepare.", citations: [] } };
  for (const bad of [
    { output: { kind: "question", question: free } },
    { output: { kind: "round", questions: [free] } },
    promiseOnly,
  ])
    expect(iv.safeParse(bad).success).toBe(false);
  expect(() => parseProjectAgentOutput(promiseOnly, false, true)).toThrow();
  expect(parseProjectAgentOutput(promiseOnly).kind).toBe("answer");
  const reqOut = {
    output: {
      kind: "requirement",
      message: "Confirm.",
      ticket: { title: "Native checks", description: "" },
      requirement: { summary: "ARM64 and AMD64.", acceptanceCriteria: ["Pass."], nonGoals: [] },
      citations: [],
    },
  };
  for (const ok of [
    { output: { kind: "question", question: choiceQ("single-select") } },
    { output: { kind: "question", question: choiceQ("multi-select") } },
    {
      output: {
        kind: "question",
        message: "One decision.",
        question: choiceQ("single-select"),
        citations: [],
      },
    },
    reqOut,
  ])
    expect(iv.safeParse(ok).success).toBe(true);

  const choices = (["single-select", "multi-select"] as const).map((t) => choiceQ(t, false));
  for (const question of choices) {
    const r = parseProjectAgentOutput({ output: { kind: "question", question } });
    expect(r.kind).toBe("question");
    if (r.kind === "question") expect(r.question).toMatchObject({ ...question, allowCustom: true });
  }
  const round = parseProjectAgentOutput({
    output: { kind: "round", questions: [...choices, free] },
  });
  expect(round.kind).toBe("round");
  if (round.kind === "round") {
    expect(round.questions).toMatchObject([
      { ...choices[0], allowCustom: true },
      { ...choices[1], allowCustom: true },
      free,
    ]);
    expect(round.questions[2]).not.toHaveProperty("allowCustom");
  }

  for (const source of ["ticket", "epic", "knowledge"] as const) {
    expect(
      parseProjectAgentOutput(ans({ source, id, label: "Obs", reference: null })).citations,
    ).toEqual([{ source, id, label: "Obs" }]);
    expect(() =>
      parseProjectAgentOutput(ans({ source, id, label: "Obs", commitSha: "", path: "" })),
    ).toThrow();
  }
  const code = {
    source: "code" as const,
    id,
    label: "File",
    reference: 1,
    commitSha: "a".repeat(40),
    path: "src/app.ts",
  };
  expect(parseProjectAgentOutput(ans(code)).citations).toEqual([code]);
  for (const bad of [
    { commitSha: null },
    { path: null },
    { commitSha: "" },
    { path: "" },
    { commitSha: "main" },
  ])
    expect(() => parseProjectAgentOutput(ans({ ...code, ...bad }))).toThrow();

  const dupEpic = {
    output: {
      kind: "epic",
      message: "Group",
      citations: [],
      proposal: {
        epic: { title: "Goal" },
        members: ["first", "second"].map((key) => ({
          key,
          title: key,
          existingTicketId: id,
          expectedVersion: 1,
          requirement: { summary: key, acceptanceCriteria: ["Outcome"] },
        })),
      },
    },
  };
  expect(() => parseProjectAgentOutput(dupEpic)).toThrow("Reuse each Ticket once");

  const shortTech = techVal("Review.");
  const longMsg = "A grounded explanation of the selected design and its limits. ".repeat(45);
  expect([
    projectAgentProviderOutputFor().safeParse(shortTech).success,
    parseProjectAgentOutput(shortTech, true).kind,
    longMsg.length > 2_000,
    parseProjectAgentOutput(techVal(longMsg), true).message === longMsg.trim(),
    projectAgentProviderOutputFor(false, false, true).safeParse(techVal("x".repeat(12_001)))
      .success,
  ]).toEqual([false, "technical-design", true, true, false]);
  expect(() =>
    parseProjectAgentOutput(techVal(longMsg, [{ ...code, id: "https://docs.example.com" }]), true),
  ).toThrow();
});

test("structured-output failure classification and redacted diagnostics", () => {
  for (const [v, exp] of [
    [{ id: "STRUCTURED_OUTPUT_SCHEMA_VALIDATION_FAILED", details: { private: "x" } }, true],
    [{ id: "STRUCTURED_OUTPUT_OBJECT_UNDEFINED" }, true],
    [z.string().safeParse(1).error, true],
    [new Error("Connection lost"), false],
    [{ id: "API_CALL_ERROR", statusCode: 503 }, false],
  ] as const)
    expect(isStructuredOutputFailure(v)).toBe(exp);

  const cause = z.object({ design: z.string() }).safeParse({ design: 1 }).error;
  const err = new ProjectAgentOutputError(
    {
      id: "STRUCTURED_OUTPUT_SCHEMA_VALIDATION_FAILED",
      cause,
      details: {
        value: JSON.stringify({ output: { kind: "answer", message: 42, citations: [] } }),
      },
      request: { authorization: "private-token", body: "private input" },
    },
    projectAgentProviderOutputFor(),
  );
  expect([
    err.diagnostic,
    err.retainedMessage.includes("design: invalid_type"),
    err.retainedMessage.includes("private"),
    JSON.stringify(err).includes("private"),
    err.message,
  ]).toEqual([
    "design: invalid_type",
    true,
    false,
    false,
    "The Project Agent returned an invalid response. Your input is saved.",
  ]);

  const big = z
    .object({ design: z.object({ validation: z.array(z.object({ check: z.string() })) }) })
    .safeParse({
      design: { validation: Array.from({ length: 200 }, () => ({ check: 42 })) },
    });
  const bigErr = new ProjectAgentOutputError(big.error);
  expect([
    bigErr.diagnostic.includes("design.validation.0.check: invalid_type"),
    bigErr.diagnostic.length <= 1024,
    bigErr.retainedMessage.length < 2000,
  ]).toEqual([true, true, true]);

  const cases = [
    [
      JSON.stringify({
        output: { kind: "answer", message: { p: "private-provider-content" }, citations: [] },
      }),
      "output.message: invalid_type",
    ],
    ["not JSON, private-provider-content", "STRUCTURED_OUTPUT_SCHEMA_VALIDATION_FAILED"],
    ["private-provider-content".repeat(20_000), "STRUCTURED_OUTPUT_SCHEMA_VALIDATION_FAILED"],
    [
      JSON.stringify({
        output: { kind: "answer", message: "private-provider-content", citations: [] },
      }),
      "STRUCTURED_OUTPUT_SCHEMA_VALIDATION_FAILED",
    ],
  ] as const;
  for (const [val, diag] of cases) {
    const nat = sdkErr(val);
    const e = new ProjectAgentOutputError(nat, projectAgentProviderOutputFor());
    expect([
      nat.cause,
      e.diagnostic,
      e.retainedMessage.includes("private-provider-content"),
      JSON.stringify(e).includes("private-provider-content"),
      e.stack?.includes("private-provider-content") ?? false,
    ]).toEqual([undefined, diag, false, false, false]);
  }
});
