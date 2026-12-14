import { describe, expect, test } from "bun:test";
import type { FormInfo } from "@opencode/client";
import type { createDatabase } from "#db/client";
import { requirementContentInput } from "#domain/requirement";
import type { createOpenCodeClient } from "../../agents/agent/api";
import { CommandError } from "../../shared/command-error";
import { createWorkspaceService } from "./api";
import {
  createPersonalCoding,
  personalCodingFormCancelInput,
  personalCodingFormReplyInput,
  personalCodingPromptInput,
} from "./personal-coding";
import {
  createPersonalCodingStream,
  ensureOpenCodeSession,
  readPendingForm,
  type WatcherScope,
} from "./personal-coding-sessions";
import { type ShippedWorkspaceRecord, shipWorkspaceToReview } from "./personal-coding-ship";
import type { createPersonalGit } from "./personal-git";

type OpenCodeClient = ReturnType<typeof createOpenCodeClient>;
type Database = ReturnType<typeof createDatabase>;

const WORKSPACE_ID = "01994a7d-0000-7000-8000-000000000010";
const PROJECT_ID = "01994a7d-0000-7000-8000-000000000020";
const USER_ID = "01994a7d-0000-7000-8000-000000000030";
const ATTEMPT_ID = "01994a7d-0000-7000-8000-000000000040";
const ROW_ID = "01994a7d-0000-7000-8000-000000000050";
const OC_SESSION_ID = "ses_interview_001";

function makeFormInfo(overrides: Partial<FormInfo> = {}): FormInfo {
  return {
    id: "form_1",
    sessionID: OC_SESSION_ID,
    title: "Choose agent defaults",
    fields: [
      {
        key: "storage",
        type: "string",
        title: "Storage backend",
        description: "Pick persistence for memory",
        required: true,
        default: "postgres",
        placeholder: "postgres",
        custom: true,
        options: [
          { value: "postgres", label: "PostgreSQL", description: "Recommended" },
          { value: "memory", label: "In-memory" },
        ],
      },
      {
        key: "guardrails",
        type: "multiselect",
        title: "Guardrails",
        options: [
          { value: "pii", label: "PII redaction" },
          { value: "moderation", label: "Moderation" },
        ],
        default: ["pii"],
        custom: false,
      },
      { key: "streaming", type: "boolean", title: "Enable streaming", default: true },
      { key: "temperature", type: "number", title: "Temperature", default: 0.2 },
      { key: "maxSteps", type: "integer", title: "Max steps", default: 8 },
    ],
    ...overrides,
  };
}

function makeSessionRow(overrides: Record<string, unknown> = {}) {
  return {
    id: ROW_ID,
    workspaceId: WORKSPACE_ID,
    space: "agents" as const,
    title: "Build support agent",
    runtimeAttemptId: ATTEMPT_ID,
    opencodeSessionId: OC_SESSION_ID,
    state: "working" as const,
    activePromptId: "msg_1",
    modelId: "kabiro-coding-model",
    modelConnection: null,
    codingReasoning: null,
    lastError: null,
    lastCheckpointTree: "msg_1",
    cachedMessages: [
      { id: "msg_1", role: "user", text: "Create a triage agent", tools: [], createdAt: 100 },
    ],
    createdAt: new Date("2026-12-12T10:00:00.000Z"),
    updatedAt: new Date("2026-12-12T10:01:00.000Z"),
    ...overrides,
  };
}

function createFakeDatabase() {
  const notifications: Array<{ sql: string; values: unknown[] }> = [];
  const updates: Array<Record<string, unknown>> = [];
  const client = Object.assign(
    (strings: TemplateStringsArray, ...values: unknown[]) => {
      notifications.push({ sql: strings.join("?"), values });
      return Promise.resolve([]);
    },
    {
      unsafe: (query: string, params: unknown[] = []) => {
        notifications.push({ sql: query, values: [params[0], params.slice(1)] });
        return Promise.resolve([]);
      },
    },
  );
  const db = {
    execute: () => Promise.resolve([]),
    select: () => ({
      from: () => ({
        innerJoin: () => ({
          where: () => ({
            limit: () =>
              Promise.resolve([{ projectId: PROJECT_ID, id: WORKSPACE_ID, ownerUserId: USER_ID }]),
          }),
        }),
        where: () => ({
          limit: () =>
            Promise.resolve([{ projectId: PROJECT_ID, id: WORKSPACE_ID, ownerUserId: USER_ID }]),
        }),
      }),
    }),
    insert: () => ({ values: () => Promise.resolve([]) }),
    update: () => ({
      set: (values: Record<string, unknown>) => {
        updates.push(values);
        return {
          where: () =>
            Object.assign(Promise.resolve([]), {
              returning: () => Promise.resolve([{ workspaceId: WORKSPACE_ID }]),
            }),
        };
      },
    }),
  };
  return { database: { client, db } as unknown as Database, notifications, updates };
}

