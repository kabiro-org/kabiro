import { expect, test } from "bun:test";
import { environmentMetadata } from "#domain/project";
import { candidateReviewCallInput } from "#domain/review";
import { createReviewExecutionReader } from "../../apps/kabiro/src/agents/agent/review-execution";
import {
  type EnvironmentSecrets,
  environmentBundleFingerprint,
  type StoredEnvironment,
} from "../../apps/kabiro/src/coding/environments/openbao";
import { createVisualReviewController } from "../../apps/kabiro/src/coding/review/controller";
import type { RuntimeHub } from "../../apps/kabiro/src/coding/runtime/hub";
import { candidateReviewFixture } from "../fixtures/candidate-review";
import { eventually } from "../fixtures/kabiro-process";
import { recordUncreatedWorkspaceAttempt } from "../fixtures/substrate";

type ReviewFixture = Awaited<ReturnType<typeof candidateReviewFixture>>;

const uid = () => crypto.randomUUID();
const run = (name: string, fn: (f: ReviewFixture) => Promise<void>, timeout?: number) =>
  test(
    name,
    async () => {
      const f = await candidateReviewFixture();
      try {
        await fn(f);
      } finally {
        await f.dispose();
      }
    },
    timeout,
  );

function actions(input: Record<string, unknown> = {}) {
  const parsed = candidateReviewCallInput.parse({
    name: "review_execution",
    arguments: { section: "actions", ...input },
  });
  if (parsed.name !== "review_execution") throw new Error("Missing execution tool");
  return parsed.arguments;
}

run(
  "feedback CRUD rejects a stale reply after real row contention",
  async (f) => {
    const sql = f.database.client;
    const review = createVisualReviewController(f.database);
    const release = Promise.withResolvers<void>();
    let holder: Promise<unknown> | undefined;
    let contender: Promise<unknown> | undefined;
    try {
      const input = {
        commandId: uid(),
        kind: "thread" as const,
        body: "Owned exact candidate feedback",
      };
      const created = await review.create(f.changeID, f.userID, input);
      const feedbackID = created.feedbackId;
      if (!feedbackID) throw new Error("Owned feedback identity missing");
      const entered = Promise.withResolvers<number>();
      holder = sql.begin(async (tx) => {
        await tx`SELECT id FROM kabiro.review_feedback WHERE id=${feedbackID} FOR UPDATE`;
        const [conn] = await tx<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        if (!conn) throw new Error("Owned feedback lock connection missing");
        await tx`UPDATE kabiro.review_feedback SET version=version+1 WHERE id=${feedbackID}`;
        entered.resolve(conn.pid);
        await release.promise;
      });
      const holderPID = await entered.promise;
      const staleCommandID = uid();
      contender = review.update(f.changeID, f.userID, {
        commandId: staleCommandID,
        feedbackId: feedbackID,
        expectedVersion: 1,
        action: "reply",
        body: "Stale reply",
      });
      const rejected = contender.then(
        () => {
          throw new Error("Stale feedback reply succeeded");
        },
        (cause: unknown) => cause,
      );
      try {
        await eventually(
          async () =>
            (
              await sql<{ blocked: boolean }[]>`
                SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE ${holderPID} = ANY(pg_blocking_pids(pid))) AS blocked`
            )[0]?.blocked,
          (blocked) => blocked === true,
          "Feedback update did not contend on its actual row lock",
        );
      } finally {
        release.resolve();
      }
      await holder;
      expect(await rejected).toMatchObject({
        message: expect.stringContaining("Feedback changed"),
      });
      expect(
        (
          await sql`SELECT id FROM kabiro.audit_event WHERE id=${staleCommandID} AND kind='review.feedback_command'`
        )[0],
      ).toBeUndefined();
      const reply = {
        commandId: uid(),
        feedbackId: feedbackID,
        expectedVersion: 2,
        action: "reply",
        body: "Current reply",
      };
      await review.update(f.changeID, f.userID, reply);
      await expect(review.update(f.changeID, f.userID, reply)).rejects.toThrow("Feedback changed");
      await review.update(f.changeID, f.userID, {
        commandId: uid(),
        feedbackId: feedbackID,
        expectedVersion: 3,
        action: "resolve",
      });
      expect((await review.get(f.changeID, f.userID)).feedback).toMatchObject([
        {
          id: feedbackID,
          commitSha: f.commit,
          state: "resolved",
          version: 4,
          messages: [{ body: input.body }, { body: reply.body }],
        },
      ]);
      expect(f.requests()).toBe(0);
    } finally {
      release.resolve();
      await Promise.allSettled([holder, contender]);
    }
  },
  30_000,
);

