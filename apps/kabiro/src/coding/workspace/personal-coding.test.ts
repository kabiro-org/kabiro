import { describe, expect, test } from "bun:test";
import type { FormInfo } from "@opencode/client";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import type { createDatabase } from "#db/client";
import { requirementContentInput } from "#domain/requirement";
import type { createOpenCodeClient } from "../../agents/agent/api";
import { CommandError } from "../../shared/command-error";
import {
  createPersonalCoding,
  personalCodingFormCancelInput,
  personalCodingFormReplyInput,
  personalCodingPromptInput,
} from "./personal-coding";
import {
  ensureOpenCodeSession,
  readPendingForm,
  type ShippedWorkspaceRecord,
  shipWorkspaceToReview,
} from "./personal-coding-sessions";
import type { createPersonalGit } from "./personal-git";

type OpenCodeClient = ReturnType<typeof createOpenCodeClient>;
type Database = ReturnType<typeof createDatabase>;

const [WORKSPACE_ID, PROJECT_ID, USER_ID, ATTEMPT_ID, ROW_ID, OC_SESSION_ID] = [
  "01994a7d-0000-7000-8000-000000000010",
  "01994a7d-0000-7000-8000-000000000020",
  "01994a7d-0000-7000-8000-000000000030",
  "01994a7d-0000-7000-8000-000000000040",
  "01994a7d-0000-7000-8000-000000000050",
  "ses_interview_001",
];

const makeFormInfo = (ov: Partial<FormInfo> = {}): FormInfo => ({
  id: "form_1",
  sessionID: OC_SESSION_ID,
  title: "Choose defaults",
  fields: [
    {
      key: "storage",
      type: "string",
      required: true,
      default: "postgres",
      options: [{ value: "postgres", label: "PostgreSQL" }],
    },
  ],
  ...ov,
});
const makeSessionRow = (ov: Record<string, unknown> = {}) => ({
  id: ROW_ID,
  workspaceId: WORKSPACE_ID,
  title: "Build agent",
  runtimeAttemptId: ATTEMPT_ID,
  opencodeSessionId: OC_SESSION_ID,
  state: "working" as const,
  activePromptId: "msg_1",
  modelId: "kabiro-coding-model",
  modelConnection: null,
  codingReasoning: null,
  lastError: null,
  lastCheckpointTree: "msg_1",
  createdAt: new Date("2026-12-12T10:00:00.000Z"),
  updatedAt: new Date("2026-12-12T10:01:00.000Z"),
  ...ov,
});