function makePersonalCodingHarness(
  options: {
    connected?: boolean;
    sessions?: ReturnType<typeof makeSessionRow>[];
    client?: OpenCodeClient;
    deps?: Partial<NonNullable<Parameters<typeof createPersonalCoding>[2]>>;
  } = {},
) {
  const connected = options.connected ?? true;
  const { database } = createFakeDatabase();
  return createPersonalCoding(
    database,
    {
      connected: () => connected,
      request: async () => new Response(),
      parentOperation: (async () => ({})) as never,
    },
    {
      ...(options.client ? { clientFor: () => options.client as OpenCodeClient } : {}),
      resolveWorkspace: async () => ({
        workspaceID: WORKSPACE_ID,
        projectID: PROJECT_ID,
        attemptID: ATTEMPT_ID,
        attemptState: connected ? "ready" : "starting",
      }),
      loadSessions: async () => (options.sessions ?? [makeSessionRow()]) as never,
      assertSpendingBudget: async () => {},
      prepareUsage: async () => {},
      settleUsage: async () => {},
      readGitStatus: async () => null,
      ...options.deps,
    },
  );
}

describe("ensureOpenCodeSession permissions", () => {
  test.each([
    ["plan mode updating existing session allows question before wildcard deny", "plan", true],
    ["plan mode creating new session allows question before wildcard deny", "plan", false],
    ["build mode updating existing session allows all tools", "build", true],
    ["build mode creating new session allows all tools", "build", false],
  ] as const)("%s", async (_name, mode, exists) => {
    let capturedPermissions: Array<{ action: string; resource: string; effect: string }> = [];
    const client = {
      session: {
        get: async () => {
          if (!exists) throw new Error("not found");
          return { id: OC_SESSION_ID };
        },
        update: async (input: { permissions: typeof capturedPermissions }) => {
          capturedPermissions = input.permissions;
        },
        create: async (input: { permissions: typeof capturedPermissions }) => {
          capturedPermissions = input.permissions;
        },
      },
    } as unknown as OpenCodeClient;

    await ensureOpenCodeSession(client, {
      sessionID: OC_SESSION_ID,
      title: "Kabiro agents",
      location: { directory: "/workspace/project" },
      modelID: "kabiro-coding-model",
      mode,
    });

    if (mode === "plan") {
      const questionIdx = capturedPermissions.findIndex(
        (rule) => rule.action === "question" && rule.resource === "*" && rule.effect === "allow",
      );
      const denyIdx = capturedPermissions.findIndex(
        (rule) => rule.action === "*" && rule.resource === "*" && rule.effect === "deny",
      );
      expect(questionIdx).toBeGreaterThanOrEqual(0);
      expect(denyIdx).toBeGreaterThan(questionIdx);
    } else {
      expect(capturedPermissions).toEqual([{ action: "*", resource: "*", effect: "allow" }]);
    }
  });
});