run(
  "review projections keep native microsecond ordering, finding lineage and recording scenario bounds",
  async (f) => {
    const sql = f.database.client;
    const review = createVisualReviewController(f.database);
    const [sourceID, retryID, findingID, recordingID] = [uid(), uid(), uid(), uid()];
    await sql`INSERT INTO kabiro.candidate_review(id,verification_id,change_id,commit_sha,base_sha,created_by,ordinal,created_at) VALUES
      (${sourceID},${f.verificationID},${f.changeID},${f.commit},${"a".repeat(40)},${f.userID},2,'2050-01-01 00:00:00.000002+00'),
      (${retryID},${f.verificationID},${f.changeID},${f.commit},${"a".repeat(40)},${f.userID},3,'2050-01-01 00:00:00.000001+00')`;
    for (const [
      reviewID,
      id,
      title,
      category,
      expected,
      observationKind,
      mediaStartedMs,
      startedAt,
    ] of [
      [
        sourceID,
        "z-first",
        "First",
        "normal",
        "Original candidate",
        "app",
        20,
        "2050-01-01 00:00:00.000001+00",
      ],
      [
        sourceID,
        "source-case",
        "Source",
        "normal",
        "Source only",
        "source",
        30,
        "2050-01-01 00:00:00.000002+00",
      ],
      [
        sourceID,
        "a-next",
        "Next",
        "boundary",
        "Later app case",
        "app",
        80,
        "2050-01-01 00:00:00.000003+00",
      ],
      [
        retryID,
        "retry-case",
        "Retry",
        "normal",
        "Other review",
        "app",
        0,
        "2050-01-01 00:00:00.000001+00",
      ],
    ] as const) {
      await sql`UPDATE kabiro.candidate_review SET scenarios = scenarios || ${JSON.stringify([
        {
          reviewId: reviewID,
          id,
          title,
          category,
          criterion: 1,
          expected,
          state: "completed",
          startedAt,
          endedAt: startedAt,
          observed: null,
          mediaStartedMs,
          mediaSessionId: null,
          status: "passed",
          observationKind,
        },
      ])}::jsonb WHERE id=${reviewID}`;
    }
    const fallback = await review.get(f.changeID, f.userID);
    expect(fallback.scenarios.map((i) => i.id)).toEqual(["z-first", "source-case", "a-next"]);
    expect(fallback.scenarios.every((i) => i.startedMs === 0 && i.endedMs === null)).toBe(true);
    await sql`INSERT INTO kabiro.candidate_review(id,verification_id,change_id,commit_sha,base_sha,created_by,ordinal,finding_source_id,created_at)
      VALUES(${findingID},${f.verificationID},${f.changeID},${f.commit},${"a".repeat(40)},${f.userID},4,${sourceID},'2050-01-01 00:00:00.000003+00')`;
    await sql`INSERT INTO kabiro.review_media(id,change_id,review_id,created_by,kind,commit_sha,state,byte_length,sha256,duration_ms,created_at) VALUES
      (${recordingID},${f.changeID},${sourceID},${f.userID},'recording',${f.commit},'complete',1,${"a".repeat(64)},100,'2050-01-01 00:00:00.000001+00'),
      (${uid()},${f.changeID},${findingID},${f.userID},'recording',${f.commit},'unavailable',NULL,NULL,NULL,'2050-01-01 00:00:00.000003+00')`;
    const playback = await review.get(f.changeID, f.userID);
    expect(playback).toMatchObject({
      recording: { id: recordingID, commitSha: f.commit, durationMs: 100 },
      recordingCurrent: true,
      currentCommitSha: f.commit,
    });
    expect(playback.scenarios).toMatchObject([
      { id: "z-first", startedMs: 20, endedMs: 80, hasRecordingPosition: true },
      { id: "source-case", startedMs: 30, endedMs: 80, hasRecordingPosition: true },
      { id: "a-next", startedMs: 80, endedMs: 100, hasRecordingPosition: true },
    ]);
    expect(f.requests()).toBe(0);
  },
  30_000,
);

