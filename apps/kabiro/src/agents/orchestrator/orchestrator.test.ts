import { describe, expect, test } from "bun:test";
import { z } from "zod";
import type { DbExecutor } from "#db/client";
import { isStructuredOutputFailure } from "#domain/conversation";
import type { ModelConnectionReference, ModelRole } from "#domain/models";
import { uid, withEnv } from "../../../../../test/fixtures/integration-helpers";
import { planningDesign } from "../../../../../test/fixtures/technical-planning";
import { CommandError } from "../../shared/command-error";
import type { ConversationEntry } from "../conversations/store";
import { installationPlanningConnection } from "../models/api";
import {
  buildProjectModelContext,
  ProjectContextLimitError,
  projectContextByteLimit,
  summarizeOmittedBackground,
} from "./context";
import type { ConversationView } from "./contracts";
import { projectResponseStream } from "./response-stream";
import { createConversationService } from "./service";
import {
  ProjectAgentOutputError,
  parseProjectAgentOutput,
  projectAgentProviderOutputFor,
} from "./adapter";
import { type ProjectTurnAdmissionDeps, resolveTechnicalDesignModel } from "./turn-admission";
import {
  canAdvanceInterviewRound,
  resolveEnvTechnicalConnection,
  resolvePlanningKind,
  resolveResponseLocale,
} from "./turn-execution";
import { stripUnsupportedCitationReferences } from "./turn-publication";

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

async function drain<T>(reader: ReadableStreamDefaultReader<T>): Promise<T[]> {
  const out: T[] = [];
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) return out;
    out.push(chunk.value);
  }
}

describe("citations & context projection", () => {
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

  test("summarizeOmittedBackground bounds UTF-8 bytes and preserves decisions", () => {
    expect(summarizeOmittedBackground([], 1024)).toBeUndefined();
    expect(summarizeOmittedBackground([mkEntry(1)], 64)).toBeUndefined();
    const omitted = [
      mkEntry(1, { actor: "project-agent", kind: "agent-message", body: "alpha ".repeat(80) }),
      mkEntry(2, {
        actor: "project-agent",
        kind: "question",
        body: "Should TTL be 15m?",
        payload: { question: { id: "ttl" } },
      }),
      mkEntry(3, { kind: "answer", body: "Enforce 15m TTL." }),
    ];
    const summary = summarizeOmittedBackground(omitted, 512);
    expect(summary).toBeDefined();
    expect(Buffer.byteLength(summary ?? "")).toBeLessThanOrEqual(512);
    expect(summary).toContain("#2 [question]");
    expect(summary).toContain("#3 [answer]");
  });

  test("buildProjectModelContext preserves frozen context, enforces byte limit, and pins actions", () => {
    const cur = mkEntry(2, {
      body: "yes",
      payload: {
        commandId: "hidden-op",
        ticketContext: { title: "Title" },
        projectContext: { project: { id: "proj-1" } },
        studioFocus: { studio: "system", kind: "service", id: "svc:1", label: "api" },
      },
    });
    const d1 = JSON.parse(
      buildProjectModelContext({ prompt: "yes", history: [mkEntry(1), cur], inputEntryId: cur.id })
        .json,
    );
    expect(d1.frozenTicket.title).toBe("Title");
    expect(d1.frozenProject.project.id).toBe("proj-1");
    expect(d1.frozenStudio.label).toBe("api");
    expect(JSON.stringify(d1)).not.toContain("hidden-op");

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
    expect(Buffer.byteLength(bounded)).toBeLessThanOrEqual(projectContextByteLimit);
    const parsed = JSON.parse(bounded);
    expect(parsed.omittedBackgroundEntries).toBeGreaterThan(0);
    expect(parsed.conversation.some((e: { id: string }) => e.id === pinned.id)).toBe(true);
    expect(() =>
      buildProjectModelContext({
        prompt: "Continue",
        history: [mkEntry(1, { body: "界".repeat(40_000) })],
      }),
    ).toThrow(ProjectContextLimitError);
  });
});

