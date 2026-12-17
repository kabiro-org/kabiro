import { describe, expect, test } from "bun:test";
import type { FormInfo } from "@opencode/client";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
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

const makeFormInfo = (overrides: Partial<FormInfo> = {}): FormInfo => ({
  id: "form_1",
  sessionID: OC_SESSION_ID,
  title: "Choose agent defaults",
  fields: [
    {
      key: "storage",
      type: "string",
      title: "Storage backend",
      required: true,
      default: "postgres",
      options: [
        { value: "postgres", label: "PostgreSQL" },
        { value: "memory", label: "In-memory" },
      ],
    },
    {
      key: "guardrails",
      type: "multiselect",
      options: [{ value: "pii", label: "PII" }],
      default: ["pii"],
    },
    { key: "streaming", type: "boolean", default: true },
    { key: "maxSteps", type: "integer", default: 8 },
  ],
  ...overrides,
});

const makeSessionRow = (overrides: Record<string, unknown> = {}) => ({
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
  cachedMessages: [{ id: "msg_1", role: "user", text: "Create agent", tools: [], createdAt: 100 }],
  createdAt: new Date("2026-12-12T10:00:00.000Z"),
  updatedAt: new Date("2026-12-12T10:01:00.000Z"),
  ...overrides,
});

function createFakeDatabase() {
  const notifications: Array<{ values: unknown[] }> = [];
  const client = Object.assign(
    (_strings: TemplateStringsArray, ...values: unknown[]) => {
      notifications.push({ values });
      return Promise.resolve([]);
    },
    {
      unsafe: (_query: string, params: unknown[] = []) => {
        notifications.push({ values: [params[0], params.slice(1)] });
        return Promise.resolve([]);
      },
    },
  );
  const dialect = new PgDialect();
  const db = {
    execute: (query: SQL) => {
      const { params } = dialect.sqlToQuery(query);
      notifications.push({ values: [params[0], params.slice(1)] });
      return Promise.resolve([]);
    },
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
      set: () => ({
        where: () =>
          Object.assign(Promise.resolve([]), {
            returning: () => Promise.resolve([{ workspaceId: WORKSPACE_ID }]),
          }),
      }),
    }),
  };
  return { database: { client, db } as unknown as Database, notifications };
}

function makeHarness(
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
      prepareUsage: async () => {},
      settleUsage: async () => {},
      readGitStatus: async () => null,
      ...options.deps,
    },
  );
}

