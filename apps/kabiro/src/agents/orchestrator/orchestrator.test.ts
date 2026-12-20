import { afterEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import type { DbExecutor } from "#db/client";
import { isStructuredOutputFailure, type ProjectAgentOutput } from "#domain/conversation";
import type { ModelConnectionReference, ModelRole } from "#domain/models";
import {
  chatCompletionResponse,
  uid,
  withEnv,
} from "../../../../../test/fixtures/integration-helpers";
import { planningDesign, planningProduct } from "../../../../../test/fixtures/technical-planning";
import { CommandError } from "../../shared/command-error";
import type { ConversationEntry } from "../conversations/store";
import { installationPlanningConnection } from "../models/api";
import { type ModelPrompt, nativeInputSize } from "../models/execution-policy";
import { starterSkills } from "../skills/starters";
import {
  generateProjectResponse,
  ProjectAgentOutputError,
  parseProjectAgentOutput,
  projectAgentProviderOutputFor,
} from "./adapter";
import {
  buildProjectModelContext,
  ProjectContextLimitError,
  projectContextByteLimit,
  summarizeOmittedBackground,
} from "./context";
import type { ConversationView } from "./contracts";
import { prepareResearchPrompt } from "./research-service";
import { createProjectStreamRuntime, projectResponseStream } from "./response-stream";
import { createConversationService } from "./service";
import { type ProjectTurnAdmissionDeps, resolveTechnicalDesignModel } from "./turn-admission";
import {
  canAdvanceInterviewRound,
  resolveEnvTechnicalConnection,
  resolvePlanningKind,
  resolveResponseLocale,
} from "./turn-execution";
import { stripUnsupportedCitationReferences } from "./turn-publication";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});
const serve = (fn: (req: Request, step: number) => Response | Promise<Response>) => {
  let hits = 0;
  const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (r) => fn(r, ++hits) });
  cleanups.push(() => s.stop(true));
  return { url: `http://127.0.0.1:${s.port}/v1`, hits: () => hits };
};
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
const chatJson = (
  model: string,
  content: string | null,
  toolCalls?: Array<{ id: string; name: string; args: unknown }>,
) =>
  chatCompletionResponse(
    true,
    { id: `c-${model}`, model },
    {
      ...(content ? { content } : {}),
      ...(toolCalls
        ? {
            toolCalls: toolCalls.map((tc) => ({
              id: tc.id,
              type: "function",
              function: { name: tc.name, arguments: JSON.stringify(tc.args) },
            })),
          }
        : {}),
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    },
  );
const baseRes: Parameters<typeof generateProjectResponse>[0]["research"] = {
  search: async () => [],
  read: async () => {
    throw new Error("Unused");
  },
};
const callAgent = (
  baseURL: string,
  over: Partial<Parameters<typeof generateProjectResponse>[0]> = {},
) =>
  generateProjectResponse({
    mode: "plan",
    modelId: "owned-model",
    connection: { baseURL, apiKey: "k" },
    prompt: "Say hello",
    history: [],
    signal: AbortSignal.timeout(5000),
    research: baseRes,
    ...over,
  });
async function drain<T>(reader: ReadableStreamDefaultReader<T>): Promise<T[]> {
  const out: T[] = [];
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) return out;
    out.push(chunk.value);
  }
}