describe("structured output & diagnostics", () => {
  const id = uid();
  const choiceQ = {
    type: "single-select" as const,
    prompt: "Choose?",
    options: [
      { id: "a", label: "A", description: "First." },
      { id: "b", label: "B", description: "Second." },
    ],
    allowCustom: false,
  };

  test("validates interview mode, citations, epic uniqueness, and technical design gate", () => {
    const iv = projectAgentProviderOutputFor(true);
    expect(
      iv.safeParse({ output: { kind: "answer", message: "Soon.", citations: [] } }).success,
    ).toBe(false);
    expect(iv.safeParse({ output: { kind: "question", question: choiceQ } }).success).toBe(true);
    const parsed = parseProjectAgentOutput({ output: { kind: "question", question: choiceQ } });
    expect(
      parsed.kind === "question" &&
        parsed.question.type === "single-select" &&
        parsed.question.allowCustom,
    ).toBe(true);

    const code = {
      source: "code" as const,
      id,
      label: "File",
      reference: 1,
      commitSha: "a".repeat(40),
      path: "src/app.ts",
    };
    expect(
      parseProjectAgentOutput({ output: { kind: "answer", message: "Ok.[^1]", citations: [code] } })
        .citations,
    ).toEqual([code]);
    expect(() =>
      parseProjectAgentOutput({
        output: { kind: "answer", message: "Bad", citations: [{ ...code, commitSha: "main" }] },
      }),
    ).toThrow();

    const tech = {
      output: {
        kind: "technical-design",
        message: "Review.",
        design: planningDesign,
        citations: [],
      },
    };
    expect(projectAgentProviderOutputFor().safeParse(tech).success).toBe(false);
    expect(parseProjectAgentOutput(tech, true).kind).toBe("technical-design");
  });

  test.each([
    [{ id: "STRUCTURED_OUTPUT_SCHEMA_VALIDATION_FAILED" }, true],
    [z.string().safeParse(1).error, true],
    [new Error("Connection lost"), false],
  ] as const)("isStructuredOutputFailure %#", (v, exp) => {
    expect(isStructuredOutputFailure(v)).toBe(exp);
  });

  test("ProjectAgentOutputError redacts private provider payloads", () => {
    const nat = Object.assign(new Error("Failed with private-secret"), {
      id: "STRUCTURED_OUTPUT_SCHEMA_VALIDATION_FAILED",
      details: {
        value: JSON.stringify({
          output: { kind: "answer", message: { p: "private-secret" }, citations: [] },
        }),
      },
    });
    const err = new ProjectAgentOutputError(nat, projectAgentProviderOutputFor());
    expect(err.diagnostic).toBe("output.message: invalid_type");
    expect(err.retainedMessage).not.toContain("private-secret");
    expect(JSON.stringify(err)).not.toContain("private-secret");
  });
});

describe("interview intent, locale & model resolution", () => {
  const ids = {
    commandId: uid(),
    projectId: uid(),
    createdBy: uid(),
    conversationId: uid(),
    ticketId: uid(),
    questionEntryId: uid(),
  };

  test("resolves planningKind from explicit command/question metadata, round advancement, and response locale", () => {
    const msg = { ...ids, kind: "project-message" as const, ticketId: null, text: "Plan" };
    const ans = {
      ...ids,
      kind: "project-answer" as const,
      answer: { selectedOptionIds: ["a"], customText: "" },
    };
    expect(resolvePlanningKind(msg, undefined)).toBe("general");
    expect(resolvePlanningKind({ ...msg, intent: "requirements-interview" }, undefined)).toBe(
      "interview",
    );
    expect(resolvePlanningKind({ ...msg, intent: "technical-planning" }, undefined)).toBe(
      "technical",
    );
    expect(
      resolvePlanningKind(
        ans,
        mkEntry(1, { kind: "question", payload: { planningKind: "technical" } }),
      ),
    ).toBe("technical");
    expect(
      resolvePlanningKind(
        ans,
        mkEntry(1, { kind: "question", payload: { planningKind: "interview" } }),
      ),
    ).toBe("interview");
    expect(resolvePlanningKind(ans, mkEntry(1, { kind: "question", payload: {} }))).toBe("general");
    expect(
      canAdvanceInterviewRound(
        {
          type: "single-select",
          prompt: "Who?",
          allowCustom: true,
          options: [
            { id: "dev", label: "Dev", description: "Internal" },
            { id: "pm", label: "PM", description: "Product" },
          ],
        },
        { selectedOptionIds: [], customText: "External" },
      ),
    ).toBe(false);
    expect(
      resolveResponseLocale({ ...msg, locale: "de" }, [mkEntry(1, { payload: { locale: "en" } })]),
    ).toBe("de");
    expect(resolveResponseLocale(msg, [mkEntry(1, { payload: { locale: "de" } })])).toBe("de");
  });

  test("resolves technical design model and env connection with fallback", async () => {
    const buildC: ModelConnectionReference = { connectionID: uid(), version: 2 };
    const planC: ModelConnectionReference = { connectionID: uid(), version: 1 };
    const tx = {} as DbExecutor;
    const scope = { projectID: uid(), userID: uid() };
    const mkDeps = (buildErr = false) =>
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

    expect(await resolveTechnicalDesignModel(mkDeps(false), tx, scope)).toEqual({
      modelId: "gpt-6.1-sol",
      modelConnection: buildC,
    });
    expect(await resolveTechnicalDesignModel(mkDeps(true), tx, scope)).toEqual({
      modelId: "gpt-6-luna",
      modelConnection: planC,
    });

    await withEnv(
      {
        KABIRO_AGENT_MODEL_ID: "gpt-6.1-sol",
        KABIRO_PROJECT_AGENT_MODEL: "gpt-6-luna",
        KABIRO_MODEL_PROVIDER: "openai",
        KABIRO_MODEL_BASE_URL: "https://coding.test/v1/",
        KABIRO_MODEL_API_KEY: "coding-key",
        KABIRO_PLANNING_MODEL_PROVIDER: "anthropic",
        KABIRO_PLANNING_MODEL_BASE_URL: "https://planning.test/v1/",
        KABIRO_PLANNING_MODEL_API_KEY: "planning-key",
      },
      () => {
        expect(resolveEnvTechnicalConnection("gpt-6.1-sol").apiKey).toBe("coding-key");
        expect(resolveEnvTechnicalConnection("gpt-6-luna").provider).toBe("anthropic");
      },
    );
    await withEnv(
      { KABIRO_MODEL_API_KEY: undefined, KABIRO_PLANNING_MODEL_API_KEY: undefined },
      () => expect(installationPlanningConnection).toThrow("not configured"),
    );
  });
});

