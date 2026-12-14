import { describe, expect, test } from "bun:test";
import { ErrorCategory, ErrorDomain, MastraError } from "@mastra/core/error";
import type postgres from "postgres";
import { ZodError, z } from "zod";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import type { AgentTurnCommand } from "#domain/agent-execution";
import type { ModelConnectionReference, ModelRole } from "#domain/models";
import { planningDesign } from "../../../../../test/fixtures/technical-planning";
import { CommandError } from "../../shared/command-error";
import type { ConversationEntry } from "../conversations/store";
import { installationPlanningConnection } from "../models/resolver";
import { projectAgentStructuredOutput } from "./adapter";
import {
  compressOmittedBackground,
  ProjectContextLimitError,
  projectContextByteLimit,
  projectModelContext,
} from "./context";
import type { ConversationStreamEvent, ConversationView } from "./contracts";
import { createProjectAgentController } from "./controller";
import { projectResponseStream } from "./response-stream";
import { createConversationService } from "./service";
import {
  isStructuredOutputFailure,
  ProjectAgentOutputError,
  parseProjectAgentOutput,
  projectAgentProviderOutputFor,
} from "./structured-output";
import { type ProjectTurnAdmissionDeps, resolveTechnicalDesignModel } from "./turn-admission";
import {
  canAdvanceInterviewRound,
  isRequirementsInterview,
  resolveEnvTechnicalConnection,
  resolveResponseLocale,
} from "./turn-execution";
import { stripUnsupportedCitationReferences } from "./turn-publication";

const uid = () => crypto.randomUUID();
const mkEntry = (
  ordinal: number,
  overrides: Partial<ConversationEntry> = {},
): ConversationEntry => ({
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
  ...overrides,
});
const bgEntries = (n: number, start: number, body: string) =>
  Array.from({ length: n }, (_, i) =>
    mkEntry(i + start, { actor: "project-agent", kind: "agent-message", body }),
  );
async function withEnv<T>(values: Record<string, string | undefined>, run: () => T | Promise<T>) {
  const prev = new Map(Object.keys(values).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(values))
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  try {
    return await run();
  } finally {
    for (const [k, v] of prev)
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
  }
}
async function drain<T>(reader: ReadableStreamDefaultReader<T>): Promise<T[]> {
  const out: T[] = [];
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) return out;
    out.push(chunk.value);
  }
}

describe("citations", () => {
  test.each([
    ["First claim.[^2] Second claim.[^5]", [2, 5], "First claim.[^2] Second claim.[^5]"],
    ["Unsupported conclusion.[^1]", [], "Unsupported conclusion."],
    ["Unsupported conclusion [^1].", [], "Unsupported conclusion."],
    ["Claim one [^1] and claim two[^2].", [2], "Claim one and claim two[^2]."],
    ["Claim [^1][^2].", [], "Claim."],
    ["Claim [^1][^2][^3].", [3], "Claim [^3]."],
    ["[^1] Leading claim.[^2]", [2], "Leading claim.[^2]"],
    [
      "Line one.[^1]\nUse `[^1]` in Markdown.\n```md\nExample[^1] and [^2]\n```\nLine two.[^2]",
      [2],
      "Line one.\nUse `[^1]` in Markdown.\n```md\nExample[^1] and [^2]\n```\nLine two.[^2]",
    ],
    ["[^1]", [], ""],
  ] as const)("stripUnsupportedCitationReferences case %#", (input, refs, expected) => {
    expect(
      stripUnsupportedCitationReferences(
        input,
        refs.map((reference) => ({ reference })),
      ).trim(),
    ).toBe(expected);
  });
});