describe("pendingForm mapping and hydration", () => {
  test.each([
    [
      "maps all supported field types and preserves metadata",
      makeFormInfo(),
      ["storage", "guardrails", "streaming", "temperature", "maxSteps"],
    ],
    [
      "drops hidden and external fields while keeping visible fields",
      makeFormInfo({
        fields: [
          { key: "ext", type: "external", url: "https://example.test", title: "OAuth" },
          { key: "secret", type: "string", hidden: true, default: "x" },
          { key: "retries", type: "integer", default: "NaN" },
          { key: "ratio", type: "number", default: "Infinity" },
        ],
      }),
      ["retries", "ratio"],
    ],
    [
      "returns null when no supported visible fields remain",
      makeFormInfo({
        fields: [
          { key: "ext", type: "external", url: "https://example.test" },
          { key: "hidden_bool", type: "boolean", hidden: true },
        ],
      }),
      null,
    ],
  ] as const)("readPendingForm maps form fields: %s", async (_name, form, expectedFieldKeys) => {
    const client = {
      session: { form: { list: async () => [form] } },
    } as unknown as OpenCodeClient;
    const mapped = await readPendingForm(client, form.sessionID);
    if (expectedFieldKeys === null) {
      expect(mapped).toBeNull();
      return;
    }
    expect(mapped).not.toBeNull();
    expect(mapped?.id).toBe(form.id);
    expect(mapped?.sessionId).toBe(form.sessionID);
    expect(mapped?.title).toBe(form.title);
    expect(mapped?.fields.map((f) => f.key)).toEqual([...expectedFieldKeys]);
    for (const field of mapped?.fields ?? []) {
      if (
        (field.type === "number" || field.type === "integer") &&
        typeof field.default === "number"
      ) {
        expect(Number.isFinite(field.default)).toBe(true);
      }
    }
  });

  test.each([
    [
      "hydrates first mappable form and skips unmappable entries",
      [
        makeFormInfo({
          id: "form_ext_only",
          fields: [{ key: "ext", type: "external", url: "https://example.test" }],
        }),
        makeFormInfo({ id: "form_active" }),
      ],
      false,
      "form_active",
    ],
    ["returns null when form list is empty", [], false, null],
    ["returns null safely when client.session.form.list throws", [], true, null],
  ] as const)("readPendingForm: %s", async (_name, listResult, throws, expectedID) => {
    const client = {
      session: {
        form: {
          list: async () => {
            if (throws) throw new Error("timeout");
            return listResult;
          },
        },
      },
    } as unknown as OpenCodeClient;
    expect((await readPendingForm(client, OC_SESSION_ID))?.id ?? null).toBe(expectedID);
  });
});

