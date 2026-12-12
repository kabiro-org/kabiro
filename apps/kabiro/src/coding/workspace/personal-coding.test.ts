import { describe, expect, test } from "bun:test";
import type { FormInfo } from "@opencode/client";
import type { createDatabase } from "#db/client";
import { requirementContentInput } from "#domain/requirement";
import type { createOpenCodeClient } from "../../agents/agent/api";
import { CommandError } from "../../shared/command-error";
import {
  createPersonalCoding,
  personalCodingFormCancelInput,
  personalCodingFormReplyInput,
} from "./personal-coding";
import {
  createPersonalCodingStream,
  ensureOpenCodeSession,
  mapPendingForm,
  readPendingForm,
  type WatcherScope,
} from "./personal-coding-sessions";
import { type ShippedWorkspaceRecord, shipWorkspaceToReview } from "./personal-coding-ship";
import type { createPersonalGit } from "./personal-git";
import { createWorkspaceService } from "./service";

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
      {
        key: "streaming",
        type: "boolean",
        title: "Enable streaming",
        default: true,
      },
      {
        key: "temperature",
        type: "number",
        title: "Temperature",
        default: 0.2,
      },
      {
        key: "maxSteps",
        type: "integer",
        title: "Max steps",
        default: 8,
      },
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
  const client = (strings: TemplateStringsArray, ...values: unknown[]) => {
    notifications.push({ sql: strings.join("?"), values });
    return Promise.resolve([]);
  };
  const db = {
    execute: () => Promise.resolve([]),
    insert: () => ({
      values: () => Promise.resolve([]),
    }),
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
  return {
    database: { client, db } as unknown as Database,
    notifications,
    updates,
  };
}

describe("ensureOpenCodeSession permissions", () => {
  test.each([
    {
      name: "plan mode updating existing session allows question before wildcard deny",
      mode: "plan" as const,
      exists: true,
    },
    {
      name: "plan mode creating new session allows question before wildcard deny",
      mode: "plan" as const,
      exists: false,
    },
    {
      name: "build mode updating existing session allows all tools",
      mode: "build" as const,
      exists: true,
    },
    {
      name: "build mode creating new session allows all tools",
      mode: "build" as const,
      exists: false,
    },
  ])("$name", async ({ mode, exists }) => {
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
    {
      name: "maps all supported field types and preserves metadata",
      form: makeFormInfo(),
      expectedFieldKeys: ["storage", "guardrails", "streaming", "temperature", "maxSteps"],
    },
    {
      name: "drops hidden and external fields while keeping visible fields",
      form: makeFormInfo({
        fields: [
          { key: "ext", type: "external", url: "https://example.test", title: "OAuth" },
          { key: "secret", type: "string", hidden: true, default: "x" },
          { key: "retries", type: "integer", default: "NaN" },
          { key: "ratio", type: "number", default: "Infinity" },
        ],
      }),
      expectedFieldKeys: ["retries", "ratio"],
    },
    {
      name: "returns null when no supported visible fields remain",
      form: makeFormInfo({
        fields: [
          { key: "ext", type: "external", url: "https://example.test" },
          { key: "hidden_bool", type: "boolean", hidden: true },
        ],
      }),
      expectedFieldKeys: null,
    },
  ])("mapPendingForm: $name", ({ form, expectedFieldKeys }) => {
    const mapped = mapPendingForm(form);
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
      if (field.type === "number" || field.type === "integer") {
        if (typeof field.default === "number") {
          expect(Number.isFinite(field.default)).toBe(true);
        }
      }
    }
  });

  test.each([
    {
      name: "hydrates first mappable form and skips unmappable entries",
      listResult: [
        makeFormInfo({
          id: "form_ext_only",
          fields: [{ key: "ext", type: "external", url: "https://example.test" }],
        }),
        makeFormInfo({ id: "form_active" }),
      ],
      throws: false,
      expectedID: "form_active",
    },
    {
      name: "returns null when form list is empty",
      listResult: [],
      throws: false,
      expectedID: null,
    },
    {
      name: "returns null safely when client.session.form.list throws",
      listResult: [],
      throws: true,
      expectedID: null,
    },
  ])("readPendingForm: $name", async ({ listResult, throws, expectedID }) => {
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

    const result = await readPendingForm(client, OC_SESSION_ID);
    expect(result?.id ?? null).toBe(expectedID);
  });
});