run(
  "execution receipts use the last successful exact candidate and preserve microsecond cutoffs and pages",
  async (f) => {
    let nativeReads = 0;
    const read = createReviewExecutionReader(f.database, {
      async request() {
        nativeReads++;
        throw new Error("Receipt reads must not contact native history");
      },
    });
    const scope = {
      id: f.reviewID,
      changeID: f.changeID,
      commitSHA: f.commit,
      attemptID: f.attemptID,
    };
    await f.database
      .client`UPDATE kabiro.agent_turn SET meta=meta || jsonb_build_object('committedAt', '2050-01-01 00:00:00.000001+00') WHERE id=${f.initial.id}`;
    await f.database.client`INSERT INTO kabiro.agent_turn(
      id,command_id,project_id,ticket_id,change_id,created_by,input,authority,state,created_at,updated_at,meta)
      SELECT gen_random_uuid(),gen_random_uuid(),change.project_id,change.ticket_id,change.id,change.created_by,
        ${JSON.stringify({ kind: "change-prompt", commandId: uid(), text: "Receipt turn", projectId: f.projectID, ticketId: f.ticketID, changeId: f.changeID, conversationId: null, createdBy: f.userID })}::jsonb,
        ${JSON.stringify(f.initial.authority)}::jsonb,
        'completed'::kabiro.agent_turn_state,
        CASE WHEN seq IN (36,37) THEN '2050-01-01 00:00:00.000003+00' WHEN seq=35 THEN '2050-01-01 00:00:00.000002+00' ELSE '2050-01-01 00:00:00.000001+00' END::timestamptz,
        '2050-01-01 00:00:00.000001+00'::timestamptz,
        jsonb_build_object(
          'inputDigest', ${"a".repeat(64)}::text,
          'committedSha', CASE WHEN seq IN (34,35) THEN ${f.commit} ELSE ${"c".repeat(40)} END,
          'parentSha', change.base_sha,
          'committedAt', CASE WHEN seq=34 THEN '2050-01-01 00:00:00.000004+00' WHEN seq=35 THEN '2050-01-01 00:00:00.000002+00' ELSE '2050-01-01 00:00:00.000001+00' END
        )
      FROM kabiro.change change CROSS JOIN generate_series(2,37) AS seq WHERE change.id=${f.changeID}`;
    const first = await read(scope, actions({ section: "receipts" }));
    if (!("commits" in first)) throw new Error("Missing candidate receipts");
    expect(first.nextOffset).toBe(32);
    expect(first.commits).toHaveLength(32);
    expect(first.commits[0]).toMatchObject({
      id: f.initial.id,
      state: "completed",
      commit: f.commit,
      expectedParent: "a".repeat(40),
      source: "agent",
    });
    expect(JSON.stringify(first)).not.toContain("Private");
    const second = await read(scope, actions({ section: "receipts", offset: 32 }));
    if (!("commits" in second)) throw new Error("Missing receipt continuation");
    expect(second.commits).toHaveLength(3);
    expect(second.nextOffset).toBeNull();
    expect(await read(scope, actions({ section: "receipts", offset: 36 }))).toMatchObject({
      commits: [],
      nextOffset: null,
    });
    for (const missing of [
      { commitSHA: "f".repeat(40) },
      { changeID: uid() },
      { attemptID: uid() },
    ]) {
      await expect(
        read({ ...scope, ...missing }, actions({ section: "receipts" })),
      ).rejects.toThrow("Exact candidate execution receipts are unavailable");
    }
    expect(nativeReads).toBe(0);
    expect(f.requests()).toBe(0);
  },
  30_000,
);