describe("watcher form and filesystem live invalidation", () => {
  const scope: WatcherScope = {
    workspaceID: WORKSPACE_ID,
    projectID: PROJECT_ID,
    userID: USER_ID,
  };
  const fsChange = (file: string) => ({
    type: "filesystem.changed",
    data: { file, event: "change" },
  });

  test.each([
    [
      "form.created for active session emits personal-coding invalidation",
      [{ type: "form.created", data: { form: makeFormInfo() } }],
      [0],
      1,
      0,
    ],
    [
      "form.replied and form.cancelled for active session emit personal-coding invalidation",
      [
        { type: "form.replied", data: { id: "form_1", sessionID: OC_SESSION_ID, answer: {} } },
        { type: "form.cancelled", data: { id: "form_1", sessionID: OC_SESSION_ID } },
      ],
      [0, 100],
      2,
      0,
    ],
    [
      "form events for another session are ignored",
      [
        { type: "form.created", data: { form: makeFormInfo({ sessionID: "ses_other_session" }) } },
        {
          type: "form.replied",
          data: { id: "form_2", sessionID: "ses_other_session", answer: {} },
        },
      ],
      [0, 100],
      0,
      0,
    ],
    [
      "filesystem.changed throttles studio invalidations to once per 1.5s",
      [
        fsChange("src/mastra/index.ts"),
        fsChange("src/mastra/agents.ts"),
        fsChange("src/mastra/tools.ts"),
        fsChange(".kabiro/system.json"),
      ],
      [1_000, 1_500, 2_499, 2_500],
      0,
      2,
    ],
    [
      "session.idle always emits personal-coding and studio invalidations even right after filesystem.changed",
      [
        fsChange("src/mastra/index.ts"),
        { type: "session.idle", data: { sessionID: OC_SESSION_ID } },
      ],
      [1_000, 1_100],
      1,
      2,
    ],
    [
      "mid-turn progress events throttle personal-coding invalidations to once per 1.2s",
      [
        { type: "session.tool.called", data: { sessionID: OC_SESSION_ID, tool: "read" } },
        { type: "message.part.updated", data: { part: { sessionID: OC_SESSION_ID } } },
        { type: "session.tool.completed", data: { sessionID: OC_SESSION_ID, tool: "read" } },
        { type: "message.part.updated", data: { part: { sessionID: OC_SESSION_ID } } },
      ],
      [1_000, 1_500, 2_199, 2_200],
      2,
      0,
    ],
    [
      "mid-turn progress events for another session are ignored",
      [
        { type: "session.tool.called", data: { sessionID: "ses_other_session", tool: "read" } },
        { type: "message.part.updated", data: { part: { sessionID: "ses_other_session" } } },
      ],
      [1_000, 3_000],
      0,
      0,
    ],
  ] as const)(
    "%s",
    async (_name, events, timestamps, expectedPersonalCodingCount, expectedStudioCount) => {
      const { database, notifications } = createFakeDatabase();
      let tickIdx = 0;
      const now = () => timestamps[Math.min(tickIdx++, timestamps.length - 1)] ?? 0;
      const done = Promise.withResolvers<void>();
      const client = {
        event: {
          async *subscribe() {
            try {
              for (const event of events) yield event;
            } finally {
              queueMicrotask(() => done.resolve());
            }
          },
        },
        message: { list: async () => ({ data: [] }) },
        session: { active: async () => ({}) },
      } as unknown as OpenCodeClient;

      const stream = createPersonalCodingStream(database, () => client, now);
      stream.startWatcher(ROW_ID, ATTEMPT_ID, OC_SESSION_ID, [], scope);
      await done.promise;
      await Bun.sleep(15);
      stream.stopWatcher(ROW_ID);

      const parsedNotifs = notifications.map((n) => ({
        channel: n.values[0],
        payloads: Array.isArray(n.values[1])
          ? n.values[1].map((item) => JSON.parse(String(item)) as Record<string, unknown>)
          : [],
      }));
      const personalNotifs = parsedNotifs.filter((n) =>
        n.payloads.some((p) => p["scope"] === "personal-coding"),
      );
      const studioNotifs = parsedNotifs.filter((n) =>
        n.payloads.some((p) => p["scope"] === "agents"),
      );
      expect(personalNotifs).toHaveLength(expectedPersonalCodingCount);
      expect(studioNotifs).toHaveLength(expectedStudioCount);
      for (const notif of personalNotifs) {
        expect(notif.channel).toBe("kabiro_read_invalidation");
        expect(notif.payloads).toEqual([
          {
            projectId: PROJECT_ID,
            scope: "personal-coding",
            resourceId: WORKSPACE_ID,
            audience: USER_ID,
          },
        ]);
      }
      for (const notif of studioNotifs) {
        expect(notif.channel).toBe("kabiro_read_invalidation");
        expect(notif.payloads).toEqual([
          { projectId: PROJECT_ID, scope: "agents", resourceId: PROJECT_ID, audience: "shared" },
          { projectId: PROJECT_ID, scope: "system", resourceId: PROJECT_ID, audience: "shared" },
        ]);
      }
    },
  );
});

