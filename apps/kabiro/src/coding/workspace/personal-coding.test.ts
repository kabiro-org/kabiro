import { describe, expect, test } from "bun:test";
import type { FormInfo } from "@opencode/client";
import type { createDatabase } from "#db/client";
import { requirementContentInput } from "#domain/requirement";
import { createActivityWake, type createOpenCodeClient } from "../../agents/agent/api";
import {
  offlineWorkspaceState,
  parseDirtyFiles,
  personalCodingFormCancelInput,
  personalCodingFormReplyInput,
  personalCodingPromptInput,
  pollWatchedSession,
  readPendingForm,
  type ShippedWorkspaceRecord,
  sessionPermissionsForMode,
  shipWorkspaceToReview,
} from "./personal-coding";
import type { createPersonalGit } from "./personal-git";

type OpenCodeClient = ReturnType<typeof createOpenCodeClient>;
type Database = ReturnType<typeof createDatabase>;

const [WORKSPACE_ID, PROJECT_ID, USER_ID, OC_SESSION_ID] = [
  "01994a7d-0000-7000-8000-000000000010",
  "01994a7d-0000-7000-8000-000000000020",
  "01994a7d-0000-7000-8000-000000000030",
  "ses_interview_001",
];

describe("personal coding schemas, permissions, forms, state & ship", () => {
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

  test.each([
    ["starting", "waking"],
    ["ready", "waking"],
    ["paused", "stopped"],
    ["stopped", "stopped"],
    ["failed", "failed"],
    [null, "stopped"],
  ] as const)("offlineWorkspaceState(%s) -> %s", (state, expected) => {
    expect(offlineWorkspaceState(state)).toBe(expected);
  });

  test("mode permissions, dirty file mapping, and readPendingForm filtering", async () => {
    const planPerms = sessionPermissionsForMode("plan");
    expect([
      planPerms.some((r) => r.action === "question" && r.effect === "allow"),
      planPerms.at(-1),
    ]).toEqual([true, { action: "*", resource: "*", effect: "deny" }]);
    expect(sessionPermissionsForMode("build")).toEqual([
      { action: "*", resource: "*", effect: "allow" },
    ]);

    expect(
      parseDirtyFiles([
        { path: "a.ts", status: "??" },
        { path: "b.ts", status: "A " },
        { path: "c.ts", status: " D" },
        { path: "d.ts", status: " M" },
      ]),
    ).toEqual([
      { path: "a.ts", status: "untracked" },
      { path: "b.ts", status: "added" },
      { path: "c.ts", status: "deleted" },
      { path: "d.ts", status: "modified" },
    ]);

    const form: FormInfo = {
      id: "form_1",
      sessionID: OC_SESSION_ID,
      title: "Choose defaults",
      fields: [
        { key: "ext", type: "external", url: "https://example.test" },
        { key: "secret", type: "string", hidden: true },
        { key: "retries", type: "integer", default: "NaN" },
      ],
    };
    expect(
      (
        await readPendingForm(
          { session: { form: { list: async () => [form] } } } as unknown as OpenCodeClient,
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

  test("pollWatchedSession waits through running/forms, settles on idle, and stops on abort", async () => {
    let running = true;
    let hasForm = false;
    let [formNotifies, settled] = [0, 0];
    const abort = new AbortController();
    const wake = createActivityWake(abort.signal);
    const client = {
      session: {
        active: async () => (running ? { [OC_SESSION_ID]: { type: "running" } } : {}),
        form: {
          list: async () =>
            hasForm
              ? [
                  {
                    id: "f1",
                    sessionID: OC_SESSION_ID,
                    title: "Q",
                    fields: [{ key: "k", type: "string" }],
                  },
                ]
              : [],
        },
      },
    } as unknown as OpenCodeClient;

    const done = pollWatchedSession({
      client,
      sessionID: OC_SESSION_ID,
      connected: () => true,
      signal: abort.signal,
      wake,
      onForm: () => {
        formNotifies++;
      },
      onSettled: async () => {
        settled++;
      },
      idleConfirmMs: 10,
      pollMs: 25,
    });
    await Bun.sleep(30);
    expect(settled).toBe(0);
    running = false;
    hasForm = true;
    wake.notify();
    await Bun.sleep(30);
    expect([formNotifies > 0, settled]).toEqual([true, 0]);
    hasForm = false;
    wake.notify();
    await done;
    expect(settled).toBe(1);
    wake.dispose();

    const abort2 = new AbortController();
    const wake2 = createActivityWake(abort2.signal);
    let settled2 = 0;
    running = true;
    const done2 = pollWatchedSession({
      client,
      sessionID: OC_SESSION_ID,
      connected: () => true,
      signal: abort2.signal,
      wake: wake2,
      onForm: () => {},
      onSettled: async () => {
        settled2++;
      },
      idleConfirmMs: 10,
      pollMs: 5_000,
    });
    abort2.abort();
    await done2;
    expect(settled2).toBe(0);
    wake2.dispose();
  });
});
