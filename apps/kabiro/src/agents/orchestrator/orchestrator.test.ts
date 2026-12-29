import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { isStructuredOutputFailure } from "#domain/conversation";
import {
  chatCompletionResponse,
  createMockOpenAIServer,
  uid,
  withEnv,
} from "../../../../../test/fixtures/integration-helpers";
import type { ConversationEntry } from "../conversations/store";
import { installationPlanningConnection } from "../models/api";
import {
  extractStreamingOutputMessage,
  generateProjectResponse,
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
  isRequirementsInterview,
  resolveResponseLocale,
} from "./turn-execution";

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
  createdAt: "2026-10-13T00:00:00Z",
  ...over,
});

describe("orchestrator citations, context bounds, schemas, and resolution", () => {
  test.each(["success", "missing", "bounded", "admission", "abort"] as const)(
    "native model loop preserves %s and once-per-step usage",
    async (mode) => {
      let requests = 0,
        admitted = 0,
        recorded = 0,
        settled = 0;
      const model = createMockOpenAIServer((body) => {
        requests++;
        return chatCompletionResponse(
          body.stream,
          { id: `reply-${requests}`, created: 1, model: "kabiro-test" },
          mode === "missing"
            ? { content: "No structured answer" }
            : {
                toolCalls: [
                  {
                    id: `tool-${requests}`,
                    type: "function",
                    function:
                      mode === "bounded"
                        ? { name: "searchProject", arguments: '{"query":"find sources"}' }
                        : {
                            name: "generate_object",
                            arguments:
                              '{"output":{"kind":"answer","message":"Done","citations":[]}}',
                          },
                  },
                ],
              },
        );
      });
      const abort = new AbortController();
      if (mode === "abort") abort.abort();
      try {
        const response = generateProjectResponse({
          mode: "plan",
          modelId: "kabiro-test",
          connection: { provider: "openai", baseURL: model.baseURL, apiKey: "test" },
          prompt: "Help plan",
          history: [],
          signal: abort.signal,
          research: {
            search: async () => [],
            read: async () => {
              throw new Error("Unexpected read");
            },
          },
          usageSink: {
            begin: async () => {
              admitted++;
              if (mode === "admission") throw new Error("Allowance denied");
            },
            record: async () => {
              recorded++;
            },
            settle: async () => {
              settled++;
            },
          },
        });
        if (mode === "success")
          expect(await response).toMatchObject({ kind: "answer", message: "Done" });
        else if (mode === "missing" || mode === "bounded")
          await expect(response).rejects.toBeInstanceOf(ProjectAgentOutputError);
        else await expect(response).rejects.toBeDefined();
        const expected = mode === "bounded" ? 20 : mode === "success" || mode === "missing" ? 1 : 0;
        expect(requests).toBe(expected);
        expect(recorded).toBe(expected);
        expect(admitted).toBe(mode === "abort" ? 0 : 1);
        expect(settled).toBe(expected > 0 ? 1 : 0);
      } finally {
        await model.dispose();
      }
    },
  );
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
    const withContext = mkEntry(12, {
      actor: "user",
      kind: "user-message",
      body: "Check node latency",
      payload: {
        contextItems: [{ kind: "service", id: "api", label: "API Gateway" }],
      },
    });
    const projected = JSON.parse(
      buildProjectModelContext({
        prompt: withContext.body,
        history: [pinned, withContext],
        inputEntryId: withContext.id,
        projectContext: { project: { name: "Demo" } },
      }).json,
    );
    expect([projected.frozenContext, projected.frozenProject]).toEqual([
      [{ kind: "service", id: "api", label: "API Gateway" }],
      { project: { name: "Demo" } },
    ]);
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
      isRequirementsInterview(msg, undefined),
      isRequirementsInterview({ ...msg, intent: "requirements-interview" }, undefined),
      isRequirementsInterview(
        ans,
        mkEntry(1, { kind: "question", payload: { intent: "requirements-interview" } }),
      ),
      canAdvanceInterviewRound(
        { ...choiceQ, allowCustom: true },
        { selectedOptionIds: [], customText: "Other" },
      ),
      resolveResponseLocale(msg, [mkEntry(1, { payload: { locale: "de" } })]),
    ]).toEqual([false, true, true, false, "de"]);

    await withEnv(
      { KABIRO_MODEL_API_KEY: undefined, KABIRO_PLANNING_MODEL_API_KEY: undefined },
      () => expect(installationPlanningConnection).toThrow("not configured"),
    );
  });
});
