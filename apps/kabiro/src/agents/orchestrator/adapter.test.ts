import { afterEach, describe, expect, test } from "bun:test";
import type { ProjectAgentOutput } from "#domain/conversation";
import { planningDesign, planningProduct } from "../../../../../test/fixtures/technical-planning";
import { nativeInputSize } from "../models/execution-policy";
import { starterSkills } from "../skills/starters";
import { generateProjectResponse } from "./adapter";
import { type compactResearchPrompt, prepareResearchPrompt } from "./research-service";
import { createProjectStreamRuntime } from "./response-stream";
import { ProjectAgentOutputError } from "./structured-output";

const requirementsInterviewSkill = (() => {
  const skill = starterSkills[0]?.content;
  if (!skill) throw new Error("Missing requirements-interview starter skill");
  return skill;
})();

type ReqOpts = Parameters<typeof generateProjectResponse>[0];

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

const unusedRead = async () => {
  throw new Error("Unused");
};
const baseRes: ReqOpts["research"] = { search: async () => [], read: unusedRead };

const callAgent = (baseURL: string, over: Partial<ReqOpts> = {}) =>
  generateProjectResponse({
    mode: "plan",
    modelId: "owned-model",
    connection: { baseURL, apiKey: "owned-test-token" },
    prompt: "Say hello",
    history: [],
    signal: AbortSignal.timeout(5000),
    research: baseRes,
    ...over,
  });