describe("watcher form and filesystem live invalidation", () => {
  const scope: WatcherScope = {
    workspaceID: WORKSPACE_ID,
    projectID: PROJECT_ID,
    userID: USER_ID,
  };

  test.each([
    {
      name: "form.created for active session emits personal-coding invalidation",
      events: [{ type: "form.created", data: { form: makeFormInfo() } }],
      timestamps: [0],
      expectedPersonalCodingCount: 1,
      expectedStudioCount: 0,
    },
    {
      name: "form.replied and form.cancelled for active session emit personal-coding invalidation",
      events: [
        { type: "form.replied", data: { id: "form_1", sessionID: OC_SESSION_ID, answer: {} } },
        { type: "form.cancelled", data: { id: "form_1", sessionID: OC_SESSION_ID } },
      ],
      timestamps: [0, 100],
      expectedPersonalCodingCount: 2,
      expectedStudioCount: 0,
    },
    {
      name: "form events for another session are ignored",
      events: [
        {
          type: "form.created",
          data: { form: makeFormInfo({ sessionID: "ses_other_session" }) },
        },
        {
          type: "form.replied",
          data: { id: "form_2", sessionID: "ses_other_session", answer: {} },
        },
      ],
      timestamps: [0, 100],
      expectedPersonalCodingCount: 0,
      expectedStudioCount: 0,
    },
    {
      name: "filesystem.changed throttles studio invalidations to once per 1.5s",
      events: [
        { type: "filesystem.changed", data: { file: "src/mastra/index.ts", event: "change" } },
        { type: "filesystem.changed", data: { file: "src/mastra/agents.ts", event: "change" } },
        { type: "filesystem.changed", data: { file: "src/mastra/tools.ts", event: "change" } },
        { type: "filesystem.changed", data: { file: ".kabiro/system.json", event: "change" } },
      ],
      timestamps: [1_000, 1_500, 2_499, 2_500],
      expectedPersonalCodingCount: 0,
      expectedStudioCount: 2,
    },
    {
      name: "session.idle always emits personal-coding and studio invalidations even right after filesystem.changed",
      events: [
        { type: "filesystem.changed", data: { file: "src/mastra/index.ts", event: "change" } },
        { type: "session.idle", data: { sessionID: OC_SESSION_ID } },
      ],
      timestamps: [1_000, 1_100],
      expectedPersonalCodingCount: 1,
      expectedStudioCount: 2,
    },
    {
      name: "mid-turn progress events throttle personal-coding invalidations to once per 1.2s",
      events: [
        { type: "session.tool.called", data: { sessionID: OC_SESSION_ID, tool: "read" } },
        { type: "message.part.updated", data: { part: { sessionID: OC_SESSION_ID } } },
        { type: "session.tool.completed", data: { sessionID: OC_SESSION_ID, tool: "read" } },
        { type: "message.part.updated", data: { part: { sessionID: OC_SESSION_ID } } },
      ],
      timestamps: [1_000, 1_500, 2_199, 2_200],
      expectedPersonalCodingCount: 2,
      expectedStudioCount: 0,
    },
    {
      name: "mid-turn progress events for another session are ignored",
      events: [
        { type: "session.tool.called", data: { sessionID: "ses_other_session", tool: "read" } },
        { type: "message.part.updated", data: { part: { sessionID: "ses_other_session" } } },
      ],
      timestamps: [1_000, 3_000],
      expectedPersonalCodingCount: 0,
      expectedStudioCount: 0,
    },
  ])("$name", async ({ events, timestamps, expectedPersonalCodingCount, expectedStudioCount }) => {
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
      message: {
        list: async () => ({ data: [] }),
      },
      session: {
        active: async () => ({}),
      },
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
  });
});