describe("context projection & compression", () => {
  const bg = (ordinal: number, body: string, overrides: Partial<ConversationEntry> = {}) =>
    mkEntry(ordinal, {
      kind: "agent-message",
      actor: "project-agent",
      body,
      citations: [{ source: "knowledge", id: uid(), label: `Guide ${ordinal}` }],
      createdAt: "2026-12-03T00:00:00Z",
      ...overrides,
    });

  test.each([
    ["empty list", [], 1024],
    ["budget below minimum threshold", [bg(1, "Note")], 128],
    ["whitespace-only entry without citations", [bg(1, "   ", { citations: [] })], 1024],
  ] as const)("compressOmittedBackground returns undefined for %s", (_n, omitted, maxBytes) => {
    expect(compressOmittedBackground({ omitted: [...omitted], maxBytes })).toBeUndefined();
  });

  test("compressOmittedBackground preserves decisions/questions under UTF-8 budgets and formats citations", () => {
    const omitted = [
      bg(1, `Early verbose prose ${"alpha ".repeat(80)}`),
      bg(2, "Open question: should magic-link TTL be 15 minutes?", {
        kind: "question",
        payload: { question: { id: "ttl" } },
      }),
      bg(3, `More verbose prose ${"beta ".repeat(80)}`),
      bg(4, "Decision: enforce 15-minute TTL and single-use tokens.", {
        kind: "answer",
        actor: "user",
        citations: [],
      }),
      bg(5, "Recent note about Better Auth session storage (äöüß 界)."),
    ];
    const first = compressOmittedBackground({ omitted, maxBytes: 512 });
    expect(first).toBeDefined();
    expect(first).toBe(compressOmittedBackground({ omitted, maxBytes: 512 }));
    expect(Buffer.byteLength(first ?? "")).toBeLessThanOrEqual(512);
    for (const s of ["#2 [question]", "magic-link TTL", "#4 [answer]", "enforce 15-minute TTL"])
      expect(first).toContain(s);
    expect(first?.indexOf("#2 [question]")).toBeLessThan(first?.indexOf("#4 [answer]") ?? -1);

    expect(
      compressOmittedBackground({
        omitted: [
          bg(1, "Verified Better Auth handles `/api/auth/*`."),
          bg(2, "Checked passwordless magic link TTL options."),
        ],
      }),
    ).toBe(
      "- #1 [agent-message] (knowledge:Guide 1): Verified Better Auth handles `/api/auth/*`.\n" +
        "- #2 [agent-message] (knowledge:Guide 2): Checked passwordless magic link TTL options.",
    );
  });

  test("projectModelContext preserves identity, frozen context/studio, long interviews, custom answers, bounds, and pinned events", () => {
    const prior = mkEntry(1, { body: "yes" });
    const focus = {
      studio: "system" as const,
      kind: "service" as const,
      id: "service:orders-api",
      label: "orders-api",
      subtitle: "v1.4.2 · 1 err",
    };
    const cur = mkEntry(2, {
      body: "yes",
      payload: {
        commandId: "operational-not-for-model",
        ticketContext: { title: "Current title" },
        projectContext: { project: { id: "frozen-project" } },
        studioFocus: focus,
      },
    });
    const d1 = JSON.parse(
      projectModelContext({ prompt: "yes", history: [prior, cur], inputEntryId: cur.id }),
    );
    expect([
      d1.conversation.length,
      d1.conversation[0].id,
      d1.currentInput.id,
      d1.currentInput.text,
      d1.frozenTicket.title,
      d1.frozenProject.project.id,
      JSON.stringify(d1).includes("operational-not-for-model"),
    ]).toEqual([1, prior.id, cur.id, "yes", "Current title", "frozen-project", false]);
    expect(d1.frozenStudio).toEqual(focus);

    const q = mkEntry(1, {
      actor: "project-agent",
      kind: "question",
      body: "Who?",
      payload: {
        question: { options: [{ id: "reader", label: "Reader", description: "Read only" }] },
      },
    });
    const a = mkEntry(2, {
      kind: "answer",
      body: "Reader",
      inReplyToEntryId: q.id,
      payload: { selectedOptionIds: ["reader"], customText: "" },
    });
    const prop = mkEntry(33, {
      kind: "requirement",
      actor: "project-agent",
      body: "Proposal",
      payload: { requirement: { summary: "read only" } },
      citations: [{ source: "ticket", id: uid(), label: "Intent" }],
    });
    const corr = mkEntry(34, { body: "Correction: editors may change their own name" });
    const d2 = JSON.parse(
      projectModelContext({
        prompt: corr.body,
        inputEntryId: corr.id,
        history: [q, a, ...Array.from({ length: 30 }, (_, i) => mkEntry(i + 3)), prop, corr],
      }),
    );
    expect([
      d2.conversation.find((e: { id: string }) => e.id === a.id).payload.selectedOptionIds,
      d2.conversation[0].payload.question.options[0].description,
      d2.conversation.filter((e: { actor: string }) => e.actor === "user").length,
      d2.conversation.at(-1).citations,
      d2.currentInput.text,
    ]).toEqual([["reader"], "Read only", 31, prop.citations, corr.body]);

    const bounded = projectModelContext({
      prompt: "Continue",
      history: bgEntries(10, 1, "界".repeat(20_000)),
    });
    expect(Buffer.byteLength(bounded)).toBeLessThanOrEqual(projectContextByteLimit);
    expect(JSON.parse(bounded).omittedBackgroundEntries).toBeGreaterThan(0);
    expect(() =>
      projectModelContext({
        prompt: "Continue",
        history: [mkEntry(1, { body: "界".repeat(40_000) })],
      }),
    ).toThrow(ProjectContextLimitError);

    const custom = mkEntry(2, {
      kind: "answer",
      body: "CURRENT_CUSTOM_SENTINEL",
      inReplyToEntryId: "question-id",
      payload: { selectedOptionIds: [], customText: "CURRENT_CUSTOM_SENTINEL" },
    });
    const customCtx = projectModelContext({
      prompt: custom.body,
      history: [custom],
      inputEntryId: custom.id,
    });
    expect([
      customCtx.split("CURRENT_CUSTOM_SENTINEL").length,
      JSON.parse(customCtx).currentInput.inReplyToEntryId,
      JSON.parse(customCtx).currentInput.answer.hasCustomText,
    ]).toEqual([2, "question-id", true]);

    for (const [actor, key, val, bgCount, chunk] of [
      [
        "system" as const,
        "kabiroAction",
        { kind: "create-ticket", result: { id: uid(), state: "ready" } },
        10,
        "Background".repeat(10_000),
      ],
      [
        "project-agent" as const,
        "workerBroadcast",
        { ticketId: uid(), gate: "blocked", gateKey: "blocked:1", summary: "missing REDIS_URL" },
        12,
        "Ordinary prose ".repeat(2_000),
      ],
    ] as const) {
      const pinned = mkEntry(1, {
        actor,
        kind: "agent-message",
        body: "Pinned",
        payload: { [key]: val },
      });
      const d = JSON.parse(
        projectModelContext({
          prompt: "Follow up",
          history: [pinned, ...bgEntries(bgCount, 2, chunk)],
        }),
      );
      if (bgCount === 10) expect(d.omittedBackgroundEntries).toBeGreaterThan(0);
      expect(d.conversation.find((v: { id: string }) => v.id === pinned.id)?.payload[key]).toEqual(
        val,
      );
    }
  });
});