describe("replyPersonalCodingForm, cancelPersonalCodingForm, and view hydration", () => {
  test.each([
    [
      "reply input accepts string, number, boolean, and string[] answers",
      personalCodingFormReplyInput,
      {
        space: "agents",
        sessionId: ROW_ID,
        formID: "form_1",
        answer: {
          storage: "postgres",
          guardrails: ["pii", "moderation"],
          streaming: true,
          maxSteps: 8,
        },
      },
      true,
    ],
    [
      "reply input rejects empty formID",
      personalCodingFormReplyInput,
      { formID: "", answer: { storage: "postgres" } },
      false,
    ],
    [
      "cancel input accepts optional message within 400 chars",
      personalCodingFormCancelInput,
      { space: "system", sessionId: OC_SESSION_ID, formID: "form_1", message: "Skip" },
      true,
    ],
    [
      "cancel input rejects message over 400 chars",
      personalCodingFormCancelInput,
      { formID: "form_1", message: "x".repeat(401) },
      false,
    ],
    [
      "personal prompt input accepts steer delivery",
      personalCodingPromptInput,
      { text: "Switch to Postgres", space: "system", delivery: "steer" },
      true,
    ],
    [
      "personal prompt input rejects unknown delivery",
      personalCodingPromptInput,
      { text: "Switch to Postgres", delivery: "interrupt" },
      false,
    ],
  ] as const)("schema validation: %s", (_name, schema, payload, valid) => {
    expect(schema.safeParse(payload).success).toBe(valid);
  });

  test.each([
    [
      "hydrates pendingForm when connected with active session",
      true,
      [makeSessionRow()],
      "form_live",
    ],
    ["returns pendingForm null when workspace is disconnected", false, [makeSessionRow()], null],
    ["returns pendingForm null when there is no active session", true, [], null],
  ] as const)(
    "view pendingForm hydration: %s",
    async (_name, connected, sessions, expectedPendingID) => {
      const client = {
        session: {
          active: async () => ({ [OC_SESSION_ID]: true }),
          form: { list: async () => [makeFormInfo({ id: "form_live" })] },
        },
        message: { list: async () => ({ data: [] }) },
      } as unknown as OpenCodeClient;
      const personalCoding = makePersonalCodingHarness({
        connected,
        sessions: [...sessions],
        client,
      });
      const view = await personalCoding.view(USER_ID, WORKSPACE_ID, { space: "agents" });
      expect(view.pendingForm?.id ?? null).toBe(expectedPendingID);
    },
  );

  type FormAnswer = Record<string, string | number | boolean | string[]>;
  test.each<
    [string, "reply" | "cancel", string | undefined, FormAnswer | undefined, string | undefined]
  >([
    [
      "replyForm resolves session by row UUID, forwards answer, restarts watcher, and clears pendingForm",
      "reply",
      ROW_ID,
      { storage: "postgres", guardrails: ["pii"], streaming: true, maxSteps: 8 },
      undefined,
    ],
    [
      "replyForm resolves session by OpenCode session ID",
      "reply",
      OC_SESSION_ID,
      { storage: "memory" },
      undefined,
    ],
    [
      "cancelForm resolves latest session when sessionId omitted and forwards message",
      "cancel",
      undefined,
      undefined,
      "Use defaults instead",
    ],
    ["cancelForm works without optional message", "cancel", ROW_ID, undefined, undefined],
  ])("%s", async (_name, action, sessionIdInput, answer, message) => {
    let activeForms: FormInfo[] = [makeFormInfo({ id: "form_live" })];
    const replyCalls: unknown[] = [];
    const cancelCalls: unknown[] = [];
    const watcherStarts: Array<{
      rowID: string;
      sessionID: string;
      scope: WatcherScope | undefined;
    }> = [];

    const client = {
      session: {
        active: async () => ({ [OC_SESSION_ID]: true }),
        form: {
          list: async () => activeForms,
          reply: async (input: unknown) => {
            replyCalls.push(input);
            activeForms = [];
          },
          cancel: async (input: unknown) => {
            cancelCalls.push(input);
            activeForms = [];
          },
        },
      },
      message: { list: async () => ({ data: [] }) },
    } as unknown as OpenCodeClient;

    const personalCoding = makePersonalCodingHarness({
      client,
      deps: {
        stream: {
          stopWatcher: () => {},
          syncRunningState: async () => "working",
          startWatcher: (rowID, _attemptID, sessionID, _prev, scope) => {
            watcherStarts.push({ rowID, sessionID, scope });
          },
        },
      },
    });
    const service = createWorkspaceService({
      sources: {} as never,
      editors: {} as never,
      personalCoding,
    });

    const view =
      action === "reply"
        ? await service.replyPersonalCodingForm(USER_ID, WORKSPACE_ID, {
            space: "agents",
            ...(sessionIdInput ? { sessionId: sessionIdInput } : {}),
            formID: "form_live",
            answer: answer ?? {},
          })
        : await service.cancelPersonalCodingForm(USER_ID, WORKSPACE_ID, {
            space: "agents",
            ...(sessionIdInput ? { sessionId: sessionIdInput } : {}),
            formID: "form_live",
            ...(message !== undefined ? { message } : {}),
          });

    if (action === "reply") {
      expect(replyCalls).toEqual([
        { sessionID: OC_SESSION_ID, formID: "form_live", answer: answer ?? {} },
      ]);
      expect(cancelCalls).toEqual([]);
    } else {
      expect(cancelCalls).toEqual([
        {
          sessionID: OC_SESSION_ID,
          formID: "form_live",
          ...(message !== undefined ? { message } : {}),
        },
      ]);
      expect(replyCalls).toEqual([]);
    }
    expect(watcherStarts).toEqual([
      {
        rowID: ROW_ID,
        sessionID: OC_SESSION_ID,
        scope: { workspaceID: WORKSPACE_ID, projectID: PROJECT_ID, userID: USER_ID },
      },
    ]);
    expect(view.pendingForm).toBeNull();
    expect(view.sessionId).toBe(ROW_ID);
  });

  test.each([
    [
      "replyForm rejects with unavailable when workspace is disconnected",
      "reply",
      false,
      [makeSessionRow()],
      "unavailable",
    ],
    [
      "cancelForm rejects with unavailable when workspace is disconnected",
      "cancel",
      false,
      [makeSessionRow()],
      "unavailable",
    ],
    ["replyForm rejects with not-found when no session exists", "reply", true, [], "not-found"],
    ["cancelForm rejects with not-found when no session exists", "cancel", true, [], "not-found"],
  ] as const)("error handling: %s", async (_name, action, connected, sessions, expectedKind) => {
    const personalCoding = makePersonalCodingHarness({ connected, sessions: [...sessions] });
    const run =
      action === "reply"
        ? () =>
            personalCoding.replyForm(USER_ID, WORKSPACE_ID, {
              space: "agents",
              formID: "form_1",
              answer: { storage: "postgres" },
            })
        : () =>
            personalCoding.cancelForm(USER_ID, WORKSPACE_ID, {
              space: "agents",
              formID: "form_1",
            });
    try {
      await run();
      throw new Error("Expected CommandError");
    } catch (error) {
      expect(error).toBeInstanceOf(CommandError);
      expect((error as CommandError).code).toBe(expectedKind);
    }
  });

  test("listSessions returns all spaces sorted without waking compute", async () => {
    const { database } = createFakeDatabase();
    let wakeArg: boolean | undefined;
    const rows = [
      {
        ...makeSessionRow(),
        id: ROW_ID,
        space: "system" as const,
        title: "OTel wiring",
        state: "idle" as const,
      },
      {
        ...makeSessionRow(),
        id: "01994a7d-0000-7000-8000-000000000051",
        space: "agents" as const,
        title: "",
        state: "working" as const,
      },
    ];
    const pc = createPersonalCoding(
      database,
      {
        connected: () => false,
        request: async () => new Response(),
        parentOperation: async () => ({}) as never,
      },
      {
        resolveWorkspace: async (_db, _ws, _user, wake) => {
          wakeArg = wake;
          return {
            workspaceID: WORKSPACE_ID,
            projectID: PROJECT_ID,
            attemptID: null,
            attemptState: null,
          };
        },
        loadAllSessions: async () => rows,
      },
    );
    const list = await pc.listSessions(USER_ID, WORKSPACE_ID);
    expect(wakeArg).toBe(false);
    expect(list.map((s) => ({ space: s.space, title: s.title, state: s.state }))).toEqual([
      { space: "system", title: "OTel wiring", state: "idle" },
      { space: "agents", title: "New session", state: "working" },
    ]);
  });

  test.each([
    ["steers a working session without clobbering cachedMessages or state", false],
    ["preserves working session state when transient steer prompt throws", true],
  ] as const)("mid-turn steer: %s", async (_name, shouldThrow) => {
    const { database } = createFakeDatabase();
    const promptCalls: unknown[] = [];
    const workingRow = { ...makeSessionRow(), state: "working" as const };
    const client = {
      session: {
        active: async () => ({ [OC_SESSION_ID]: true }),
        form: { list: async () => [] },
        prompt: async (input: unknown) => {
          promptCalls.push(input);
          if (shouldThrow) throw new Error("transient rpc timeout");
          return {};
        },
      },
      message: { list: async () => ({ data: [] }) },
    } as unknown as OpenCodeClient;
    const pc = createPersonalCoding(
      database,
      {
        connected: () => true,
        request: async () => new Response(),
        parentOperation: async () => ({}) as never,
      },
      {
        clientFor: () => client,
        resolveWorkspace: async () => ({
          workspaceID: WORKSPACE_ID,
          projectID: PROJECT_ID,
          attemptID: ATTEMPT_ID,
          attemptState: "ready",
        }),
        resolveModel: async () => ({
          modelId: "gpt-5",
          codingReasoning: "medium" as const,
          modelConnection: { connectionID: "conn-1", version: 1 },
        }),
        loadSessions: async () => [workingRow],
        readGitStatus: async () => null,
      },
    );
    if (shouldThrow) {
      await expect(
        pc.prompt(USER_ID, WORKSPACE_ID, {
          text: "Use Postgres instead",
          space: "agents",
          delivery: "steer",
        }),
      ).rejects.toThrow("transient rpc timeout");
    } else {
      const view = await pc.prompt(USER_ID, WORKSPACE_ID, {
        text: "Use Postgres instead",
        space: "agents",
        delivery: "steer",
      });
      expect(view.state).toBe("working");
    }
    expect(promptCalls).toHaveLength(1);
    expect((promptCalls[0] as { delivery?: string }).delivery).toBe("steer");
  });
});