describe("replyPersonalCodingForm, cancelPersonalCodingForm, and view hydration", () => {
  test.each([
    {
      name: "reply input accepts string, number, boolean, and string[] answers",
      schema: personalCodingFormReplyInput,
      payload: {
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
      valid: true,
    },
    {
      name: "reply input rejects empty formID",
      schema: personalCodingFormReplyInput,
      payload: { formID: "", answer: { storage: "postgres" } },
      valid: false,
    },
    {
      name: "cancel input accepts optional message within 400 chars",
      schema: personalCodingFormCancelInput,
      payload: { space: "system", sessionId: OC_SESSION_ID, formID: "form_1", message: "Skip" },
      valid: true,
    },
    {
      name: "cancel input rejects message over 400 chars",
      schema: personalCodingFormCancelInput,
      payload: { formID: "form_1", message: "x".repeat(401) },
      valid: false,
    },
  ])("schema validation: $name", ({ schema, payload, valid }) => {
    expect(schema.safeParse(payload).success).toBe(valid);
  });

  test.each([
    {
      name: "hydrates pendingForm when connected with active session",
      connected: true,
      sessions: [makeSessionRow()],
      forms: [makeFormInfo({ id: "form_live" })],
      expectedPendingID: "form_live",
    },
    {
      name: "returns pendingForm null when workspace is disconnected",
      connected: false,
      sessions: [makeSessionRow()],
      forms: [makeFormInfo({ id: "form_live" })],
      expectedPendingID: null,
    },
    {
      name: "returns pendingForm null when there is no active session",
      connected: true,
      sessions: [],
      forms: [makeFormInfo({ id: "form_live" })],
      expectedPendingID: null,
    },
  ])(
    "view pendingForm hydration: $name",
    async ({ connected, sessions, forms, expectedPendingID }) => {
      const { database } = createFakeDatabase();
      const client = {
        session: {
          active: async () => ({ [OC_SESSION_ID]: true }),
          form: { list: async () => forms },
        },
        message: { list: async () => ({ data: [] }) },
      } as unknown as OpenCodeClient;
      const personalCoding = createPersonalCoding(
        database,
        {
          connected: () => connected,
          request: async () => new Response(),
          parentOperation: (async () => ({})) as never,
        },
        {
          clientFor: () => client,
          resolveWorkspace: async () => ({
            workspaceID: WORKSPACE_ID,
            projectID: PROJECT_ID,
            attemptID: ATTEMPT_ID,
            attemptState: connected ? "ready" : "starting",
          }),
          loadSessions: async () => sessions as never,
          readGitStatus: async () => null,
        },
      );

      const view = await personalCoding.view(USER_ID, WORKSPACE_ID, { space: "agents" });
      expect(view.pendingForm?.id ?? null).toBe(expectedPendingID);
    },
  );

  test.each([
    {
      name: "replyForm resolves session by row UUID, forwards answer, restarts watcher, and clears pendingForm",
      action: "reply" as const,
      sessionIdInput: ROW_ID,
      answer: {
        storage: "postgres",
        guardrails: ["pii"],
        streaming: true,
        maxSteps: 8,
      } as Record<string, string | number | boolean | string[]>,
    },
    {
      name: "replyForm resolves session by OpenCode session ID",
      action: "reply" as const,
      sessionIdInput: OC_SESSION_ID,
      answer: { storage: "memory" } as Record<string, string | number | boolean | string[]>,
    },
    {
      name: "cancelForm resolves latest session when sessionId omitted and forwards message",
      action: "cancel" as const,
      sessionIdInput: undefined,
      message: "Use defaults instead",
    },
    {
      name: "cancelForm works without optional message",
      action: "cancel" as const,
      sessionIdInput: ROW_ID,
      message: undefined,
    },
  ])("$name", async ({ action, sessionIdInput, answer, message }) => {
    const { database } = createFakeDatabase();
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

    const personalCoding = createPersonalCoding(
      database,
      {
        connected: () => true,
        request: async () => new Response(),
        parentOperation: (async () => ({})) as never,
      },
      {
        clientFor: () => client,
        resolveWorkspace: async () => ({
          workspaceID: WORKSPACE_ID,
          projectID: PROJECT_ID,
          attemptID: ATTEMPT_ID,
          attemptState: "ready",
        }),
        loadSessions: async () => [makeSessionRow()] as never,
        readGitStatus: async () => null,
        stream: {
          stopWatcher: () => {},
          syncRunningState: async () => "working",
          startWatcher: (rowID, _attemptID, sessionID, _prev, scope) => {
            watcherStarts.push({ rowID, sessionID, scope });
          },
        },
      },
    );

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
    {
      name: "replyForm rejects with unavailable when workspace is disconnected",
      action: "reply" as const,
      connected: false,
      sessions: [makeSessionRow()],
      expectedKind: "unavailable",
    },
    {
      name: "cancelForm rejects with unavailable when workspace is disconnected",
      action: "cancel" as const,
      connected: false,
      sessions: [makeSessionRow()],
      expectedKind: "unavailable",
    },
    {
      name: "replyForm rejects with not-found when no session exists",
      action: "reply" as const,
      connected: true,
      sessions: [],
      expectedKind: "not-found",
    },
    {
      name: "cancelForm rejects with not-found when no session exists",
      action: "cancel" as const,
      connected: true,
      sessions: [],
      expectedKind: "not-found",
    },
  ])("error handling: $name", async ({ action, connected, sessions, expectedKind }) => {
    const { database } = createFakeDatabase();
    const personalCoding = createPersonalCoding(
      database,
      {
        connected: () => connected,
        request: async () => new Response(),
        parentOperation: (async () => ({})) as never,
      },
      {
        resolveWorkspace: async () => ({
          workspaceID: WORKSPACE_ID,
          projectID: PROJECT_ID,
          attemptID: ATTEMPT_ID,
          attemptState: connected ? "ready" : "starting",
        }),
        loadSessions: async () => sessions as never,
      },
    );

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
});

describe("shipWorkspaceToReview branch contract and canonical requirement JSON", () => {
  const CHANGE_BRANCH_RE = /^kabiro\/change-[0-9a-f]{12}$/;
  const BASE_SHA = "9".repeat(40);
  const HEAD_SHA = "a".repeat(40);
  const COMMIT_SHA = "b".repeat(40);

  test.each([
    {
      name: "creates kabiro/change-<12hex> branch and stages all files in 1 batch RPC on default main branch",
      initialBranch: "main",
      expectBranchCreate: true,
      space: "system" as const,
      files: [
        { path: ".kabiro/actor-template.json", status: "M" },
        { path: "src/index.ts", status: "??" },
      ],
      commits: [{ sha: HEAD_SHA, message: "init" }],
      expectedStageCount: 1,
      expectedCommitCount: 1,
      expectedBaseSha: HEAD_SHA,
      expectedCommitSha: COMMIT_SHA,
    },
    {
      name: "creates kabiro/change-<12hex> branch when starting on non-matching feature branch",
      initialBranch: "studio/agents-abc123",
      expectBranchCreate: true,
      space: "agents" as const,
      files: [{ path: "src/mastra/agents/support.ts", status: "A" }],
      commits: [{ sha: HEAD_SHA, message: "init" }],
      expectedStageCount: 1,
      expectedCommitCount: 1,
      expectedBaseSha: HEAD_SHA,
      expectedCommitSha: COMMIT_SHA,
    },
    {
      name: "mints a fresh kabiro/change-<12hex> branch when already on a prior change branch",
      initialBranch: "kabiro/change-0123456789ab",
      expectBranchCreate: true,
      space: "ide" as const,
      files: [{ path: "README.md", status: "M" }],
      commits: [{ sha: HEAD_SHA, message: "init" }],
      expectedStageCount: 1,
      expectedCommitCount: 1,
      expectedBaseSha: HEAD_SHA,
      expectedCommitSha: COMMIT_SHA,
    },
    {
      name: "resolves distinct ancestor baseSha when shipping already-committed clean feature branch",
      initialBranch: "feature/already-committed",
      expectBranchCreate: true,
      space: "ide" as const,
      files: [],
      commits: [
        { sha: HEAD_SHA, message: "feature commit" },
        { sha: BASE_SHA, message: "main base commit" },
      ],
      expectedStageCount: 0,
      expectedCommitCount: 0,
      expectedBaseSha: BASE_SHA,
      expectedCommitSha: HEAD_SHA,
    },
  ])(
    "$name",
    async ({
      initialBranch,
      expectBranchCreate,
      space,
      files,
      commits,
      expectedStageCount,
      expectedCommitCount,
      expectedBaseSha,
      expectedCommitSha,
    }) => {
      const mutations: Array<{ action: string; payload: Record<string, unknown> }> = [];
      const persisted: ShippedWorkspaceRecord[] = [];
      let currentBranch: string = initialBranch;
      let currentHead: string = HEAD_SHA;

      const database = {} as unknown as Database;

      const git = {
        read: async () => ({
          branch: currentBranch,
          head: currentHead,
          files,
          commits,
        }),
        mutate: async (
          _workspaceID: string,
          _userID: string,
          action: string,
          payload: Record<string, unknown>,
        ) => {
          mutations.push({ action, payload });
          if (action === "branch-create" && typeof payload["targetBranch"] === "string") {
            currentBranch = payload["targetBranch"];
          }
          if (action === "commit") {
            currentHead = COMMIT_SHA;
          }
        },
      } as unknown as ReturnType<typeof createPersonalGit>;

      const result = await shipWorkspaceToReview(
        database,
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
      const branchCreates = mutations.filter((m) => m.action === "branch-create");
      expect(branchCreates).toHaveLength(expectBranchCreate ? 1 : 0);
      expect(result.branch).not.toBe(initialBranch);

      const stageCalls = mutations.filter((m) => m.action === "stage");
      expect(stageCalls).toHaveLength(expectedStageCount);
      for (const stageCall of stageCalls) {
        expect(stageCall.payload["path"]).toBeUndefined();
      }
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
    {
      name: "existing OpenCode session uses 2 Actor RPCs (session.update + session.prompt) without location/model/get",
      existingSessions: [makeSessionRow({ state: "idle" })],
      updateFails: false,
      expectedPromptRPCs: ["session.update", "session.prompt"],
    },
    {
      name: "existing OpenCode session falls back to full ensureOpenCodeSession when session.update fails with 404",
      existingSessions: [makeSessionRow({ state: "idle" })],
      updateFails: true,
      expectedPromptRPCs: [
        "session.update",
        "location.get",
        "model.list",
        "session.get",
        "session.create",
        "session.prompt",
      ],
    },
    {
      name: "brand-new session runs full ensureOpenCodeSession cold path",
      existingSessions: [],
      updateFails: false,
      expectedPromptRPCs: [
        "location.get",
        "model.list",
        "session.get",
        "session.create",
        "session.prompt",
      ],
    },
  ])("$name", async ({ existingSessions, updateFails, expectedPromptRPCs }) => {
    const { database } = createFakeDatabase();
    const promptRPCs: string[] = [];
    const client = {
      location: {
        get: async () => {
          promptRPCs.push("location.get");
          return {
            directory: "/workspace/project",
            project: { directory: "/workspace/project" },
          };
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

    const personalCoding = createPersonalCoding(
      database,
      {
        connected: () => true,
        request: async () => new Response(),
        parentOperation: (async () => ({})) as never,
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
          modelId: "kabiro-coding-model",
          modelConnection: { connectionID: "conn-1", version: 1 },
        }),
        loadSessions: async () => existingSessions as never,
        readGitStatus: async () => null,
        stream: {
          stopWatcher: () => {},
          syncRunningState: async () => "working",
          startWatcher: () => {},
        },
      },
    );

    await personalCoding.prompt(USER_ID, WORKSPACE_ID, {
      space: "agents",
      text: "Update the agent prompt",
      mode: "build",
    });

    expect(promptRPCs).toEqual([...expectedPromptRPCs]);
  });
});
