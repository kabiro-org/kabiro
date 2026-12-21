import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { isStructuredOutputFailure } from "#domain/conversation";
import { uid, withEnv } from "../../../../../test/fixtures/integration-helpers";
import type { ConversationEntry } from "../conversations/store";
import { installationPlanningConnection } from "../models/api";
import {
  extractStreamingOutputMessage,
  ProjectAgentOutputError,
  parseProjectAgentOutput,
  projectAgentProviderOutputFor,
} from "./adapter";
import {
  buildProjectModelContext,
  ProjectContextLimitError,
  projectContextByteLimit,
} from "./context";
import {
  canAdvanceInterviewRound,
  resolveEnvTechnicalConnection,
  resolvePlanningKind,
  resolveResponseLocale,
} from "./turn-execution";
import { stripUnsupportedCitationReferences } from "./turn-publication";

const mkEntry = (ordinal: number, over: Partial<ConversationEntry> = {}): ConversationEntry => ({
  id: uid(),
  ordinal,
  kind: "user-message",
  actor: "user",
  mode: "plan",
  body: `decision-${ordinal}`,
  payload: {},
  citations: [],
  inReplyToEntryId: null,
  requirementRevisionId: null,
  createdAt: "2026-10-13T00:00:00Z",
  ...over,
});

describe("orchestrator citations, context bounds, schemas, and resolution", () => {
  test.each([
    ['{"output":{"kind":"answer"', undefined],
    ['{"output":{"kind":"answer","message":"Hello', "Hello"],
    ['{"output":{"kind":"answer","message":"Line 1\\n\\"quoted\\"\\t', 'Line 1\n"quoted"\t'],
    ['{"output":{"kind":"answer","message":"Half escape \\', "Half escape "],
    ['{"output":{"kind":"answer","message":"Unicode \\u20', "Unicode "],
    ['{"output":{"kind":"answer","message":"Arrow \\u2192 done","citations":[]}}', "Arrow → done"],
  ] as const)("extractStreamingOutputMessage %#", (raw, expected) => {
    expect(extractStreamingOutputMessage(raw)).toBe(expected);
  });

  test.each([
    ["First.[^2] Second.[^5]", [2, 5], "First.[^2] Second.[^5]"],
    ["Unsupported.[^1]", [], "Unsupported."],
    ["Claim [^1] and two[^2].", [2], "Claim and two[^2]."],
    [
      "Line.[^1]\nUse `[^1]` and ```md\n[^1]\n```\nEnd.[^2]",
      [2],
      "Line.\nUse `[^1]` and ```md\n[^1]\n```\nEnd.[^2]",
    ],
  ] as const)("stripUnsupportedCitationReferences %#", (input, refs, expected) => {
    expect(
      stripUnsupportedCitationReferences(
        input,
        refs.map((reference) => ({ reference })),
      ).trim(),
    ).toBe(expected);
  });

  test("context projection enforces byte bounds and preserves pinned entries", () => {
    const pinned = mkEntry(1, {
      actor: "system",
      kind: "agent-message",
      body: "Pinned",
      payload: { kabiroAction: { kind: "create-ticket", result: { id: uid(), state: "ready" } } },
    });
    const bg = Array.from({ length: 10 }, (_, i) =>
      mkEntry(i + 2, { actor: "project-agent", kind: "agent-message", body: "界".repeat(20_000) }),
    );
    const bounded = buildProjectModelContext({ prompt: "Continue", history: [pinned, ...bg] }).json;
    expect([
      Buffer.byteLength(bounded) <= projectContextByteLimit,
      JSON.parse(bounded).conversation.some((e: { id: string }) => e.id === pinned.id),
    ]).toEqual([true, true]);
    expect(() =>
      buildProjectModelContext({
        prompt: "Continue",
        history: [mkEntry(1, { body: "界".repeat(40_000) })],
      }),
    ).toThrow(ProjectContextLimitError);
  });

  test("structured output schemas, error redaction, and intent/locale/env resolution", async () => {
    const choiceQ = {
      type: "single-select" as const,
      prompt: "Choose?",
      options: [
        { id: "a", label: "A", description: "1" },
        { id: "b", label: "B", description: "2" },
      ],
      allowCustom: false,
    };
    expect(
      projectAgentProviderOutputFor(true).safeParse({
        output: { kind: "answer", message: "No", citations: [] },
      }).success,
    ).toBe(false);
    const parsed = parseProjectAgentOutput({ output: { kind: "question", question: choiceQ } });
    expect(
      parsed.kind === "question" &&
        parsed.question.type === "single-select" &&
        parsed.question.allowCustom,
    ).toBe(true);
    expect([
      isStructuredOutputFailure({ id: "STRUCTURED_OUTPUT_SCHEMA_VALIDATION_FAILED" }),
      isStructuredOutputFailure(z.string().safeParse(1).error),
      isStructuredOutputFailure(new Error("net")),
    ]).toEqual([true, true, false]);

    const zodErr = projectAgentProviderOutputFor().safeParse({
      output: { kind: "answer", message: { p: "private-secret" }, citations: [] },
    });
    const err = new ProjectAgentOutputError(zodErr.success ? undefined : zodErr.error);
    expect([err.diagnostic, err.retainedMessage.includes("private-secret")]).toEqual([
      "output.message: invalid_type",
      false,
    ]);

    const ids = {
      commandId: uid(),
      projectId: uid(),
      createdBy: uid(),
      conversationId: uid(),
      ticketId: uid(),
      questionEntryId: uid(),
    };
    const msg = { ...ids, kind: "project-message" as const, ticketId: null, text: "Plan" };
    const ans = {
      ...ids,
      kind: "project-answer" as const,
      answer: { selectedOptionIds: ["a"], customText: "" },
    };
    expect([
      resolvePlanningKind(msg, undefined),
      resolvePlanningKind({ ...msg, intent: "requirements-interview" }, undefined),
      resolvePlanningKind(
        ans,
        mkEntry(1, { kind: "question", payload: { planningKind: "technical" } }),
      ),
      canAdvanceInterviewRound(
        { ...choiceQ, allowCustom: true },
        { selectedOptionIds: [], customText: "Other" },
      ),
      resolveResponseLocale(msg, [mkEntry(1, { payload: { locale: "de" } })]),
    ]).toEqual(["general", "interview", "technical", false, "de"]);

    await withEnv(
      {
        KABIRO_AGENT_MODEL_ID: "gpt-6.1-sol",
        KABIRO_PROJECT_AGENT_MODEL: "gpt-6-luna",
        KABIRO_MODEL_API_KEY: "ck",
        KABIRO_PLANNING_MODEL_PROVIDER: "anthropic",
        KABIRO_PLANNING_MODEL_API_KEY: "pk",
      },
      () => {
        expect([
          resolveEnvTechnicalConnection("gpt-6.1-sol").apiKey,
          resolveEnvTechnicalConnection("gpt-6-luna").provider,
        ]).toEqual(["ck", "anthropic"]);
      },
    );
    await withEnv(
      { KABIRO_MODEL_API_KEY: undefined, KABIRO_PLANNING_MODEL_API_KEY: undefined },
      () => expect(installationPlanningConnection).toThrow("not configured"),
    );
  });
});