test("execution history uses only recorded implementation ancestry, bounded pages and redacted inputs", async () => {
  const stored = new Map<string, StoredEnvironment>();
  let incorrectFingerprint = false;
  const secrets: EnvironmentSecrets = {
    configured: true,
    async create(key, value) {
      stored.set(key, value);
    },
    async read(key) {
      const value = stored.get(key);
      return incorrectFingerprint && value ? { ...value, fingerprint: "e".repeat(64) } : value;
    },
  };
  const signingKey = "review-execution-test-signing-key";
  const f = await candidateReviewFixture(undefined, undefined, false, async (sql, ctx) => {
    const commandID = uid();
    const key = `projects/${ctx.projectID}/development/${commandID}`;
    const bundle = {
      variables: [
        { name: "APP_DISPLAY", value: "a b c", runtime: true, verification: false },
        {
          name: "QA_VALUE",
          value: "protected variable with spaces",
          runtime: false,
          verification: true,
        },
      ],
    };
    const value: StoredEnvironment = {
      commandID,
      fingerprint: environmentBundleFingerprint(signingKey, {
        commandID,
        version: 0,
        variables: bundle.variables,
      }),
      bundle,
    };
    const manifestObject = environmentMetadata(value.bundle);
    stored.set(key, value);
    await sql`INSERT INTO kabiro.project_environment(project_id,environment,version,manifest,secret_key,updated_by)
      VALUES(${ctx.projectID},'development',1,${JSON.stringify(manifestObject)}::jsonb,${key},${ctx.userID})
      ON CONFLICT(project_id,environment) DO UPDATE
        SET version=excluded.version,manifest=excluded.manifest,secret_key=excluded.secret_key,updated_by=excluded.updated_by,updated_at=now()`;
  });
  const [intent] = await f.database.client<{ sessionID: string }[]>`
    SELECT coding_session_id AS "sessionID" FROM kabiro.agent_turn WHERE id=${f.initial.id} AND coding_prompt_id IS NOT NULL`;
  if (!intent) throw new Error("Missing implementation intent");
  const root = intent.sessionID;
  const child = "owned-child";
  let command = "echo 0";
  let patchText: string | undefined;
  let oversizedInventory = false;
  const reads: Array<{ attempt: string; path: string; query: Record<string, string> }> = [];
  const native: Pick<RuntimeHub, "request"> = {
    async request(attempt, channel, req) {
      expect([channel, req.method]).toEqual(["agent", "GET"]);
      const url = new URL(req.url);
      reads.push({ attempt, path: url.pathname, query: Object.fromEntries(url.searchParams) });
      if (url.pathname === `/api/session/${root}`)
        return Response.json({ data: { id: root, location: { directory: "/workspace/project" } } });
      if (url.pathname === "/api/session") {
        return Response.json({
          data:
            url.searchParams.get("parentID") === root
              ? [{ id: child, parentID: root, location: { directory: "/workspace/project" } }]
              : [],
          cursor: {},
        });
      }
      if (url.pathname === `/api/session/${root}/message`) {
        if (url.searchParams.get("cursor") === "next-native-page")
          return Response.json({ data: [], cursor: {} });
        return Response.json({
          data: [
            {
              id: "owned-message",
              type: "assistant",
              time: { created: 1, completed: 2 },
              content: Array.from({ length: oversizedInventory ? 2_000 : 14 }, (_, i) => ({
                id: `action-${i}`,
                type: "tool",
                name: oversizedInventory
                  ? `owned-inventory-tool-${i}`
                  : i === 0 && patchText
                    ? "patch"
                    : "shell",
                state: {
                  status: "completed",
                  input:
                    i === 0 && patchText
                      ? { patchText }
                      : {
                          command:
                            i === 13
                              ? `pnpm test ${"x".repeat(12_000)}`
                              : i === 0
                                ? command
                                : `echo ${i}`,
                        },
                  content: [{ type: "text", text: "private-output" }],
                },
                time: { created: 1, completed: 2 },
              })),
            },
          ],
          cursor: { next: "next-native-page" },
        });
      }
      if (url.pathname === `/api/session/${child}/message`)
        return Response.json({ data: [], cursor: {} });
      throw new Error(`Unexpected native action route ${url.pathname}`);
    },
  };
  const read = createReviewExecutionReader(f.database, native, secrets, signingKey);
  try {
    await f.database
      .client`UPDATE kabiro.agent_turn SET coding_runtime_attempt_id=${f.attemptID} WHERE id=${f.initial.id}`;
    const turn = await f.activeReview();
    const scope = {
      id: f.reviewID,
      changeID: f.changeID,
      commitSHA: f.commit,
      attemptID: f.attemptID,
    };
    const first = await read(scope, actions());
    expect(first).toMatchObject({
      candidate: f.commit,
      sessionID: root,
      totalSessions: 2,
      actionsInPage: 14,
      nextOffset: 12,
      nextCursor: "next-native-page",
    });
    expect("actions" in first && first.actions).toHaveLength(12);
    expect(JSON.stringify(first)).not.toContain("private-output");
    expect(JSON.stringify(first)).not.toContain(turn.sessionID);
    const inventory = await read(scope, actions({ section: "inventory" }));
    expect(inventory).toMatchObject({
      candidate: f.commit,
      sessionID: root,
      totalSessions: 2,
      actionsInPage: 14,
      tools: [{ name: "shell", actions: Array.from({ length: 14 }, (_, i) => i) }],
      nextCursor: "next-native-page",
      nextSession: null,
    });
    expect(JSON.stringify(inventory)).not.toContain("echo 0");
    expect(JSON.stringify(inventory)).not.toContain("private-output");
    expect(
      await read(scope, actions({ section: "inventory", cursor: "next-native-page" })),
    ).toMatchObject({
      actionsInPage: 0,
      tools: [],
      nextCursor: null,
      nextSession: 1,
    });
    expect(await read(scope, actions({ section: "inventory", session: 1 }))).toMatchObject({
      actionsInPage: 0,
      tools: [],
      nextCursor: null,
      nextSession: null,
    });
    const next = await read(scope, actions({ offset: 12 }));
    expect("actions" in next && next.actions).toHaveLength(2);
    expect(next).toMatchObject({ nextOffset: null });
    const long = await read(scope, actions({ action: 13, inputOffset: 1_024 }));
    if (!("actions" in long)) throw new Error("Missing owned actions");
    expect(long.actions[0]).toMatchObject({ inputStartsAt: 1_024, nextInputOffset: 9_024 });
    expect(Buffer.byteLength(long.actions[0]?.input ?? "")).toBe(8_000);
    await read(scope, actions({ cursor: "next-native-page" }));
    expect(reads.at(-1)?.query).toMatchObject({ cursor: "next-native-page", limit: "20" });
    expect(await read(scope, actions({ session: 1 }))).toMatchObject({
      sessionID: child,
      actions: [],
      nextCursor: null,
    });
    expect(reads.every((r) => r.attempt === f.attemptID)).toBe(true);

    patchText =
      "*** Add File: /tmp/opencode/reader.mjs\n" +
      '+const marker = "a b c";\n' +
      '+const auth = {"password":"private-helper-password"};\n' +
      `+await sql\`SELECT id FROM qa_viewers WHERE id = \${ownedID}\`;\n` +
      `+// ${"x".repeat(9_000)}\n`;
    const patchIndex = await read(scope, actions());
    if (!("actions" in patchIndex)) throw new Error("Missing helper action index");
    expect(patchIndex.actions[0]?.input).not.toContain("SELECT id FROM qa_viewers");
    expect(patchIndex.actions[0]?.input).toContain('"bodyAvailable":true');
    const selectedPatch = await read(scope, actions({ action: 0 }));
    if (!("actions" in selectedPatch)) throw new Error("Missing selected helper patch");
    expect(selectedPatch.actions[0]?.input).toContain("SELECT id FROM qa_viewers");
    expect(selectedPatch.actions[0]?.redacted).toBe(true);
    expect(JSON.stringify(selectedPatch)).not.toContain("a b c");
    expect(JSON.stringify(selectedPatch)).not.toContain("private-helper-password");
    expect(selectedPatch.actions[0]).toMatchObject({
      inputTruncated: true,
      nextInputOffset: 8_000,
    });
    const remainingPatch = await read(scope, actions({ action: 0, inputOffset: 8_000 }));
    if (!("actions" in remainingPatch)) throw new Error("Missing helper continuation");
    expect(remainingPatch.actions[0]).toMatchObject({
      inputStartsAt: 8_000,
      inputTruncated: false,
      nextInputOffset: null,
    });
    expect(
      JSON.parse(`${selectedPatch.actions[0]?.input}${remainingPatch.actions[0]?.input}`).patchText,
    ).toContain("SELECT id FROM qa_viewers");
    expect(reads.at(-1)?.path).toBe(`/api/session/${root}/message`);

    patchText = undefined;
    oversizedInventory = true;
    await expect(read(scope, actions({ section: "inventory" }))).rejects.toThrow(
      "Execution inventory exceeds the response limit",
    );
    const detailedFallback = await read(scope, actions());
    expect(detailedFallback).toMatchObject({ actionsInPage: 2_000, nextOffset: 12 });
    expect("actions" in detailedFallback && detailedFallback.actions).toHaveLength(12);
    oversizedInventory = false;

    command = "printf '%s' 'a b c' 'protected variable with spaces'";
    const beforeSecrets = reads.length;
    expect(await createReviewExecutionReader(f.database, native)(scope, actions())).toMatchObject({
      unavailable: "Historical input redaction is unavailable",
    });
    expect(reads.length).toBe(beforeSecrets);
    incorrectFingerprint = true;
    expect(await read(scope, actions())).toMatchObject({
      unavailable: "Historical input redaction is unavailable",
    });
    expect(reads.length).toBe(beforeSecrets);
    incorrectFingerprint = false;
    const redacted = await read(scope, actions());
    expect(JSON.stringify(redacted)).not.toContain("a b c");
    expect(JSON.stringify(redacted)).not.toContain("protected variable with spaces");
    expect("actions" in redacted && redacted.actions[0]?.redacted).toBe(true);
  } finally {
    await f.dispose();
  }
});