function makeHarness(
  options: {
    connected?: boolean;
    sessions?: ReturnType<typeof makeSessionRow>[];
    client?: OpenCodeClient;
    deps?: Partial<NonNullable<Parameters<typeof createPersonalCoding>[2]>>;
  } = {},
) {
  const connected = options.connected ?? true;
  const dialect = new PgDialect();
  const limit = () =>
    Promise.resolve([{ projectId: PROJECT_ID, id: WORKSPACE_ID, ownerUserId: USER_ID }]);
  const db = {
    execute: (q: SQL) => {
      dialect.sqlToQuery(q);
      return Promise.resolve([]);
    },
    select: () => ({
      from: () => ({ innerJoin: () => ({ where: () => ({ limit }) }), where: () => ({ limit }) }),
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
  const client = Object.assign(() => Promise.resolve([]), { unsafe: () => Promise.resolve([]) });
  return createPersonalCoding(
    { client, db } as unknown as Database,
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

describe("personal coding sessions, forms, steer & ship", () => {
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
          update: async (i: { permissions: typeof permissions }) => {
            permissions = i.permissions;
          },
          create: async (i: { permissions: typeof permissions }) => {
            permissions = i.permissions;
          },
        },
      } as unknown as OpenCodeClient;
      await ensureOpenCodeSession(client, {
        sessionID: OC_SESSION_ID,
        title: "Kabiro ide",
        location: { directory: "/workspace/project" },
        modelID: "kabiro-coding-model",
        mode,
      });
      if (mode === "plan")
        expect([
          permissions.some((r) => r.action === "question" && r.effect === "allow"),
          permissions.at(-1),
        ]).toEqual([true, { action: "*", resource: "*", effect: "deny" }]);
      else expect(permissions).toEqual([{ action: "*", resource: "*", effect: "allow" }]);
    },
  );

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
    [personalCodingPromptInput, { text: "Edit", space: "ide" }, false],
  ] as const)("schema validation %#", (schema, payload, valid) =>
    expect(schema.safeParse(payload).success).toBe(valid),
  );

  test("readPendingForm, replyForm/cancelForm, prompt fast-path, fallback, and steer", async () => {
    const filtered = makeFormInfo({
      fields: [
        { key: "ext", type: "external", url: "https://example.test" },
        { key: "secret", type: "string", hidden: true },
        { key: "retries", type: "integer", default: "NaN" },
      ],
    });
    expect(
      (
        await readPendingForm(
          { session: { form: { list: async () => [filtered] } } } as unknown as OpenCodeClient,
          OC_SESSION_ID,
        )
      )?.fields.map((f) => f.key),
    ).toEqual(["retries"]);
    expect(
      await readPendingForm(
        {
          session: {
            form: {
              list: async () => {
                throw new Error("timeout");
              },
            },
          },
        } as unknown as OpenCodeClient,
        OC_SESSION_ID,
      ),
    ).toBeNull();

    let activeForms: FormInfo[] = [makeFormInfo({ id: "form_live" })];
    const calls: string[] = [];
    const formClient = {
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
    const pc = makeHarness({ client: formClient });
    expect(
      (
        await pc.replyForm(USER_ID, WORKSPACE_ID, {
          sessionId: OC_SESSION_ID,
          formID: "form_live",
          answer: { storage: "postgres" },
        })
      ).pendingForm,
    ).toBeNull();
    await pc.cancelForm(USER_ID, WORKSPACE_ID, { formID: "form_live", message: "Skip" });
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

    const runPrompt = async (
      existing: ReturnType<typeof makeSessionRow>[],
      updateFails: boolean,
      delivery?: "steer",
    ) => {
      const rpcs: string[] = [];
      const rec =
        <T>(n: string, fn: () => T) =>
        async () => {
          rpcs.push(n);
          return fn();
        };
      const client = {
        location: {
          get: rec("location.get", () => ({ directory: "/ws", project: { directory: "/ws" } })),
        },
        model: {
          list: rec("model.list", () => ({
            data: [{ providerID: "kabiro", id: "kabiro-coding-model" }],
          })),
        },
        session: {
          get: rec("session.get", () => {
            throw new Error("404");
          }),
          update: rec("session.update", () => {
            if (updateFails) throw new Error("404");
          }),
          create: rec("session.create", () => undefined),
          prompt: rec("session.prompt", () => undefined),
          active: async () => ({ [OC_SESSION_ID]: true }),
          form: { list: async () => [] },
        },
        message: { list: async () => ({ data: [] }) },
      } as unknown as OpenCodeClient;
      await makeHarness({
        sessions: existing,
        client,
        deps: {
          resolveModel: async () => ({
            modelId: "kabiro-coding-model",
            codingReasoning: "medium" as const,
            modelConnection: { connectionID: "c1", version: 1 },
          }),
        },
      }).prompt(USER_ID, WORKSPACE_ID, {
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
      [{ path: "src/index.ts", status: "M" }],
      [{ sha: "a".repeat(40), message: "init" }],
      1,
      "a".repeat(40),
      "b".repeat(40),
    ],
    [
      "feature/committed",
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
    "shipWorkspaceToReview (%s)",
    async (initialBranch, files, commits, expectedCommits, expectedBase, expectedCommit) => {
      const [mutations, persisted] = [[] as string[], [] as ShippedWorkspaceRecord[]];
      let [branch, head]: [string, string] = [initialBranch, "a".repeat(40)];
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
      const res = await shipWorkspaceToReview(
        {} as unknown as Database,
        git,
        {
          userID: USER_ID,
          workspaceID: WORKSPACE_ID,
          projectID: PROJECT_ID,
          requestedTitle: "Ship update",
        },
        async (r) => {
          persisted.push(r);
        },
      );
      expect([
        res.commitSha,
        mutations.filter((m) => m === "commit").length,
        persisted[0]?.baseSha,
        requirementContentInput.safeParse(JSON.parse(persisted[0]?.canonicalSpec ?? "")).success,
      ]).toEqual([expectedCommit, expectedCommits, expectedBase, true]);
      expect(res.branch).toMatch(/^kabiro\/change-[0-9a-f]{12}$/);
    },
  );
});
