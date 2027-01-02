import { describe, expect, test } from "bun:test";
import { type ExecutableTool, tool } from "@opencode/ai";
import { z } from "zod";
import type { createDatabase } from "#db/client";
import { installationSetting } from "#db/schema";
import { isStructuredOutputFailure } from "#domain/conversation";
import {
  chatCompletionResponse,
  createMockOpenAIServer,
  uid,
  withEnv,
} from "../../../../../test/fixtures/integration-helpers";
import {
  type connectRemoteMCP,
  MCP_LIMITS,
  type ResolvedMCP,
} from "../../integrations/mcp/controller";
import { admitTokenUsageIn } from "../../platform/usage/api";
import { TokenQuotaError } from "../../platform/usage/policy";
import type { ConversationEntry } from "../conversations/store";
import { installationPlanningConnection } from "../models/api";
import {
  addRemoteMCPTools,
  createStreamingOutputMessageExtractor,
  extractStreamingOutputMessage,
  generateProjectResponse,
  ProjectAgentOutputError,
  parseProjectAgentOutput,
  projectAgentProviderOutputFor,
} from "./adapter";
import {
  buildProjectModelContext,
  buildProjectModelMessages,
  ProjectContextLimitError,
  projectContextByteLimit,
} from "./context";
import { createKabiroTools } from "./tools";
import {
  canAdvanceInterviewRound,
  connectPlanningMCPs,
  isRequirementsInterview,
  mcpToolNames,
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
  test.each(["setup_scan", "setup_validate"] as const)(
    "%s is read-only and authorized",
    async (name) => {
      let authorized = 0;
      let scanned: string[] = [];
      const tools = createKabiroTools({
        database: { db: {} } as ReturnType<typeof createDatabase>,
        turn: {
          id: uid(),
          kind: "plan",
          projectId: "project",
          ticketId: null,
          conversationId: null,
          userId: "user",
        },
        signal: new AbortController().signal,
        authorize: async () => {
          authorized++;
        },
        requireDevelopment: async () => {},
        listRepoPaths: async (user, project) => {
          scanned = [user, project];
          return ["src/main.go"];
        },
      });
      const result = await tools[name]?.execute(
        name === "setup_scan"
          ? {}
          : {
              files: [
                {
                  path: ".kabiro/system.json",
                  content: JSON.stringify({
                    version: 1,
                    languageServers: { go: { command: ["gopls"] } },
                  }),
                },
              ],
            },
      );
      expect(authorized).toBe(1);
      if (name === "setup_scan") {
        expect(scanned).toEqual(["user", "project"]);
        expect(result).toMatchObject({ detectedLanguages: ["go"] });
      } else {
        expect(scanned).toEqual([]);
        expect(result).toEqual({ valid: true, errors: [] });
      }
    },
  );
  test.each(["hidden", "revoked"] as const)(
    "Contributor cannot scan repository source: %s",
    async (scenario) => {
      let scanned = false;
      const tools = createKabiroTools({
        database: { db: {} } as ReturnType<typeof createDatabase>,
        turn: {
          id: uid(),
          kind: "plan",
          projectId: "project",
          ticketId: null,
          conversationId: null,
          userId: "contributor",
        },
        signal: new AbortController().signal,
        authorize: async () => {},
        developmentAccess: scenario !== "hidden",
        requireDevelopment: async () => {
          throw new Error("Developer access required");
        },
        listRepoPaths: async () => {
          scanned = true;
          return [];
        },
      });
      if (scenario === "hidden") expect(tools["setup_scan"]).toBeUndefined();
      else
        await expect(tools["setup_scan"]?.execute({})).rejects.toThrow("Developer access required");
      expect(scanned).toBe(false);
    },
  );
  test.each(["sanitized", "long", "duplicate", "reserved"] as const)(
    "MCP tool names remain bounded and collision-safe: %s",
    (scenario) => {
      const catalog =
        scenario === "long"
          ? [{ serverKey: "s".repeat(64), name: "t".repeat(90) }]
          : scenario === "duplicate"
            ? [
                { serverKey: "server", name: "read" },
                { serverKey: "server", name: "read" },
              ]
            : [
                { serverKey: "server", name: "a.b" },
                { serverKey: "server", name: "a_b" },
              ];
      if (scenario === "reserved")
        catalog.push({
          serverKey: "server",
          name: mcpToolNames(catalog)[0]?.slice("mcp_server_".length) ?? "reserved",
        });
      const names = mcpToolNames(catalog);
      expect(names).toEqual(mcpToolNames(catalog));
      expect(new Set(names).size).toBe(names.length);
      for (const name of names) {
        expect(name.length).toBeLessThanOrEqual(64);
        expect(name).toMatch(/^[a-zA-Z0-9_-]+$/);
      }
      const original = tool({
        name: names[0] as string,
        description: "original",
        input: z.object({}),
        execute: async () => "original",
      });
      const replacement = tool({
        name: names[0] as string,
        description: "replacement",
        input: z.object({}),
        execute: async () => "replacement",
      });
      const merged: Record<string, ExecutableTool> = { [original.name]: original };
      addRemoteMCPTools(merged, [replacement]);
      expect(merged[original.name]).toBe(original);
    },
  );

  test.each(["caps", "schema", "description", "failure"] as const)(
    "remote MCP startup and catalog bounds: %s",
    async (scenario) => {
      const entries: ResolvedMCP[] = Array.from(
        { length: scenario === "caps" ? 12 : 4 },
        (_, index) => ({
          id: String(index),
          content: {
            key: `server-${index}`,
            name: "Server",
            description: "Tools",
            provider: "custom",
            endpoint: "https://example.com/mcp",
            roles: ["planning"],
            authType: "none",
          },
          headers: {},
        }),
      );
      let inFlight = 0,
        peak = 0,
        starts = 0;
      const connect = async (entry: ResolvedMCP) => {
        starts++;
        inFlight++;
        peak = Math.max(peak, inFlight);
        await Promise.resolve();
        await Promise.resolve();
        inFlight--;
        if (scenario === "failure" && entry.id === "0") throw new Error("offline");
        return {
          client: { callTool: async () => ({ content: [] }), close: async () => {} },
          tools: Array.from({ length: scenario === "caps" ? 40 : 2 }, (_, index) => ({
            name: `tool-${index}`,
            description: "d".repeat(1500),
            inputSchema: {
              type: "object",
              properties: {},
              ...(scenario === "schema" && index === 0
                ? { description: "x".repeat(16 * 1024) }
                : {}),
            },
          })),
        } as unknown as Awaited<ReturnType<typeof connectRemoteMCP>>;
      };
      const result = await connectPlanningMCPs(entries, AbortSignal.timeout(3000), connect);
      expect(peak).toBeLessThanOrEqual(MCP_LIMITS.concurrency);
      expect(starts).toBeLessThanOrEqual(8);
      expect(result.tools.length).toBeLessThanOrEqual(64);
      expect(result.clients).toHaveLength(scenario === "caps" ? 8 : scenario === "failure" ? 3 : 4);
      if (scenario === "caps") expect(result.tools).toHaveLength(64);
      if (scenario === "schema") expect(result.tools).toHaveLength(4);
      for (const entry of result.tools) {
        expect(entry.description.length).toBeLessThanOrEqual(1024);
        expect(Buffer.byteLength(JSON.stringify(entry.input))).toBeLessThanOrEqual(16 * 1024);
      }
      await Promise.all(result.clients.map((remote) => remote.client.close()));
    },
  );
  test.each(["success", "missing", "bounded", "admission", "abort", "quota"] as const)(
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
                      mode === "bounded" || mode === "quota"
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
      const quotaDb = {
        select: (columns: Record<string, unknown>) => ({
          from: (table: unknown) => ({
            where: async () =>
              table === installationSetting
                ? [{ payload: { policy: { monthlyTokens: mode === "quota" ? 2 : null } } }]
                : "tokens" in columns
                  ? [{ tokens: String(recorded) }]
                  : [],
          }),
        }),
      };
      if (mode === "abort") abort.abort();
      try {
        const response = generateProjectResponse({
          mode: "plan",
          modelId: "kabiro-test",
          connection: { provider: "openai", baseURL: model.baseURL, apiKey: "test" },
          prompt: "Help plan",
          history: [],
          signal: abort.signal,
          admitStep: () => admitTokenUsageIn(quotaDb as never, "project"),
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
        else if (mode === "quota") await expect(response).rejects.toBeInstanceOf(TokenQuotaError);
        else await expect(response).rejects.toBeDefined();
        const expected =
          mode === "bounded"
            ? 20
            : mode === "quota"
              ? 2
              : mode === "success" || mode === "missing"
                ? 1
                : 0;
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
    const inc = createStreamingOutputMessageExtractor();
    let streamed: string | undefined;
    for (let i = 0; i < raw.length; i += 3) streamed = inc.push(raw.slice(i, i + 3));
    expect(streamed).toBe(expected);
  });

  test("buildProjectModelMessages preserves append-only KV-cache prefix across turns", () => {
    const u1 = mkEntry(1, { actor: "user", kind: "user-message", body: "Design auth" });
    const a1 = mkEntry(2, { actor: "project-agent", kind: "agent-message", body: "Use sessions" });
    const u2 = mkEntry(3, { actor: "user", kind: "user-message", body: "Add OIDC" });
    const a2 = mkEntry(4, { actor: "project-agent", kind: "agent-message", body: "Added OIDC" });
    const u3 = mkEntry(5, { actor: "user", kind: "user-message", body: "Review limits" });
    const turn2 = buildProjectModelMessages({
      prompt: u2.body,
      inputEntryId: u2.id,
      history: [u1, a1, u2],
      projectContext: {
        project: { id: "p1", name: "Demo", defaultBranch: "main" },
        relationships: [],
        projectPulse: { runningWorkers: [{ ticketId: "t1" }], needsYou: [], openTickets: [] },
      },
    });
    const turn3 = buildProjectModelMessages({
      prompt: u3.body,
      inputEntryId: u3.id,
      history: [u1, a1, u2, a2, u3],
      projectContext: {
        project: { id: "p1", name: "Demo", defaultBranch: "main" },
        relationships: [],
        projectPulse: { runningWorkers: [{ ticketId: "t2" }], needsYou: [], openTickets: [] },
      },
    });
    expect(turn2[0]).toEqual(turn3[0]);
    expect(turn2[1]).toEqual(turn3[1]);
    expect(turn2[0]?.content).not.toContain("projectPulse");
    expect(turn2.at(-1)?.content).toContain("t1");
    expect(turn3.at(-1)?.content).toContain("t2");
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

    await withEnv({ KABIRO_MODEL_API_KEY: undefined }, () =>
      expect(installationPlanningConnection).toThrow("not configured"),
    );
  });
});