test.each([
  ["workspace", "Implementation history has an uninspectable Workspace identity"],
  ["environment", "Historical environment identity is unavailable"],
] as const)(
  "missing historical %s identity fails closed before contacting native history",
  async (missing, expected) => {
    const f = await candidateReviewFixture();
    let reads = 0;
    const read = createReviewExecutionReader(f.database, {
      async request() {
        reads++;
        throw new Error("Unadmitted native read");
      },
    });
    try {
      if (missing === "environment") {
        const sql = f.database.client;
        await sql`UPDATE kabiro.runtime_attempt SET state='stopped' WHERE id=${f.attemptID}`;
        const missingEnv = await recordUncreatedWorkspaceAttempt(f.database, {
          workspaceID: f.workspaceID,
          generation: 2,
          createdBy: f.userID,
          revision: f.commit,
          parentHash: "a".repeat(64),
          childHash: "b".repeat(64),
          connectorURL: "wss://owned-build.kabiro.invalid/internal/runtime-connect",
          state: "stopped",
          recordEnvironment: false,
        });
        await sql`UPDATE kabiro.runtime_attempt SET state='ready' WHERE id=${f.attemptID}`;
        await sql`UPDATE kabiro.agent_turn SET coding_runtime_attempt_id=${missingEnv} WHERE id=${f.initial.id}`;
      }
      await f.activeReview();
      expect(
        await read(
          { id: f.reviewID, changeID: f.changeID, commitSHA: f.commit, attemptID: f.attemptID },
          actions(),
        ),
      ).toMatchObject({ unavailable: expected });
      expect(reads).toBe(0);
    } finally {
      await f.dispose();
    }
  },
);