const chatJson = (
  model: string,
  content: string | null,
  toolCalls?: Array<{ id: string; name: string; args: unknown }>,
  usage = { prompt_tokens: 10, completion_tokens: 5 },
) => {
  const chunks: unknown[] = [];
  if (content) {
    chunks.push({
      id: `c-${model}`,
      object: "chat.completion.chunk",
      created: 1,
      model,
      choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }],
    });
  }
  for (const [index, tc] of (toolCalls ?? []).entries()) {
    chunks.push({
      id: `c-${model}`,
      object: "chat.completion.chunk",
      created: 1,
      model,
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant",
            tool_calls: [
              {
                index,
                id: tc.id,
                type: "function",
                function: { name: tc.name, arguments: JSON.stringify(tc.args) },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    });
  }
  chunks.push({
    id: `c-${model}`,
    object: "chat.completion.chunk",
    created: 1,
    model,
    choices: [{ index: 0, delta: {}, finish_reason: toolCalls ? "tool_calls" : "stop" }],
    usage,
  });
  return new Response(
    `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`,
    { headers: { "content-type": "text/event-stream" } },
  );
};

const sseChat = (model: string, text: string) =>
  new Response(
    `${[
      {
        id: `c-${model}`,
        object: "chat.completion.chunk",
        created: 1,
        model,
        choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
      },
      {
        id: `c-${model}`,
        object: "chat.completion.chunk",
        created: 1,
        model,
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 12, completion_tokens: 6 },
      },
    ]
      .map((e) => `data: ${JSON.stringify(e)}\n\n`)
      .join("")}data: [DONE]\n\n`,
    { headers: { "content-type": "text/event-stream" } },
  );

const answerPayload = (message: string, citations: unknown[] = []) =>
  JSON.stringify({ output: { kind: "answer", message, citations } });

describe("generateProjectResponse direct AI SDK loop", () => {
  test("returns validated answer output and reports provider usage", async () => {
    const srv = serve(() => chatJson("owned-model", answerPayload("Grounded answer.")));
    let observed: unknown;
    const out = await callAgent(srv.url, {
      usageObserved: (u) => {
        observed = u;
      },
    });
    expect(out).toEqual({ kind: "answer", message: "Grounded answer.", citations: [] });
    expect(observed).toMatchObject({
      source: "native-provider",
      coverage: "complete",
      inputTokens: 10,
      outputTokens: 5,
    });
  });

  test("executes searchProject/readProject tool loop with deduplication and citations", async () => {
    const ticketId = crypto.randomUUID();
    const searches: string[] = [];
    const reads: string[] = [];
    const srv = serve((_req, step) => {
      if (step === 1) {
        return chatJson("owned-model", null, [
          { id: "c1", name: "searchProject", args: { query: "export" } },
          { id: "c2", name: "searchProject", args: { query: "export" } },
        ]);
      }
      if (step === 2) {
        return chatJson("owned-model", null, [
          {
            id: "c3",
            name: "readProject",
            args: { source: "ticket", id: ticketId, offset: 0, expectedVersion: 1 },
          },
        ]);
      }
      return chatJson(
        "owned-model",
        answerPayload("Invoice export is planned.[^1]", [
          { source: "ticket", id: ticketId, label: "Invoice Export", reference: 1 },
        ]),
      );
    });
    const out = await callAgent(srv.url, {
      research: {
        search: async (q) => {
          searches.push(q);
          return [{ source: "ticket", id: ticketId, label: "Invoice Export", excerpt: "CSV" }];
        },
        read: async (source, id) => {
          reads.push(`${source}:${id}`);
          return {
            source,
            id,
            label: "Invoice Export",
            excerpt: "CSV",
            body: "Full ticket body",
            version: 1,
            truncated: false,
            nextOffset: null,
            relationships: [],
          };
        },
      },
    });
    expect(searches).toEqual(["export"]);
    expect(reads).toEqual([`ticket:${ticketId}`]);
    expect(out.kind).toBe("answer");
    expect(out.citations).toHaveLength(1);
  });

  test("supports requirements interview mode with auto-loaded interview skill and custom-answer guarantee", async () => {
    const loaded: string[] = [];
    const revId = crypto.randomUUID();
    const srv = serve(async (req) => {
      const body = (await req.json()) as { messages: Array<{ role: string; content: string }> };
      expect(body.messages[0]?.content).toContain("requirements-interview");
      return chatJson(
        "owned-model",
        JSON.stringify({
          output: {
            kind: "question",
            message: "One quick question.",
            citations: [],
            question: {
              type: "single-select",
              prompt: "Format?",
              allowCustom: false,
              options: [
                { id: "csv", label: "CSV", description: "Plain text" },
                { id: "pdf", label: "PDF", description: "Formatted" },
              ],
            },
          },
        }),
      );
    });
    const out = await callAgent(srv.url, {
      requirementsInterview: true,
      skills: [
        {
          id: revId,
          revision: 1,
          digest: "a".repeat(64),
          content: requirementsInterviewSkill,
        },
      ],
      skillsLoaded: async (ids) => {
        loaded.push(...ids);
      },
    });
    expect(loaded).toEqual([revId]);
    expect(out.kind).toBe("question");
    if (out.kind === "question" && out.question.type === "single-select") {
      expect(out.question.allowCustom).toBe(true);
    }
  });

  test("technical design mode enforces discovered-path code reading and returns technical-design", async () => {
    const commitSha = "a".repeat(40);
    const projectID = crypto.randomUUID();
    const srv = serve((_req, step) => {
      if (step === 1) {
        return chatJson("owned-model", null, [
          { id: "c1", name: "findCode", args: { query: "export" } },
        ]);
      }
      if (step === 2) {
        return chatJson("owned-model", null, [
          {
            id: "c2",
            name: "readCode",
            args: { commitSha, path: "src/export.ts", startLine: 1, lineCount: 40 },
          },
        ]);
      }
      const output: ProjectAgentOutput = {
        kind: "technical-design",
        message: "Technical design ready.",
        citations: [
          {
            source: "code",
            id: projectID,
            label: "src/export.ts",
            commitSha,
            path: "src/export.ts",
            reference: 1,
          },
        ],
        design: planningDesign,
      };
      return chatJson("owned-model", JSON.stringify({ output }));
    });
    const out = await callAgent(srv.url, {
      technicalPlanning: {
        requestId: crypto.randomUUID(),
        requirementRevisionId: crypto.randomUUID(),
        documentId: crypto.randomUUID(),
        previousDesignId: null,
        sourceCommit: commitSha,
      },
      prompt: planningProduct.summary,
      research: {
        ...baseRes,
        code: {
          projectID,
          paths: async () => ({ commitSha, paths: ["src/export.ts"], truncated: false }),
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
    expect(out.kind).toBe("technical-design");
    expect(srv.hits()).toBe(3);
  });

  test("rejects malformed structured output with ProjectAgentOutputError", async () => {
    const srv = serve(() => chatJson("owned-model", "not valid json"));
    await expect(callAgent(srv.url)).rejects.toBeInstanceOf(ProjectAgentOutputError);
  });

  test("delivers answer to answerText callback", async () => {
    const srv = serve(() => sseChat("owned-stream", answerPayload("Streamed hello.")));
    const direct: string[] = [];
    const out = await callAgent(srv.url, {
      runId: crypto.randomUUID(),
      modelId: "owned-stream",
      answerText: async (t) => {
        direct.push(t);
      },
    });
    expect(out.message).toBe("Streamed hello.");
    expect(direct).toEqual(["Streamed hello."]);
  });

  test("stream runtime fans out progress events across subscribers", async () => {
    const rt = createProjectStreamRuntime();
    cleanups.push(() => rt.shutdown());
    const runId = crypto.randomUUID();
    const received: { phase: string; completedLookups: number }[] = [];
    const unsub = await rt.subscribeProgress(runId, (v) => received.push(v));
    cleanups.push(unsub);
    await rt.publishProgress(runId, { phase: "searching", completedLookups: 0 });
    await rt.publishProgress(runId, { phase: "reading", completedLookups: 3 });
    expect(received).toEqual([
      { phase: "searching", completedLookups: 0 },
      { phase: "reading", completedLookups: 3 },
    ]);
  });
});

describe("research context compaction", () => {
  type Prompt = Parameters<typeof compactResearchPrompt>[0];
  const commitSha = "a".repeat(40);
  const sourceStep = (id: string, body: string): Prompt => [
    {
      role: "assistant",
      content: [
        {
          type: "tool-call",
          id,
          name: "readCode",
          input: { commitSha, path: `src/${id}.ts`, startLine: 1, lineCount: 80 },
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
              commitSha,
              startLine: 1,
              lineCount: 80,
              truncated: false,
            },
          },
        },
      ],
    },
  ];

  test("compacts older readCode outputs while retaining latest read and enforcing abort/bounds", () => {
    const big = "x".repeat(270_000);
    const prompt: Prompt = [
      { role: "system", content: "System" },
      { role: "user", content: [{ type: "text", text: "Check files" }] },
      ...sourceStep("old", big),
      ...sourceStep("latest", "export const latest = true;"),
    ];
    const compacted = prepareResearchPrompt(prompt, AbortSignal.timeout(1000));
    expect(nativeInputSize({ messages: compacted, systemMessages: [] }).textBytes).toBeLessThan(
      256 * 1024,
    );
    expect(JSON.stringify(compacted)).toContain("latest = true");
    expect(JSON.stringify(compacted)).toContain("sourceTextOmittedFromPrompt");

    const aborted = new AbortController();
    aborted.abort(new Error("Cancelled"));
    expect(() => prepareResearchPrompt(prompt, aborted.signal)).toThrow("Cancelled");
  });
});