describe("orchestrator citations, context, structured output, adapter & streaming", () => {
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

  test("context projection, background summary, and research prompt compaction enforce bounds", () => {
    const summary = summarizeOmittedBackground(
      [
        mkEntry(1, { actor: "project-agent", kind: "agent-message", body: "alpha ".repeat(80) }),
        mkEntry(2, {
          actor: "project-agent",
          kind: "question",
          body: "TTL 15m?",
          payload: { question: { id: "ttl" } },
        }),
        mkEntry(3, { kind: "answer", body: "Enforce 15m TTL." }),
      ],
      512,
    );
    expect([
      Buffer.byteLength(summary ?? "") <= 512,
      summary?.includes("#2 [question]"),
      summary?.includes("#3 [answer]"),
    ]).toEqual([true, true, true]);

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

    const sha = "a".repeat(40);
    const step = (id: string, body: string): ModelPrompt => [
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            id,
            name: "readCode",
            input: { commitSha: sha, path: `src/${id}.ts`, startLine: 1, lineCount: 80 },
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            id,
            name: "readCode",
            result: {
              type: "json",
              value: {
                body,
                path: `src/${id}.ts`,
                commitSha: sha,
                startLine: 1,
                lineCount: 80,
                truncated: false,
              },
            },
          },
        ],
      },
    ];
    const prompt: ModelPrompt = [
      { role: "system", content: "Sys" },
      { role: "user", content: [{ type: "text", text: "Check" }] },
      ...step("old", "x".repeat(270_000)),
      ...step("latest", "export const latest = true;"),
    ];
    const compacted = prepareResearchPrompt(prompt, AbortSignal.timeout(1000));
    expect([
      nativeInputSize({ messages: compacted, systemMessages: [] }).textBytes < 256 * 1024,
      JSON.stringify(compacted).includes("latest = true"),
      JSON.stringify(compacted).includes("sourceTextOmittedFromPrompt"),
    ]).toEqual([true, true, true]);
  });

  test("structured output schemas, error redaction, intent/locale/model resolution, and stream runtime", async () => {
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

    const err = new ProjectAgentOutputError(
      Object.assign(new Error("Failed with private-secret"), {
        id: "STRUCTURED_OUTPUT_SCHEMA_VALIDATION_FAILED",
        details: {
          value: JSON.stringify({
            output: { kind: "answer", message: { p: "private-secret" }, citations: [] },
          }),
        },
      }),
      projectAgentProviderOutputFor(),
    );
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

    const [buildC, planC]: [ModelConnectionReference, ModelConnectionReference] = [
      { connectionID: uid(), version: 2 },
      { connectionID: uid(), version: 1 },
    ];
    const mkDeps = (buildErr: boolean) =>
      ({
        modelSettings: {
          resolve: async (role: ModelRole) => {
            if (role === "build" && buildErr) throw new CommandError("unavailable", "Unapproved");
            return role === "build" ? "gpt-6.1-sol" : "gpt-6-luna";
          },
        },
        modelConnections: {
          reference: async (role: "planning" | "build") => (role === "build" ? buildC : planC),
        },
      }) as unknown as Pick<ProjectTurnAdmissionDeps, "modelSettings" | "modelConnections">;
    expect(
      await resolveTechnicalDesignModel(mkDeps(false), {} as DbExecutor, {
        projectID: uid(),
        userID: uid(),
      }),
    ).toEqual({ modelId: "gpt-6.1-sol", modelConnection: buildC });
    expect(
      await resolveTechnicalDesignModel(mkDeps(true), {} as DbExecutor, {
        projectID: uid(),
        userID: uid(),
      }),
    ).toEqual({ modelId: "gpt-6-luna", modelConnection: planC });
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

    const conversation: ConversationView = {
      id: "owned",
      projectId: "owned",
      mode: "plan",
      version: 1,
      contextId: null,
      entries: [],
    };
    const turnId = uid();
    const events = await drain(
      projectResponseStream(
        async (obs) => {
          obs.admitted(turnId);
          for (const text of ["Hello", "Hello, world", "Rewritten"]) {
            obs.answerText(turnId, text);
            await Bun.sleep(5);
          }
          return conversation;
        },
        new AbortController().signal,
        { heartbeatMs: 60_000 },
      ).getReader(),
    );
    expect(events).toEqual([
      { type: "admitted", turnId },
      { type: "answer", turnId, text: "Hello" },
      { type: "answer-delta", turnId, delta: ", world" },
      { type: "answer", turnId, text: "Rewritten" },
      { type: "complete", conversation },
    ]);

    const rt = createProjectStreamRuntime();
    const seen: unknown[] = [];
    const unsub = rt.subscribeProgress(turnId, (v) => seen.push(v));
    rt.publishProgress(turnId, { phase: "searching", completedLookups: 0 });
    unsub();
    rt.shutdown();
    expect(seen).toEqual([{ phase: "searching", completedLookups: 0 }]);

    const svc = createConversationService({
      requireProject: async () => {},
      controller: {
        get: async () => null,
        message: async () => null,
        observe: async () => null,
        stop: async () => null,
        answer: async () => null,
        confirmEpic: async () => {
          throw new Error("Unused");
        },
      },
    });
    await expect(
      svc.answer(uid(), uid(), {
        commandId: uid(),
        questionEntryId: uid(),
        answer: { selectedOptionIds: [], customText: "yes" },
      }),
    ).rejects.toMatchObject({ code: "unavailable", status: 503 });
  });

  test("generateProjectResponse runs search/read dedup, interview skill, technical code-read, and error handling", async () => {
    const [tid, searches, reads]: [string, string[], string[]] = [uid(), [], []];
    const s1 = serve((_r, step) =>
      step === 1
        ? chatJson("m", null, [
            { id: "c1", name: "searchProject", args: { query: "export" } },
            { id: "c2", name: "searchProject", args: { query: "export" } },
          ])
        : step === 2
          ? chatJson("m", null, [
              {
                id: "c3",
                name: "readProject",
                args: { source: "ticket", id: tid, offset: 0, expectedVersion: 1 },
              },
            ])
          : chatJson(
              "m",
              JSON.stringify({
                output: {
                  kind: "answer",
                  message: "Planned.[^1]",
                  citations: [{ source: "ticket", id: tid, label: "Export", reference: 1 }],
                },
              }),
            ),
    );
    const out = await callAgent(s1.url, {
      research: {
        search: async (q) => {
          searches.push(q);
          return [{ source: "ticket", id: tid, label: "Export", excerpt: "CSV" }];
        },
        read: async (source, id) => {
          reads.push(`${source}:${id}`);
          return {
            source,
            id,
            label: "Export",
            excerpt: "CSV",
            body: "Full",
            version: 1,
            truncated: false,
            nextOffset: null,
            relationships: [],
          };
        },
      },
    });
    expect([searches, reads, out.kind, out.citations.length]).toEqual([
      ["export"],
      [`ticket:${tid}`],
      "answer",
      1,
    ]);

    const bad = serve(() => chatJson("m", "not json"));
    await expect(callAgent(bad.url)).rejects.toBeInstanceOf(ProjectAgentOutputError);

    const skill = starterSkills[0]?.content;
    if (!skill) throw new Error("Missing starter skill");
    const ivSrv = serve(async (req) => {
      expect(
        ((await req.json()) as { messages: Array<{ content: string }> }).messages[0]?.content,
      ).toContain("requirements-interview");
      return chatJson(
        "m",
        JSON.stringify({
          output: {
            kind: "question",
            message: "Q",
            citations: [],
            question: {
              type: "single-select",
              prompt: "Format?",
              allowCustom: false,
              options: [
                { id: "csv", label: "CSV", description: "Text" },
                { id: "pdf", label: "PDF", description: "Doc" },
              ],
            },
          },
        }),
      );
    });
    const iv = await callAgent(ivSrv.url, {
      requirementsInterview: true,
      skills: [{ id: uid(), revision: 1, digest: "a".repeat(64), content: skill }],
    });
    expect(
      iv.kind === "question" && iv.question.type === "single-select" && iv.question.allowCustom,
    ).toBe(true);

    const [sha, pid] = ["a".repeat(40), uid()];
    const techSrv = serve((_r, step) => {
      if (step === 1)
        return chatJson("m", null, [{ id: "c1", name: "findCode", args: { query: "export" } }]);
      if (step === 2)
        return chatJson("m", null, [
          {
            id: "c2",
            name: "readCode",
            args: { commitSha: sha, path: "src/export.ts", startLine: 1, lineCount: 40 },
          },
        ]);
      const output: ProjectAgentOutput = {
        kind: "technical-design",
        message: "Ready.",
        citations: [
          {
            source: "code",
            id: pid,
            label: "src/export.ts",
            commitSha: sha,
            path: "src/export.ts",
            reference: 1,
          },
        ],
        design: planningDesign,
      };
      return chatJson("m", JSON.stringify({ output }));
    });
    const tech = await callAgent(techSrv.url, {
      technicalPlanning: {
        requestId: uid(),
        requirementRevisionId: uid(),
        documentId: uid(),
        previousDesignId: null,
        sourceCommit: sha,
      },
      prompt: planningProduct.summary,
      research: {
        ...baseRes,
        code: {
          projectID: pid,
          paths: async () => ({ commitSha: sha, paths: ["src/export.ts"], truncated: false }),
          read: async (v) => ({
            commitSha: v.commitSha,
            path: v.path,
            startLine: v.startLine,
            lineCount: 20,
            totalLines: 20,
            truncated: false,
            nextStartLine: null,
            url: `https://forge.invalid/${v.path}`,
            body: "export function run() {}",
          }),
        },
      },
    });
    expect([tech.kind, techSrv.hits()]).toEqual(["technical-design", 3]);
  });
});