describe("personal coding sessions, forms & stream", () => {
  test.each([
    ["plan", true],
    ["plan", false],
    ["build", true],
    ["build", false],
  ] as const)(
    "ensureOpenCodeSession (%s, exists=%s) sets mode permissions",
    async (mode, exists) => {
      let permissions: Array<{ action: string; resource: string; effect: string }> = [];
      const client = {
        session: {
          get: async () => {
            if (!exists) throw new Error("not found");
            return { id: OC_SESSION_ID };
          },
          update: async (input: { permissions: typeof permissions }) => {
            permissions = input.permissions;
          },
          create: async (input: { permissions: typeof permissions }) => {
            permissions = input.permissions;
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
        expect(
          permissions.findIndex((r) => r.action === "question" && r.effect === "allow"),
        ).toBeGreaterThanOrEqual(0);
        expect(permissions.at(-1)).toEqual({ action: "*", resource: "*", effect: "deny" });
      } else {
        expect(permissions).toEqual([{ action: "*", resource: "*", effect: "allow" }]);
      }
    },
  );

  test("readPendingForm filters hidden/external fields and tolerates empty/failing lists", async () => {
    const filtered = makeFormInfo({
      fields: [
        { key: "ext", type: "external", url: "https://example.test" },
        { key: "secret", type: "string", hidden: true },
        { key: "retries", type: "integer", default: "NaN" },
      ],
    });
    const okClient = {
      session: { form: { list: async () => [filtered] } },
    } as unknown as OpenCodeClient;
    const mapped = await readPendingForm(okClient, OC_SESSION_ID);
    expect(mapped?.fields.map((f) => f.key)).toEqual(["retries"]);
    const errClient = {
      session: {
        form: {
          list: async () => {
            throw new Error("timeout");
          },
        },
      },
    } as unknown as OpenCodeClient;
    expect(await readPendingForm(errClient, OC_SESSION_ID)).toBeNull();
  });

  test.each([
    [
      "form.created emits personal-coding",
      [{ type: "form.created", data: { form: makeFormInfo() } }],
      [0],
      1,
      0,
    ],
    [
      "other session ignored",
      [{ type: "form.created", data: { form: makeFormInfo({ sessionID: "ses_other" }) } }],
      [0],
      0,
      0,
    ],
    [
      "filesystem.changed throttles studio to 1.5s",
      ["a.ts", "b.ts", "c.ts", "d.ts"].map((file) => ({
        type: "filesystem.changed",
        data: { file },
      })),
      [1_000, 1_500, 2_499, 2_500],
      0,
      2,
    ],
    [
      "session.idle emits personal-coding and studio",
      [
        { type: "filesystem.changed", data: { file: "a.ts" } },
        { type: "session.idle", data: { sessionID: OC_SESSION_ID } },
      ],
      [1_000, 1_100],
      1,
      2,
    ],
    [
      "progress events throttle personal-coding to 1.2s",
      [
        { type: "session.tool.called", data: { sessionID: OC_SESSION_ID } },
        { type: "message.part.updated", data: { part: { sessionID: OC_SESSION_ID } } },
        { type: "session.tool.completed", data: { sessionID: OC_SESSION_ID } },
        { type: "message.part.updated", data: { part: { sessionID: OC_SESSION_ID } } },
      ],
      [1_000, 1_500, 2_199, 2_200],
      2,
      0,
    ],
  ] as const)(
    "watcher: %s",
    async (_name, events, timestamps, expectedPersonal, expectedStudio) => {
      const { database, notifications } = createFakeDatabase();
      const scope: WatcherScope = {
        workspaceID: WORKSPACE_ID,
        projectID: PROJECT_ID,
        userID: USER_ID,
      };
      let tick = 0;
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
      const stream = createPersonalCodingStream(
        database,
        () => client,
        () => timestamps[Math.min(tick++, timestamps.length - 1)] ?? 0,
      );
      stream.startWatcher(ROW_ID, ATTEMPT_ID, OC_SESSION_ID, [], scope);
      await done.promise;
      await Bun.sleep(15);
      stream.stopWatcher(ROW_ID);
      const payloads = notifications.map((n) =>
        Array.isArray(n.values[1])
          ? n.values[1].map((v) => JSON.parse(String(v)) as Record<string, unknown>)
          : [],
      );
      expect(payloads.filter((p) => p.some((e) => e["scope"] === "personal-coding"))).toHaveLength(
        expectedPersonal,
      );
      expect(payloads.filter((p) => p.some((e) => e["scope"] === "agents"))).toHaveLength(
        expectedStudio,
      );
    },
  );
});

describe("personal coding controller, forms, steer & ship", () => {
  test.each([
    [
      personalCodingFormReplyInput,
      { formID: "f1", answer: { storage: "pg", streaming: true } },
      true,
    ],
    [personalCodingFormReplyInput, { formID: "", answer: {} }, false],
    [personalCodingFormCancelInput, { formID: "f1", message: "Skip" }, true],
    [personalCodingFormCancelInput, { formID: "f1", message: "x".repeat(401) }, false],
    [personalCodingPromptInput, { text: "Switch", delivery: "steer" }, true],
    [personalCodingPromptInput, { text: "Switch", delivery: "interrupt" }, false],
  ] as const)("schema validation %#", (schema, payload, valid) => {
    expect(schema.safeParse(payload).success).toBe(valid);
  });

  test("replyForm/cancelForm forward to OpenCode, restart watcher, and guard disconnected/missing sessions", async () => {
    let activeForms: FormInfo[] = [makeFormInfo({ id: "form_live" })];
    const calls: string[] = [];
    let watcherStarts = 0;
    const client = {
      session: {
        active: async () => ({ [OC_SESSION_ID]: true }),
        form: {
          list: async () => activeForms,
          reply: async () => {
            calls.push("reply");
            activeForms = [];
          },
          cancel: async () => {
            calls.push("cancel");
            activeForms = [];
          },
        },
      },
      message: { list: async () => ({ data: [] }) },
    } as unknown as OpenCodeClient;
    const service = createWorkspaceService({
      sources: {} as never,
      editors: {} as never,
      personalCoding: makeHarness({
        client,
        deps: {
          stream: {
            stopWatcher: () => {},
            syncRunningState: async () => "working",
            startWatcher: () => {
              watcherStarts++;
            },
          },
        },
      }),
    });
    const view = await service.replyPersonalCodingForm(USER_ID, WORKSPACE_ID, {
      space: "agents",
      sessionId: OC_SESSION_ID,
      formID: "form_live",
      answer: { storage: "postgres" },
    });
    expect(calls).toEqual(["reply"]);
    expect(watcherStarts).toBe(1);
    expect(view.pendingForm).toBeNull();

    await service.cancelPersonalCodingForm(USER_ID, WORKSPACE_ID, {
      space: "agents",
      formID: "form_live",
      message: "Skip",
    });
    expect(calls).toEqual(["reply", "cancel"]);

    await expect(
      makeHarness({ connected: false }).replyForm(USER_ID, WORKSPACE_ID, {
        formID: "f1",
        answer: {},
      }),
    ).rejects.toMatchObject({ code: "unavailable" });
    await expect(
      makeHarness({ sessions: [] }).cancelForm(USER_ID, WORKSPACE_ID, { formID: "f1" }),
    ).rejects.toBeInstanceOf(CommandError);
  });

  test("prompt fast-path uses 2 RPCs, falls back on 404, and supports mid-turn steer", async () => {
    const runPrompt = async (
      existing: ReturnType<typeof makeSessionRow>[],
      updateFails: boolean,
      delivery?: "steer",
    ) => {
      const rpcs: string[] = [];
      const client = {
        location: {
          get: async () => {
            rpcs.push("location.get");
            return { directory: "/ws", project: { directory: "/ws" } };
          },
        },
        model: {
          list: async () => {
            rpcs.push("model.list");
            return { data: [{ providerID: "kabiro", id: "kabiro-coding-model" }] };
          },
        },
        session: {
          get: async () => {
            rpcs.push("session.get");
            throw new Error("404");
          },
          update: async () => {
            rpcs.push("session.update");
            if (updateFails) throw new Error("404");
          },
          create: async () => {
            rpcs.push("session.create");
          },
          prompt: async () => {
            rpcs.push("session.prompt");
          },
          active: async () => ({ [OC_SESSION_ID]: true }),
          form: { list: async () => [] },
        },
        message: { list: async () => ({ data: [] }) },
      } as unknown as OpenCodeClient;
      const pc = makeHarness({
        sessions: existing,
        client,
        deps: {
          resolveModel: async () => ({
            modelId: "kabiro-coding-model",
            codingReasoning: "medium" as const,
            modelConnection: { connectionID: "c1", version: 1 },
          }),
          stream: {
            stopWatcher: () => {},
            syncRunningState: async () => "working",
            startWatcher: () => {},
          },
        },
      });
      await pc.prompt(USER_ID, WORKSPACE_ID, {
        space: "agents",
        text: "Update",
        mode: "build",
        ...(delivery ? { delivery } : {}),
      });
      return rpcs;
    };

    expect(await runPrompt([makeSessionRow({ state: "idle" })], false)).toEqual([
      "session.update",
      "session.prompt",
    ]);
    expect(await runPrompt([makeSessionRow({ state: "idle" })], true)).toEqual([
      "session.update",
      "location.get",
      "model.list",
      "session.get",
      "session.create",
      "session.prompt",
    ]);
    expect(await runPrompt([makeSessionRow({ state: "working" })], false, "steer")).toEqual([
      "session.prompt",
    ]);
  });

  test.each([
    [
      "main",
      "system",
      [{ path: "src/index.ts", status: "M" }],
      [{ sha: "a".repeat(40), message: "init" }],
      1,
      "a".repeat(40),
      "b".repeat(40),
    ],
    [
      "feature/committed",
      "ide",
      [],
      [
        { sha: "a".repeat(40), message: "feat" },
        { sha: "9".repeat(40), message: "base" },
      ],
      0,
      "9".repeat(40),
      "a".repeat(40),
    ],
  ] as const)(
    "shipWorkspaceToReview (%s) creates change branch and canonical spec",
    async (initialBranch, space, files, commits, expectedCommits, expectedBase, expectedCommit) => {
      const mutations: string[] = [];
      const persisted: ShippedWorkspaceRecord[] = [];
      let branch: string = initialBranch;
      let head = "a".repeat(40);
      const git = {
        read: async () => ({ branch, head, files, commits }),
        mutate: async (
          _w: string,
          _u: string,
          action: string,
          payload: Record<string, unknown>,
        ) => {
          mutations.push(action);
          if (action === "branch-create" && typeof payload["targetBranch"] === "string")
            branch = payload["targetBranch"];
          if (action === "commit") head = "b".repeat(40);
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
          requestedTitle: "Ship update",
        },
        async (record) => {
          persisted.push(record);
        },
      );
      expect(result.branch).toMatch(/^kabiro\/change-[0-9a-f]{12}$/);
      expect(result.commitSha).toBe(expectedCommit);
      expect(mutations.filter((m) => m === "commit")).toHaveLength(expectedCommits);
      expect(persisted[0]?.baseSha).toBe(expectedBase);
      expect(
        requirementContentInput.safeParse(JSON.parse(persisted[0]?.canonicalSpec ?? "")).success,
      ).toBe(true);
    },
  );
});