describe("response stream & conversation service", () => {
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

  test("emits incremental deltas, handles rewrites, redacts errors, and detaches on abort", async () => {
    const stream = projectResponseStream(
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
    );
    expect(await drain(stream.getReader())).toEqual([
      { type: "admitted", turnId },
      { type: "answer", turnId, text: "Hello" },
      { type: "answer-delta", turnId, delta: ", world" },
      { type: "answer", turnId, text: "Rewritten" },
      { type: "complete", conversation },
    ]);

    const errEvents = await drain(
      projectResponseStream(async () => {
        throw new Error("provider-key-secret");
      }, new AbortController().signal).getReader(),
    );
    expect(JSON.stringify(errEvents)).toContain('"type":"error"');
    expect(JSON.stringify(errEvents)).not.toContain("provider-key-secret");

    const abort = new AbortController();
    const release = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<void>();
    const reader = projectResponseStream(async (obs) => {
      obs.admitted(turnId);
      await release.promise;
      finished.resolve();
      return conversation;
    }, abort.signal).getReader();
    expect((await reader.read()).value).toEqual({ type: "admitted", turnId });
    abort.abort();
    expect((await reader.read()).done).toBe(true);
    release.resolve();
    await finished.promise;
  });

  test("conversation service delegates reads and fails 503 on unconfirmed commands", async () => {
    const userID = uid();
    const pid = uid();
    const ts = "2026-11-20T10:00:00.000Z";
    const mkSvc = (value: ConversationView | null) => {
      const res = async () => value;
      return createConversationService({
        requireProject: async () => {},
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

    const valid = mkSvc({
      ...conversation,
      projectId: pid,
      version: 3,
      contexts: [
        {
          id: uid(),
          kind: "research",
          title: "Owned",
          ordinal: 1,
          original: true,
          createdAt: ts,
        },
      ],
      entries: [
        {
          id: uid(),
          ordinal: 1,
          kind: "user-message",
          actor: "user",
          mode: "plan",
          body: "Clarify",
          payload: {},
          citations: [],
          createdAt: ts,
        },
      ],
    });
    const view = await valid.get(userID, pid, {});
    expect(view?.version).toBe(3);
    expect(view?.entries[0]?.createdAt).toBe(ts);

    const empty = mkSvc(null);
    expect(await empty.get(userID, pid, {})).toBeNull();
    await expect(empty.newConversation(userID, pid, { commandId: uid() })).rejects.toMatchObject({
      code: "unavailable",
      status: 503,
    });
  });
});