describe("shipWorkspaceToReview branch contract and canonical requirement JSON", () => {
  const CHANGE_BRANCH_RE = /^kabiro\/change-[0-9a-f]{12}$/;
  const BASE_SHA = "9".repeat(40);
  const HEAD_SHA = "a".repeat(40);
  const COMMIT_SHA = "b".repeat(40);

  test.each([
    [
      "creates kabiro/change-<12hex> branch and stages all files in 1 batch RPC on default main branch",
      "main",
      "system",
      [
        { path: ".kabiro/actor-template.json", status: "M" },
        { path: "src/index.ts", status: "??" },
      ],
      [{ sha: HEAD_SHA, message: "init" }],
      1,
      1,
      HEAD_SHA,
      COMMIT_SHA,
    ],
    [
      "creates kabiro/change-<12hex> branch when starting on non-matching feature branch",
      "studio/agents-abc123",
      "agents",
      [{ path: "src/mastra/agents/support.ts", status: "A" }],
      [{ sha: HEAD_SHA, message: "init" }],
      1,
      1,
      HEAD_SHA,
      COMMIT_SHA,
    ],
    [
      "mints a fresh kabiro/change-<12hex> branch when already on a prior change branch",
      "kabiro/change-0123456789ab",
      "ide",
      [{ path: "README.md", status: "M" }],
      [{ sha: HEAD_SHA, message: "init" }],
      1,
      1,
      HEAD_SHA,
      COMMIT_SHA,
    ],
    [
      "resolves distinct ancestor baseSha when shipping already-committed clean feature branch",
      "feature/already-committed",
      "ide",
      [],
      [
        { sha: HEAD_SHA, message: "feature commit" },
        { sha: BASE_SHA, message: "main base commit" },
      ],
      0,
      0,
      BASE_SHA,
      HEAD_SHA,
    ],
  ] as const)(
    "%s",
    async (_name, initialBranch, space, files, commits, expectedStageCount, expectedCommitCount, expectedBaseSha, expectedCommitSha) => {
      const mutations: Array<{ action: string; payload: Record<string, unknown> }> = [];
      const persisted: ShippedWorkspaceRecord[] = [];
      let currentBranch: string = initialBranch;
      let currentHead: string = HEAD_SHA;
      const git = {
        read: async () => ({ branch: currentBranch, head: currentHead, files, commits }),
        mutate: async (
          _workspaceID: string,
          _userID: string,
          action: string,
          payload: Record<string, unknown>,
        ) => {
          mutations.push({ action, payload });
          if (action === "branch-create" && typeof payload["targetBranch"] === "string")
            currentBranch = payload["targetBranch"];
          if (action === "commit") currentHead = COMMIT_SHA;
        },
      } as unknown as ReturnType<typeof createPersonalGit>;

      const result = await shipWorkspaceToReview(
        {} as unknown as Database,
        git,
        {
          userID: USER_ID,
          workspaceID: WORKSPACE_ID,
          projectID: PROJECT_ID,
          space,
          requestedTitle: "Ship studio update",
        },
        async (record) => {
          persisted.push(record);
        },
      );

      expect(result.branch).toMatch(CHANGE_BRANCH_RE);
      expect(result.commitSha).toBe(expectedCommitSha);
      expect(mutations.filter((m) => m.action === "branch-create")).toHaveLength(1);
      expect(result.branch).not.toBe(initialBranch);

      const stageCalls = mutations.filter((m) => m.action === "stage");
      expect(stageCalls).toHaveLength(expectedStageCount);
      for (const stageCall of stageCalls) expect(stageCall.payload["path"]).toBeUndefined();
      expect(mutations.filter((m) => m.action === "commit")).toHaveLength(expectedCommitCount);

      expect(persisted).toHaveLength(1);
      const record = persisted[0];
      expect(record?.branch).toBe(result.branch);
      expect(record?.branch).toMatch(CHANGE_BRANCH_RE);
      expect(record?.baseSha).toBe(expectedBaseSha);
      expect(record?.baseSha).not.toBe(result.commitSha);

      const parsedCanonical = requirementContentInput.safeParse(
        JSON.parse(record?.canonicalSpec ?? ""),
      );
      expect(parsedCanonical.success).toBe(true);
      if (parsedCanonical.success) {
        expect(parsedCanonical.data.acceptanceCriteria.length).toBeGreaterThanOrEqual(1);
        expect(parsedCanonical.data.summary).toContain(result.branch);
      }
    },
  );
});