describe("structured output & diagnostics", () => {
  const id = uid();
  const out = (output: unknown) => ({ output });
  const ans = (citation: unknown) =>
    out({ kind: "answer", message: "Fact.[^1]", citations: [citation] });
  const choiceQ = (type: "single-select" | "multi-select", allowCustom = true) => ({
    type,
    prompt: "Choose?",
    options: [
      { id: "a", label: "A", description: "First." },
      { id: "b", label: "B", description: "Second." },
    ],
    allowCustom,
  });
  const techVal = (message: string, citations: unknown[] = []) =>
    out({ kind: "technical-design", message, design: planningDesign, citations });

  test("interview schema, custom choices, citations, epic refinements, and Technical Planning gate", () => {
    const iv = projectAgentProviderOutputFor(true);
    const free = { type: "free-text", prompt: "Which?", placeholder: "Describe" };
    const promiseOnly = out({ kind: "answer", message: "Will prepare.", citations: [] });
    for (const bad of [
      out({ kind: "question", question: free }),
      out({ kind: "round", questions: [free] }),
      promiseOnly,
    ])
      expect(iv.safeParse(bad).success).toBe(false);
    expect(() => parseProjectAgentOutput(promiseOnly, false, true)).toThrow();
    expect(parseProjectAgentOutput(promiseOnly).kind).toBe("answer");

    for (const ok of [
      out({ kind: "question", question: choiceQ("single-select") }),
      out({ kind: "question", question: choiceQ("multi-select") }),
      out({
        kind: "question",
        message: "One decision.",
        question: choiceQ("single-select"),
        citations: [],
      }),
      out({
        kind: "requirement",
        message: "Confirm.",
        ticket: { title: "Native checks", description: "" },
        requirement: { summary: "ARM64 and AMD64.", acceptanceCriteria: ["Pass."], nonGoals: [] },
        citations: [],
      }),
    ])
      expect(iv.safeParse(ok).success).toBe(true);

    const choices = (["single-select", "multi-select"] as const).map((t) => choiceQ(t, false));
    for (const question of choices) {
      const r = parseProjectAgentOutput(out({ kind: "question", question }));
      expect(r.kind).toBe("question");
      if (r.kind === "question")
        expect(r.question).toMatchObject({ ...question, allowCustom: true });
    }
    const round = parseProjectAgentOutput(out({ kind: "round", questions: [...choices, free] }));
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

    expect(() =>
      parseProjectAgentOutput(
        out({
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
        }),
      ),
    ).toThrow("Reuse each Ticket once");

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
      parseProjectAgentOutput(
        techVal(longMsg, [{ ...code, id: "https://docs.example.com" }]),
        true,
      ),
    ).toThrow();
  });

  test.each([
    [{ id: "STRUCTURED_OUTPUT_SCHEMA_VALIDATION_FAILED", details: { private: "x" } }, true],
    [{ id: "STRUCTURED_OUTPUT_OBJECT_UNDEFINED" }, true],
    [z.string().safeParse(1).error, true],
    [new Error("Connection lost"), false],
    [{ id: "API_CALL_ERROR", statusCode: 503 }, false],
  ] as const)("isStructuredOutputFailure case %#", (v, exp) => {
    expect(isStructuredOutputFailure(v)).toBe(exp);
  });

  test("redacted diagnostics bound issues and strip private provider payloads", () => {
    const cause = z.object({ design: z.string() }).safeParse({ design: 1 }).error;
    const err = new ProjectAgentOutputError(
      {
        id: "STRUCTURED_OUTPUT_SCHEMA_VALIDATION_FAILED",
        cause,
        details: { value: JSON.stringify(out({ kind: "answer", message: 42, citations: [] })) },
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
      .safeParse({ design: { validation: Array.from({ length: 200 }, () => ({ check: 42 })) } });
    const bigErr = new ProjectAgentOutputError(big.error);
    expect([
      bigErr.diagnostic.includes("design.validation.0.check: invalid_type"),
      bigErr.diagnostic.length <= 1024,
      bigErr.retainedMessage.length < 2000,
    ]).toEqual([true, true, true]);

    for (const [val, diag] of [
      [
        JSON.stringify(
          out({ kind: "answer", message: { p: "private-provider-content" }, citations: [] }),
        ),
        "output.message: invalid_type",
      ],
      ["not JSON, private-provider-content", "STRUCTURED_OUTPUT_SCHEMA_VALIDATION_FAILED"],
      ["private-provider-content".repeat(20_000), "STRUCTURED_OUTPUT_SCHEMA_VALIDATION_FAILED"],
      [
        JSON.stringify(out({ kind: "answer", message: "private-provider-content", citations: [] })),
        "STRUCTURED_OUTPUT_SCHEMA_VALIDATION_FAILED",
      ],
    ] as const) {
      const nat = new MastraError({
        id: "STRUCTURED_OUTPUT_SCHEMA_VALIDATION_FAILED",
        domain: ErrorDomain.AGENT,
        category: ErrorCategory.SYSTEM,
        text: "SDK validation failed with private-provider-content",
        details: { value: val },
      });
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
});

describe("interview intent, locale & turn admission", () => {
  const ids = {
    commandId: uid(),
    projectId: uid(),
    createdBy: uid(),
    conversationId: uid(),
    ticketId: uid(),
    questionEntryId: uid(),
  };
  const mk = (
    ordinal: number,
    kind: ConversationEntry["kind"],
    payload: Record<string, unknown> = {},
  ) =>
    mkEntry(ordinal, {
      id: kind === "question" ? ids.questionEntryId : uid(),
      kind,
      actor: kind === "user-message" ? "user" : "project-agent",
      body: "Source text is not task authority",
      payload,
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

  type LocaleArgs = Parameters<typeof resolveResponseLocale>;
  test.each<[string, LocaleArgs[0], LocaleArgs[1], LocaleArgs[2], "de" | "en" | undefined]>([
    [
      "command overrides request/history",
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
      "invalid locale resolves to undefined",
      { ...ids, kind: "project-message", ticketId: null, text: "Hi" },
      mk(1, "user-message", { locale: "fr" }),
      [mk(1, "user-message", { locale: "fr" })],
      undefined,
    ],
  ])("resolveResponseLocale: %s", (_n, cmd, req, hist, exp) => {
    expect(resolveResponseLocale(cmd, req, hist)).toBe(exp);
  });

  const scope = { projectID: uid(), userID: uid() };
  const tx = {} as DatabaseTransaction;
  const buildC: ModelConnectionReference = { connectionID: uid(), version: 2 };
  const planC: ModelConnectionReference = { connectionID: uid(), version: 1 };

  test.each([
    [
      { build: buildC, planning: planC },
      false,
      {},
      { modelId: "gpt-6.1-sol", modelConnection: buildC },
      ["build"],
    ],
    [
      { planning: planC },
      false,
      { KABIRO_AGENT_MODEL_ID: "gpt-6.1-sol", KABIRO_MODEL_API_KEY: "k" },
      { modelId: "gpt-6-luna", modelConnection: planC },
      ["planning"],
    ],
    [
      { build: buildC, planning: planC },
      true,
      {},
      { modelId: "gpt-6-luna", modelConnection: planC },
      ["build", "planning"],
    ],
    [
      {},
      false,
      { KABIRO_AGENT_MODEL_ID: "gpt-6.1-sol", KABIRO_MODEL_API_KEY: "k" },
      { modelId: "gpt-6.1-sol" },
      ["build"],
    ],
    [
      {},
      false,
      { KABIRO_AGENT_MODEL_ID: undefined, KABIRO_MODEL_API_KEY: "k" },
      { modelId: "gpt-6-luna" },
      ["planning"],
    ],
  ] as const)(
    "resolveTechnicalDesignModel case %#",
    async (refs, buildErr, env, expected, roles) => {
      const resolved: ModelRole[] = [];
      const deps = {
        modelSettings: {
          resolve: async (role: ModelRole) => {
            resolved.push(role);
            if (role === "build" && buildErr) throw new CommandError("unavailable", "Unapproved");
            return role === "build" ? "gpt-6.1-sol" : "gpt-6-luna";
          },
        },
        modelConnections: {
          reference: async (role: "planning" | "build") =>
            (refs as Partial<Record<"planning" | "build", ModelConnectionReference>>)[role],
        },
      } as unknown as Pick<ProjectTurnAdmissionDeps, "modelSettings" | "modelConnections">;
      expect(await withEnv(env, () => resolveTechnicalDesignModel(deps, tx, scope))).toEqual(
        expected,
      );
      expect(resolved).toEqual([...roles]);
    },
  );

  test("resolveEnvTechnicalConnection selects Coding vs Planning env connection", async () => {
    await withEnv(
      {
        KABIRO_AGENT_MODEL_ID: "gpt-6.1-sol",
        KABIRO_PROJECT_AGENT_MODEL: "gpt-6-luna",
        KABIRO_MODEL_PROVIDER: "openai",
        KABIRO_MODEL_BASE_URL: "https://coding.kabiro.test/v1/",
        KABIRO_MODEL_API_KEY: "coding-key",
        KABIRO_PLANNING_MODEL_PROVIDER: "anthropic",
        KABIRO_PLANNING_MODEL_BASE_URL: "https://planning.kabiro.test/v1/",
        KABIRO_PLANNING_MODEL_API_KEY: "planning-key",
      },
      () => {
        expect(resolveEnvTechnicalConnection("gpt-6.1-sol")).toEqual({
          provider: "openai",
          baseURL: "https://coding.kabiro.test/v1",
          apiKey: "coding-key",
        });
        expect(resolveEnvTechnicalConnection("gpt-6-luna")).toEqual({
          provider: "anthropic",
          baseURL: "https://planning.kabiro.test/v1",
          apiKey: "planning-key",
        });
      },
    );
  });
});

describe("controller recovery & planning config", () => {
  test("unconfigured planning model fails 503 and structured output wraps Plan mode output", async () => {
    await withEnv(
      { KABIRO_MODEL_API_KEY: undefined, KABIRO_PLANNING_MODEL_API_KEY: undefined },
      () => {
        expect(installationPlanningConnection).toThrow("The Planning model is not configured");
        let err: unknown;
        try {
          installationPlanningConnection();
        } catch (c) {
          err = c;
        }
        expect(err).toMatchObject({ code: "unavailable", status: 503 });
      },
    );
    const schema = z.toJSONSchema(projectAgentStructuredOutput);
    expect([schema.type, "output" in (schema.properties ?? {})]).toEqual(["object", true]);
    const output = {
      kind: "question" as const,
      message: "One decision.",
      citations: [],
      question: { type: "free-text" as const, prompt: "What?", placeholder: "Describe" },
    };
    expect(projectAgentStructuredOutput.parse({ output }).output).toEqual(output);
  });

  test("Project recovery joins its outstanding DB observation without dispatching replacement work", async () => {
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    let queries = 0;
    const client = Object.assign(
      async () => {
        throw new Error("Must use Drizzle driver");
      },
      {
        unsafe: () => ({
          values: async () => {
            if (++queries === 1) return [["owned-turn"]];
            entered.resolve();
            await finish.promise;
            return [];
          },
        }),
      },
    ) as unknown as postgres.Sql;
    const ctrl = createProjectAgentController({
      client,
      db: drizzleTransaction(client),
    } as unknown as ReturnType<typeof createDatabase>);
    await ctrl.recover();
    await entered.promise;
    let drained = false;
    const closing = ctrl.shutdown().then(() => {
      drained = true;
    });
    expect(ctrl.shutdown()).toBe(ctrl.shutdown());
    await Bun.sleep(5);
    expect(drained).toBe(false);
    finish.resolve();
    await closing;
    await ctrl.recover();
    expect([drained, queries]).toEqual([true, 2]);
  });
});

describe("response stream", () => {
  const conversation: ConversationView = {
    id: "owned",
    projectId: "owned",
    mode: "plan",
    version: 1,
    contextId: null,
    activeCodingContextId: null,
    isActiveCoding: false,
    contexts: [],
    codingHistory: null,
    entries: [],
  };
  const turnId = uid();
  const openStream = (
    fn: Parameters<typeof projectResponseStream>[0],
    opts?: Parameters<typeof projectResponseStream>[2],
    signal = new AbortController().signal,
  ) => projectResponseStream(fn, signal, opts);

  test("native text precedes completion, slow consumers drop intermediate snapshots, and backpressure preserves characters", async () => {
    const [ready, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const reader = openStream(async (obs) => {
      obs.admitted(turnId);
      await ready.promise;
      obs.answerText(turnId, "Hello");
      for (let i = 0; i < 1000; i++) obs.answerText(turnId, `Hello ${i}`);
      await release.promise;
      return conversation;
    }).getReader();
    expect((await reader.read()).value).toEqual({ type: "admitted", turnId });
    ready.resolve();
    expect((await reader.read()).value).toEqual({ type: "answer", turnId, text: "Hello" });
    release.resolve();
    expect(await drain(reader)).toEqual([
      { type: "answer-delta", turnId, delta: " 0" },
      { type: "answer", turnId, text: "Hello 999" },
      { type: "complete", conversation },
    ]);

    const [ready2, release2] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const r2 = openStream(
      async (obs) => {
        obs.admitted(turnId);
        await ready2.promise;
        for (const t of ["Alpha", "Alpha Beta", "Alpha Beta Gamma", "Alpha Beta Gamma Delta"])
          obs.answerText(turnId, t);
        await release2.promise;
        return conversation;
      },
      { heartbeatMs: 60_000 },
    ).getReader();
    expect((await r2.read()).value).toEqual({ type: "admitted", turnId });
    ready2.resolve();
    expect((await r2.read()).value).toEqual({ type: "answer", turnId, text: "Alpha" });
    release2.resolve();
    const rest = await drain(r2);
    expect(rest.at(-1)).toEqual({ type: "complete", conversation });
    let reconstructed = "Alpha";
    for (const e of rest) {
      if (e.type === "answer") reconstructed = e.text;
      if (e.type === "answer-delta") reconstructed += e.delta;
    }
    expect(reconstructed).toBe("Alpha Beta Gamma Delta");
    expect(rest.some((e) => e.type === "answer-delta")).toBe(true);
  });

  test.each(["cancel", "abort"] as const)(
    "observer %s detaches without stopping admitted work",
    async (mode) => {
      const abort = new AbortController();
      const [release, finished] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      let starts = 0;
      const stream = openStream(
        async (obs) => {
          starts++;
          obs.admitted(turnId);
          await release.promise;
          obs.answerText(turnId, "After disconnect");
          finished.resolve();
          return conversation;
        },
        undefined,
        abort.signal,
      );
      if (mode === "cancel") await stream.cancel();
      else {
        const reader = stream.getReader();
        expect((await reader.read()).value).toEqual({ type: "admitted", turnId });
        abort.abort();
        expect((await reader.read()).done).toBe(true);
      }
      release.resolve();
      await finished.promise;
      expect(starts).toBe(1);
    },
  );

  test.each([
    new Error("provider-key-secret"),
    new CommandError("forbidden", "Project access changed"),
  ])("stream failure exposes only trusted command messages: %#", async (cause) => {
    const text = JSON.stringify(
      await drain(
        openStream(async () => {
          throw cause;
        }).getReader(),
      ),
    );
    expect(text).toContain('"type":"error"');
    expect(text).not.toContain("provider-key-secret");
    if (cause instanceof CommandError) expect(text).toContain("Project access changed");
  });

  test.each([
    [
      "monotonic appends emit incremental deltas",
      ["Hello", "Hello, world", "Hello, world!"],
      [
        { type: "answer", turnId, text: "Hello" },
        { type: "answer-delta", turnId, delta: ", world" },
        { type: "answer-delta", turnId, delta: "!" },
      ],
    ],
    [
      "non-extending rewrites emit full snapshots and skip duplicates",
      ["Hello world", "Hello world", "Rewritten", "Rewritten!"],
      [
        { type: "answer", turnId, text: "Hello world" },
        { type: "answer", turnId, text: "Rewritten" },
        { type: "answer-delta", turnId, delta: "!" },
      ],
    ],
    [
      "empty initial snapshot emits full answer on next non-empty text",
      ["", "First"],
      [
        { type: "answer", turnId, text: "" },
        { type: "answer", turnId, text: "First" },
      ],
    ],
  ] as const)("answer-delta framing: %s", async (_n, steps, expected) => {
    const stream = openStream(
      async (obs) => {
        for (const text of steps) {
          obs.answerText(turnId, text);
          await Bun.sleep(5);
        }
        return conversation;
      },
      { heartbeatMs: 60_000 },
    );
    expect(await drain(stream.getReader())).toEqual([
      ...expected,
      { type: "complete", conversation },
    ]);
  });

  test("progress events coalesce and periodic server heartbeats fire while idle", async () => {
    const [ready, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const r1 = openStream(async (obs) => {
      obs.admitted(turnId);
      await ready.promise;
      obs.progress?.(turnId, { phase: "searching", completedLookups: 0 });
      obs.progress?.(turnId, { phase: "reading", completedLookups: 1 });
      obs.progress?.(turnId, { phase: "reading", completedLookups: 2 });
      await release.promise;
      return conversation;
    }).getReader();
    expect((await r1.read()).value).toEqual({ type: "admitted", turnId });
    ready.resolve();
    release.resolve();
    const seen = await drain(r1);
    const progress = seen.filter((e) => e.type === "progress");
    expect(progress.length).toBeGreaterThanOrEqual(1);
    expect(progress[0]).toMatchObject({ type: "progress", turnId });
    expect(seen.at(-1)).toEqual({ type: "complete", conversation });

    const hbRelease = Promise.withResolvers<void>();
    const r2 = openStream(
      async (obs) => {
        obs.admitted(turnId);
        await hbRelease.promise;
        return conversation;
      },
      { heartbeatMs: 25 },
    ).getReader();
    expect((await r2.read()).value).toEqual({ type: "admitted", turnId });
    expect((await r2.read()).value).toEqual({ type: "heartbeat" });
    expect((await r2.read()).value).toEqual({ type: "heartbeat" });
    hbRelease.resolve();
    expect((await drain(r2)).at(-1)).toEqual({ type: "complete", conversation });
  });
});

describe("conversation service DTO normalization", () => {
  type Service = ReturnType<typeof createConversationService>;
  type View = Awaited<
    ReturnType<Parameters<typeof createConversationService>[0]["controller"]["get"]>
  >;
  const userID = uid();
  const pid = uid();
  const ts = "2026-11-20T10:00:00.000Z";
  const unconfirmed =
    "Conversation response is unconfirmed. Refresh its saved history before retrying.";

  const mkConv = (createdAt: Date | string) => ({
    id: uid(),
    projectId: pid,
    mode: "plan",
    version: "3",
    contexts: [
      { id: uid(), kind: "research", title: "Owned", ordinal: 1, original: true, createdAt },
    ],
    entries: [
      {
        id: uid(),
        ordinal: "1",
        kind: "user-message",
        actor: "user",
        mode: "plan",
        body: "Clarify",
        payload: {},
        citations: [],
        createdAt,
      },
    ],
  });
  const mkSvc = (value: unknown) => {
    const res = async () => value as View;
    return createConversationService({
      access: { requireProject: async () => {} },
      controller: {
        get: res,
        newConversation: res,
        message: res,
        observe: res,
        stop: res,
        answer: res,
        confirmEpic: async () => {
          throw new Error("Unused");
        },
      },
    });
  };
  const cmds = (s: Service) => [
    () => s.newConversation(userID, pid, { commandId: uid() }),
    () =>
      s.answer(userID, pid, {
        commandId: uid(),
        questionEntryId: uid(),
        answer: { selectedOptionIds: [], customText: "Keep scope" },
      }),
  ];
  const msgEvents = async (s: Service): Promise<ConversationStreamEvent[]> =>
    drain(
      (
        await s.message(
          userID,
          pid,
          { commandId: uid(), text: "Clarify" },
          new AbortController().signal,
        )
      ).getReader(),
    );

  test.each([
    ["Date", new Date(ts)],
    ["ISO", ts],
  ] as const)("normalizes %s timestamps and validates DTOs", async (_k, createdAt) => {
    const s = mkSvc(mkConv(createdAt));
    const view = await s.get(userID, pid, {});
    if (!view) throw new Error("Missing conversation");
    expect([
      view.version,
      view.contextId,
      view.activeCodingContextId,
      view.codingHistory,
      view.contexts[0]?.createdAt,
      view.entries[0]?.ordinal,
      view.entries[0]?.createdAt,
    ]).toEqual([3, null, null, null, ts, 1, ts]);
    for (const cmd of cmds(s)) expect(await cmd()).toEqual(view);
    expect(await msgEvents(s)).toEqual([{ type: "complete", conversation: view }]);
  });

  test("missing read returns null while unconfirmed commands fail 503; invalid DTOs fail with ZodError", async () => {
    const empty = mkSvc(null);
    expect(await empty.get(userID, pid, {})).toBeNull();
    for (const cmd of cmds(empty))
      await expect(cmd()).rejects.toMatchObject({
        code: "unavailable",
        status: 503,
        message: unconfirmed,
      });
    expect(await msgEvents(empty)).toEqual([{ type: "error", error: unconfirmed }]);

    for (const bad of [
      { ...mkConv(ts), version: "invalid" },
      { ...mkConv(ts), entries: [{ ...mkConv(ts).entries[0], createdAt: null }] },
    ]) {
      const s = mkSvc(bad);
      await expect(s.get(userID, pid, {})).rejects.toBeInstanceOf(ZodError);
      for (const cmd of cmds(s)) await expect(cmd()).rejects.toBeInstanceOf(ZodError);
      expect(await msgEvents(s)).toEqual([
        { type: "error", error: "The Project Agent could not finish its response." },
      ]);
    }
  });
});