describe("promptPersonalCoding fast-path RPC count and fallback", () => {
  test.each([
    [
      "existing OpenCode session uses 2 Actor RPCs (session.update + session.prompt) without location/model/get",
      [makeSessionRow({ state: "idle" })],
      false,
      ["session.update", "session.prompt"],
    ],
    [
      "existing OpenCode session falls back to full ensureOpenCodeSession when session.update fails with 404",
      [makeSessionRow({ state: "idle" })],
      true,
      [
        "session.update",
        "location.get",
        "model.list",
        "session.get",
        "session.create",
        "session.prompt",
      ],
    ],
    [
      "brand-new session runs full ensureOpenCodeSession cold path",
      [],
      false,
      ["location.get", "model.list", "session.get", "session.create", "session.prompt"],
    ],
  ] as const)("%s", async (_name, existingSessions, updateFails, expectedPromptRPCs) => {
    const promptRPCs: string[] = [];
    const client = {
      location: {
        get: async () => {
          promptRPCs.push("location.get");
          return { directory: "/workspace/project", project: { directory: "/workspace/project" } };
        },
      },
      model: {
        list: async () => {
          promptRPCs.push("model.list");
          return { data: [{ providerID: "kabiro", id: "kabiro-coding-model" }] };
        },
      },
      session: {
        get: async () => {
          promptRPCs.push("session.get");
          throw new Error("404 not found");
        },
        update: async () => {
          promptRPCs.push("session.update");
          if (updateFails) throw new Error("404 session missing");
        },
        create: async () => {
          promptRPCs.push("session.create");
        },
        prompt: async () => {
          promptRPCs.push("session.prompt");
        },
        active: async () => ({}),
        form: { list: async () => [] },
      },
      message: { list: async () => ({ data: [] }) },
    } as unknown as OpenCodeClient;

    const personalCoding = makePersonalCodingHarness({
      sessions: [...existingSessions],
      client,
      deps: {
        resolveModel: async () => ({
          modelId: "kabiro-coding-model",
          codingReasoning: "medium" as const,
          modelConnection: { connectionID: "conn-1", version: 1 },
        }),
        stream: {
          stopWatcher: () => {},
          syncRunningState: async () => "working",
          startWatcher: () => {},
        },
      },
    });

    await personalCoding.prompt(USER_ID, WORKSPACE_ID, {
      space: "agents",
      text: "Update the agent prompt",
      mode: "build",
    });
    expect(promptRPCs).toEqual([...expectedPromptRPCs]);
  });
});
