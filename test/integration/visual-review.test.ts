import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { pendingReviewThreads, visualReviewSchema } from "#domain/review";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { createAgentController } from "../../apps/kabiro/src/agents/agent/controller";
import {
  createReviewService,
  createVisualReviewController,
} from "../../apps/kabiro/src/coding/review/controller";
import { createReviewMedia } from "../../apps/kabiro/src/coding/review/media";
import type { KabiroServices } from "../../apps/kabiro/src/platform/server-functions/context";
import {
  type ServerResult,
  serverCall,
} from "../../apps/kabiro/src/platform/server-functions/result";
import {
  candidateReviewFixture,
  createBuildBrowserFixture as createBuildBrowserController,
} from "../fixtures/candidate-review";
import { buildModelID } from "../fixtures/change-agent-turns";
import { withOwnedResource } from "../fixtures/integration-helpers";
import { eventually } from "../fixtures/kabiro-process";
import { observe } from "../fixtures/pinned-opencode";
import { memoryPrivateObjects } from "../fixtures/private-objects";
import {
  compiledKabiroEndpoint,
  decodeKabiroResponse as decodeResponse,
  kabiroFunctionRequest,
} from "../fixtures/server-functions";
import { fixtureValue } from "../fixtures/value";

type ReviewFixture = Awaited<ReturnType<typeof candidateReviewFixture>>;
type AdmitSql = Parameters<ReturnType<typeof createChangeAdmission>["admitIn"]>[0];
type BrowserCtl = ReturnType<typeof createBuildBrowserController>;
type MediaCtx = {
  f: ReviewFixture;
  objects: ReturnType<typeof memoryPrivateObjects>;
  media: ReturnType<typeof createReviewMedia>;
};

const uid = () => crypto.randomUUID();
const webmHeader = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4]);
const withReview = <T>(fn: (f: ReviewFixture) => Promise<T>) =>
  withOwnedResource(candidateReviewFixture, fn);
const sampleJpeg = () => {
  const jpeg = new Uint8Array(32);
  jpeg.set([0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, 0, 1, 0, 1]);
  return jpeg;
};

const admitPrompt = (f: ReviewFixture) => async (sql: AdmitSql, text: string, commandId: string) =>
  (
    await createChangeAdmission(f.database, buildModelID).admitIn(sql, f.changeID, f.userID, {
      kind: "change-prompt",
      commandId,
      text,
    })
  ).turn.id;

async function startRevisionTurn(f: ReviewFixture, turnId: string | null | undefined) {
  const owner = await f.turns.claimPending(fixtureValue(turnId, "turnId"));
  if (!owner?.ownerToken) throw new Error("Missing revision owner");
  await f.database
    .client`UPDATE kabiro.agent_turn SET coding_runtime_attempt_id=${f.attemptID} WHERE id=${owner.id}`;
  await f.database
    .client`UPDATE kabiro.change SET session_active_turn_id=${owner.id},session_state='starting' WHERE id=${f.changeID}`;
  await f.turns.beginDispatch(owner.id, owner.ownerToken);
  return { id: owner.id, ownerToken: owner.ownerToken };
}

function wireRecordingHub(
  f: ReviewFixture,
  opts: {
    turnID?: string;
    data?: Buffer;
    onStart?: () => unknown;
    onFinish?: (count: number) => unknown;
    onChunk?: (offset: number) => unknown;
    preserveNonBrowser?: boolean;
  } = {},
) {
  const actions: string[] = [];
  const parent = f.hub.parentOperation.bind(f.hub);
  f.hub.parentOperation = async (attempt, op, authorize) => {
    if (opts.preserveNonBrowser && !op.action.startsWith("browser-"))
      return parent(attempt, op, authorize);
    await authorize?.(() => {});
    actions.push(op.action);
    const scope = JSON.parse(String(op["data"]));
    if (op.action === "browser-call")
      return {
        data: JSON.stringify({
          content: [{ type: "text", text: "Owned App observation" }],
          structuredContent: {
            sessionId: scope.sessionId,
            turnId: opts.turnID ?? scope.turnId,
            runtimeAttemptId: f.attemptID,
            generation: 1,
            app: "app",
            headCommit: f.commit,
            workingTreeModified: false,
            observedAt: new Date().toISOString(),
          },
        }),
      };
    if (op.action === "browser-recording-start")
      return {
        data: JSON.stringify(
          opts.onStart ? opts.onStart() : { startedAt: new Date().toISOString() },
        ),
      };
    if (op.action === "browser-recording-finish") {
      const count = actions.filter((a) => a === "browser-recording-finish").length;
      return {
        data: JSON.stringify(
          opts.onFinish
            ? opts.onFinish(count)
            : opts.data
              ? { bytes: opts.data.length, durationMs: 1000 }
              : {},
        ),
      };
    }
    if (op.action === "browser-recording-chunk") {
      const offset = (scope.call?.arguments?.offset as number | undefined) ?? 0;
      return {
        data: JSON.stringify(
          opts.onChunk
            ? opts.onChunk(offset)
            : opts.data
              ? { offset: 0, data: opts.data.toString("base64") }
              : {},
        ),
      };
    }
    return {};
  };
  return actions;
}

async function openReviewBrowser(
  browser: BrowserCtl,
  turnID: string,
  ownerToken: string,
  args: Record<string, unknown> = { app: "app" },
) {
  const grant = await browser.prepare(turnID, ownerToken);
  const auth = await browser.authorize(grant.sessionID, `Bearer ${grant.bearer}`);
  if (!auth) throw new Error("Missing owned browser authority");
  return {
    grant,
    result: await browser.call(
      auth.session,
      ownerToken,
      { name: "browser_open", arguments: args },
      1,
    ),
  };
}

const sessionState = async (f: ReviewFixture, id: string) =>
  (
    await f.database.client<
      { state: string }[]
    >`SELECT state FROM kabiro.browser_session WHERE id=${id}`
  )[0]?.state;

const mediaState = async (f: ReviewFixture, col: "id" | "browser_session_id", value: string) =>
  (
    await f.database.client.unsafe<{ state: string }[]>(
      `SELECT state FROM kabiro.review_media WHERE ${col} = $1`,
      [value],
    )
  )[0]?.state;

async function waitBlockedBy(
  f: ReviewFixture,
  holderPID: number,
  label: string,
  currentDbOnly = false,
) {
  const check = async () =>
    (
      await (currentDbOnly
        ? f.database.client<
            { blocked: boolean }[]
          >`SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND ${holderPID}=ANY(pg_blocking_pids(pid))) AS blocked`
        : f.database.client<
            { blocked: boolean }[]
          >`SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE ${holderPID} = ANY(pg_blocking_pids(pid))) AS blocked`)
    )[0]?.blocked;
  return currentDbOnly
    ? observe(check, Boolean, label)
    : eventually(check, (b) => b === true, label);
}

const readMedia = (
  media: ReturnType<typeof createReviewMedia>,
  f: ReviewFixture,
  id: string,
  range: string | null = null,
) => media.read(f.changeID, f.userID, id, range);

const readMediaStatus = async (
  media: ReturnType<typeof createReviewMedia>,
  f: ReviewFixture,
  id: string,
) => (await readMedia(media, f, id)).status;

const makeBrowser = (
  f: ReviewFixture,
  secret: string,
  media?: ReturnType<typeof createReviewMedia>,
) => createBuildBrowserController(f.database, f.hub, secret, media);

const seedIntendedRecording = (f: ReviewFixture, id: string, attemptId?: string) =>
  attemptId
    ? f.database
        .client`INSERT INTO kabiro.review_media(id,change_id,review_id,kind,commit_sha,runtime_attempt_id,state)
        VALUES(${id},${f.changeID},${f.reviewID},'recording',${f.commit},${attemptId},'intended')`
    : f.database
        .client`INSERT INTO kabiro.review_media(id,change_id,review_id,kind,commit_sha,state)
        VALUES(${id},${f.changeID},${f.reviewID},'recording',${f.commit},'intended')`;

const runReview = (name: string, fn: (f: ReviewFixture) => Promise<void>, timeout?: number) =>
  test(name, () => withReview(fn), timeout);

describe("Visual review feedback and media", () => {
  runReview(
    "review feedback enforces access, optimistic versioning and explicit revision dispatch",
    async (f) => {
      const origin = "https://review.test";
      const endpoint = await compiledKabiroEndpoint({
        origin,
        services: {
          review: createReviewService({
            controller: createVisualReviewController(f.database),
            admit: async (changeID, userID, sql, text, commandId) =>
              (
                await createChangeAdmission(f.database, buildModelID).admitIn(
                  sql,
                  changeID,
                  userID,
                  { kind: "change-prompt", commandId, text },
                )
              ).turn.id,
            dispatchPending: async () => {},
          }),
        } as KabiroServices,
        session: async () => ({ user: { id: f.userID } }),
        maintenance: async () => false,
        requireFresh: async () => {},
      });
      const native = async (name: string, args: unknown[]) =>
        serverCall(
          Promise.resolve(
            fixtureValue(
              await decodeResponse<ServerResult<unknown>>(
                await endpoint(await kabiroFunctionRequest(origin, name, args)),
              ),
              "Review command result",
            ),
          ),
        );
      const outcome = z.object({
        feedbackId: z.string().nullish(),
        turnId: z.string().nullish(),
      });
      const created = outcome.parse(
        await native("createReviewFeedback", [
          f.changeID,
          { commandId: uid(), kind: "thread", body: "The empty state loses the form." },
        ]),
      );
      const feedbackId = fixtureValue(created.feedbackId, "created.feedbackId");
      const view = visualReviewSchema.parse(await native("getVisualReview", [f.changeID]));
      expect(view.feedback.length).toBe(1);
      expect(view.feedback[0]?.messages[0]?.body).toBe("The empty state loses the form.");
      expect(
        (
          await f.database.client<
            { count: number }[]
          >`SELECT count(*)::int AS count FROM kabiro.agent_turn WHERE change_id=${f.changeID}`
        )[0]?.count,
      ).toBe(1);

      const correction = outcome.parse(
        await native("sendReviewRevision", [
          f.changeID,
          { commandId: uid(), feedback: [{ id: feedbackId, version: 1 }] },
        ]),
      );
      const [intent] = await f.database.client<{ session: string; text: string }[]>`
          SELECT coding_session_id AS session,meta->>'codingPromptText' AS text FROM kabiro.agent_turn
          WHERE id=${fixtureValue(correction.turnId, "correction.turnId")} AND coding_prompt_id IS NOT NULL`;
      expect(intent?.session).toBe(f.sessionID);
      expect(intent?.text).toContain("Do not resolve Threads");

      await native("updateReviewFeedback", [
        f.changeID,
        {
          commandId: uid(),
          feedbackId,
          expectedVersion: 1,
          action: "reply",
          body: "Also after reload.",
        },
      ]);
      await expect(
        native("updateReviewFeedback", [
          f.changeID,
          { commandId: uid(), feedbackId, expectedVersion: 1, action: "resolve" },
        ]),
      ).rejects.toThrow("changed");
      await f.database
        .client`DELETE FROM kabiro.project_membership WHERE project_id=${f.projectID} AND user_id=${f.userID}`;
      await expect(native("getVisualReview", [f.changeID])).rejects.toThrow("not found");
    },
  );

  runReview(
    "revision batches take all open Threads, exclude notes/implemented items and retry cleanly on failure",
    async (f) => {
      const controller = createVisualReviewController(f.database);
      const admit = admitPrompt(f);
      const create = async (kind: "thread" | "comment", body: string) =>
        fixtureValue(
          (await controller.create(f.changeID, f.userID, { commandId: uid(), kind, body }))
            .feedbackId,
          body,
        );
      const dispatch = (feedback: Array<{ id: string; version: number }>) =>
        controller.dispatch(f.changeID, f.userID, { commandId: uid(), feedback }, admit);
      const pending = async () =>
        pendingReviewThreads((await controller.get(f.changeID, f.userID)).feedback);

      const [firstID, secondID, noteID, implID] = [
        await create("thread", "Keep the draft."),
        await create("thread", "Show the validation error."),
        await create("comment", "Just a note."),
        await create("thread", "Await recheck."),
      ];
      await f.database
        .client`UPDATE kabiro.review_feedback SET state='implemented',version=2 WHERE id=${implID}`;
      for (const badBatch of [
        [{ id: firstID, version: 1 }],
        [
          { id: firstID, version: 1 },
          { id: secondID, version: 1 },
          { id: noteID, version: 1 },
        ],
        [
          { id: firstID, version: 1 },
          { id: secondID, version: 1 },
          { id: implID, version: 2 },
        ],
      ])
        await expect(dispatch(badBatch)).rejects.toThrow("Open Threads changed");

      const batch = [
        { id: firstID, version: 1 },
        { id: secondID, version: 1 },
      ];
      const first = await dispatch(batch);
      expect(await pending()).toHaveLength(0);
      const failedTurn = await startRevisionTurn(f, first.turnId);
      await f.turns.settle(failedTurn.id, failedTurn.ownerToken, "failed", "Revision failure");
      await f.database
        .client`UPDATE kabiro.change SET session_active_turn_id=NULL,session_state='failed' WHERE id=${f.changeID}`;
      const retryable = await pending();
      expect([retryable.length, retryable[0]?.correctionState]).toEqual([2, "retry"]);
      expect((await dispatch(batch)).turnId).not.toBe(first.turnId);
      await controller.update(f.changeID, f.userID, {
        commandId: uid(),
        feedbackId: implID,
        expectedVersion: 2,
        action: "reopen",
      });
      expect((await pending()).map((i) => i.id)).toEqual([implID]);
    },
  );

  runReview(
    "annotations validate media provenance and Runtime Attempts, and media sweeps preserve stills",
    async (f) => {
      const sql = f.database.client;
      const media = createReviewMedia(f.database, memoryPrivateObjects());
      const controller = createVisualReviewController(f.database);
      const create = (
        kind: "thread" | "comment",
        body: string,
        annotation: Record<string, unknown>,
      ) => controller.create(f.changeID, f.userID, { commandId: uid(), kind, body, annotation });

      const anchor = {
        source: "preview" as const,
        attemptId: f.attemptID,
        documentId: uid(),
        selector: "#project-name",
        page: "/projects/new",
      };
      await create("thread", "Make the name limit visible.", anchor);
      expect((await controller.get(f.changeID, f.userID)).feedback[0]).toMatchObject({
        commitSha: "a".repeat(40),
        annotation: { ...anchor, representation: "unavailable" },
      });
      await expect(
        create("thread", "Foreign attempt", { ...anchor, attemptId: uid() }),
      ).rejects.toThrow("does not belong");

      const domImage = await media.still(
        f.changeID,
        f.userID,
        { source: "preview", attemptId: f.attemptID, representation: "dom-reconstruction" },
        sampleJpeg(),
      );
      await create("comment", "DOM context.", {
        source: "preview",
        attemptId: f.attemptID,
        mediaId: domImage.id,
        page: "/form",
        representation: "original",
      });
      expect((await controller.get(f.changeID, f.userID)).feedback[1]?.annotation).toMatchObject({
        representation: "dom-reconstruction",
      });
      await expect(
        create("comment", "Wrong source.", {
          source: "recording",
          mediaId: domImage.id,
          page: "/form",
          timestampMs: 1000,
        }),
      ).rejects.toThrow("source");

      const [oldID, nextID, stillID] = [uid(), uid(), uid()];
      for (const [id, reviewID, kind, sourceContext] of [
        [oldID, f.reviewID, "recording", null],
        [
          stillID,
          null,
          "still",
          JSON.stringify({ source: "recording", recordingId: oldID, timestampMs: 1000 }),
        ],
        [nextID, f.reviewID, "recording", null],
      ] as const)
        await sql`INSERT INTO kabiro.review_media(id,change_id,review_id,created_by,kind,commit_sha,state,source_context)
            VALUES(${id},${f.changeID},${reviewID},${f.userID},${kind},${f.commit},'intended',${sourceContext}::jsonb)`;
      await media.publish(oldID, Buffer.from("old recording"), 2000);
      await media.publish(stillID, Buffer.from("original still"));
      await media.publish(nextID, Buffer.from("new recording"), 2500);
      await media.sweep();
      expect(await readMediaStatus(media, f, oldID)).toBe(404);
      expect(await readMediaStatus(media, f, stillID)).toBe(200);
      const ranged = await media.read(f.changeID, f.userID, nextID, "bytes=0-2");
      expect([ranged.status, await ranged.text()]).toEqual([206, "new"]);
    },
  );

  runReview(
    "revision feedback tools read discussions with missing-image fallback, mark implemented and fence stale replies",
    async (f) => {
      const objects = memoryPrivateObjects();
      const media = createReviewMedia(f.database, objects);
      const controller = createVisualReviewController(f.database, media.bytes);
      const jpeg = sampleJpeg();
      const frame = await media.still(
        f.changeID,
        f.userID,
        { source: "preview", attemptId: f.attemptID, representation: "dom-reconstruction" },
        jpeg,
      );
      const thread = await controller.create(f.changeID, f.userID, {
        commandId: uid(),
        kind: "thread",
        body: "Clear the stale validation error.",
        annotation: {
          source: "preview",
          attemptId: f.attemptID,
          mediaId: frame.id,
          page: "/tasks",
        },
      });
      const feedbackId = fixtureValue(thread.feedbackId, "thread.feedbackId");
      const correction = await controller.dispatch(
        f.changeID,
        f.userID,
        { commandId: uid(), feedback: [{ id: feedbackId, version: 1 }] },
        admitPrompt(f),
      );
      const turn = await startRevisionTurn(f, correction.turnId);
      const callTool = (name: string, args: Record<string, unknown> = {}) =>
        controller.call(turn.id, turn.ownerToken, { name, arguments: args });

      const listPart = fixtureValue((await callTool("feedback_list")).content[0], "listPart");
      expect(JSON.parse(listPart.type === "text" ? listPart.text : "null")).toEqual([
        { id: feedbackId, version: 1 },
      ]);
      const withImage = await callTool("feedback_read", { feedbackId });
      expect(withImage.content[1]).toEqual({
        type: "image",
        mimeType: "image/jpeg",
        data: Buffer.from(jpeg).toString("base64"),
      });
      for (const key of objects.blobs.keys())
        if (key.endsWith(`/${frame.id}`)) await objects.remove(key);
      const withoutImage = await callTool("feedback_read", { feedbackId });
      expect(withoutImage.content[0]).toEqual(withImage.content[0]);
      expect(withoutImage.content).toContainEqual({
        type: "text",
        text: "Saved feedback image is unavailable. The complete discussion and saved source context are included; inspect the current App before claiming a fix.",
      });
      await expect(callTool("feedback_read", { feedbackId: uid() })).rejects.toThrow(
        "not in this revision batch",
      );
      await callTool("feedback_implemented", { feedbackId });
      await callTool("feedback_implemented", { feedbackId });
      expect((await controller.get(f.changeID, f.userID)).feedback[0]).toMatchObject({
        state: "implemented",
        version: 2,
      });
      await expect(callTool("feedback_resolve", { feedbackId })).rejects.toThrow();
      await controller.update(f.changeID, f.userID, {
        commandId: uid(),
        feedbackId,
        expectedVersion: 2,
        action: "reply",
        body: "Also keep the chosen option.",
      });
      await expect(callTool("feedback_implemented", { feedbackId })).rejects.toThrow("changed");
    },
  );
});

describe("Review execution contention and scenario projections", () => {
  runReview(
    "feedback CRUD rejects a stale reply after real row contention",
    async (f) => {
      const sql = f.database.client;
      const review = createVisualReviewController(f.database);
      const [entered, release] = [Promise.withResolvers<number>(), Promise.withResolvers<void>()];
      let [holder, contender]: [Promise<unknown> | undefined, Promise<unknown> | undefined] = [
        undefined,
        undefined,
      ];
      try {
        const input = {
          commandId: uid(),
          kind: "thread" as const,
          body: "Owned exact candidate feedback",
        };
        const feedbackID = fixtureValue(
          (await review.create(f.changeID, f.userID, input)).feedbackId,
          "feedbackID",
        );
        holder = sql.begin(async (tx) => {
          await tx`SELECT id FROM kabiro.review_feedback WHERE id=${feedbackID} FOR UPDATE`;
          const [conn] = await tx<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
          if (!conn) throw new Error("Owned feedback lock connection missing");
          await tx`UPDATE kabiro.review_feedback SET version=version+1 WHERE id=${feedbackID}`;
          entered.resolve(conn.pid);
          await release.promise;
        });
        const holderPID = await entered.promise;
        contender = review.update(f.changeID, f.userID, {
          commandId: uid(),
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
          await waitBlockedBy(
            f,
            holderPID,
            "Feedback update did not contend on its actual row lock",
          );
        } finally {
          release.resolve();
        }
        await holder;
        expect(await rejected).toMatchObject({
          message: expect.stringContaining("Feedback changed"),
        });
        const reply = {
          commandId: uid(),
          feedbackId: feedbackID,
          expectedVersion: 2,
          action: "reply",
          body: "Current reply",
        };
        await review.update(f.changeID, f.userID, reply);
        await expect(review.update(f.changeID, f.userID, reply)).rejects.toThrow(
          "Feedback changed",
        );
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

  runReview(
    "review projections keep native microsecond ordering and recording scenario bounds",
    async (f) => {
      const sql = f.database.client;
      const review = createVisualReviewController(f.database);
      const [sourceID, retryID, laterID, recordingID] = [uid(), uid(), uid(), uid()];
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
      ] as const)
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
      const fallback = await review.get(f.changeID, f.userID);
      expect(fallback.scenarios.map((i) => i.id)).toEqual(["z-first", "source-case", "a-next"]);
      expect(fallback.scenarios.every((i) => i.startedMs === 0 && i.endedMs === null)).toBe(true);
      await sql`INSERT INTO kabiro.review_media(id,change_id,review_id,created_by,kind,commit_sha,state,byte_length,sha256,duration_ms,created_at) VALUES
          (${recordingID},${f.changeID},${sourceID},${f.userID},'recording',${f.commit},'complete',1,${"a".repeat(64)},100,'2050-01-01 00:00:00.000001+00')`;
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
      await sql`INSERT INTO kabiro.candidate_review(id,verification_id,change_id,commit_sha,base_sha,created_by,ordinal,created_at)
          VALUES(${laterID},${f.verificationID},${f.changeID},${f.commit},${"a".repeat(40)},${f.userID},4,'2050-01-01 00:00:00.000003+00')`;
      await sql`INSERT INTO kabiro.review_media(id,change_id,review_id,created_by,kind,commit_sha,state,byte_length,sha256,duration_ms,created_at) VALUES
          (${uid()},${f.changeID},${laterID},${f.userID},'recording',${f.commit},'unavailable',NULL,NULL,NULL,'2050-01-01 00:00:00.000003+00')`;
      expect(await review.get(f.changeID, f.userID)).toMatchObject({
        recording: { id: recordingID, commitSha: f.commit, durationMs: 100 },
        recordingCurrent: false,
        currentCommitSha: f.commit,
      });
      expect(f.requests()).toBe(0);
    },
    30_000,
  );
});

describe("Review recording lifecycle", () => {
  runReview(
    "native review settlement publishes every recording chunk before closing its browser without a global media sweep",
    async (f) => {
      const media = createReviewMedia(f.database, memoryPrivateObjects());
      let sweeps = 0;
      media.sweep = async () => {
        sweeps++;
        throw new Error("Unrelated installation cleanup failed");
      };
      const browser = makeBrowser(f, "owned-finish-secret", media);
      const controller = createAgentController(
        f.database,
        f.hub,
        { startPersisted: async () => null },
        browser,
      );
      const data = Buffer.alloc(100_003, 7);
      data.writeUInt32BE(0x1a45dfa3);
      const offsets: number[] = [];
      const operations = wireRecordingHub(f, {
        preserveNonBrowser: true,
        onStart: () => ({ startedAt: "2020-01-01T00:00:00.000Z" }),
        onFinish: (count) =>
          count < 3
            ? { state: "pending" }
            : { bytes: data.length, durationMs: 1500, note: "Unchanged frames shortened." },
        onChunk: (offset) => {
          offsets.push(offset);
          return { offset, data: data.subarray(offset, offset + 49_152).toString("base64") };
        },
      });
      try {
        await controller.review(f.changeID, f.reviewID, f.userID);
        await f.requested;
        f.acceptResponse();
        f.release();
        await observe(
          () => f.review(),
          (r) => r?.state === "running",
        );
        const [turn] = await f.database.client<
          { id: string; token: string }[]
        >`SELECT id,owner_token AS token FROM kabiro.agent_turn WHERE command_id=${f.reviewID}`;
        if (!turn) throw new Error("Missing owned review turn");
        const { grant } = await openReviewBrowser(browser, turn.id, turn.token);
        f.finish("Independent review finished without a report.");
        await observe(
          () => f.review(),
          (r) => r?.state === "incomplete",
        );
        await observe(
          () => sessionState(f, grant.sessionID),
          (state) => state === "closed",
        );
        const response = await readMedia(media, f, grant.sessionID);
        expect(response.status).toBe(200);
        expect(Buffer.from(await response.arrayBuffer())).toEqual(data);
        expect(offsets).toEqual([0, 49_152, 98_304]);
        expect(operations.filter((a) => a === "browser-recording-finish").length).toBe(3);
        expect(operations.at(-1)).toBe("browser-close");
        expect([f.requests(), f.commitCalls, sweeps]).toEqual([1, [], 0]);
        expect(
          (await createVisualReviewController(f.database).get(f.changeID, f.userID)).recording,
        ).toMatchObject({
          id: grant.sessionID,
          state: "complete",
          durationMs: 1500,
          reason: "Unchanged frames shortened.",
        });
      } finally {
        f.acceptResponse();
        f.release();
        await controller.shutdown();
      }
    },
  );

  runReview(
    "encoder failure is distinct from successful App observations and never replays the browser action",
    async (f) => {
      const turn = await f.activeReview();
      const actions = wireRecordingHub(f, {
        turnID: turn.id,
        onStart: () => {
          throw new Error("Owned encoder fault, not an App failure");
        },
      });
      const browser = makeBrowser(f, "owned-review-recording-secret");
      const { grant, result } = await openReviewBrowser(browser, turn.id, turn.ownerToken, {
        app: "app",
        path: "/",
      });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent?.headCommit).toEqual(f.commit);
      expect(actions).toEqual(["browser-call", "browser-recording-start"]);
      expect(await mediaState(f, "browser_session_id", grant.sessionID)).toBe("unavailable");
      expect(await sessionState(f, grant.sessionID)).toBe("active");
      await browser.finishTurnRecording(turn.id, turn.ownerToken);
      expect(actions).toEqual(["browser-call", "browser-recording-start"]);
      await browser.closeTurn(turn.id);
    },
  );

  runReview(
    "a Project preserves earlier review evidence and automatically records its next QA browser",
    async (f) => {
      const media = createReviewMedia(f.database, memoryPrivateObjects());
      const review = createVisualReviewController(f.database);
      const previousID = uid();
      const previousVideo = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]);
      await seedIntendedRecording(f, previousID, f.attemptID);
      await media.publish(previousID, previousVideo, 1000);
      const comment = await review.create(f.changeID, f.userID, {
        commandId: uid(),
        kind: "comment",
        body: "Keep this review discussion.",
      });
      expect(
        await f.database
          .client`SELECT column_name FROM information_schema.columns WHERE table_schema='kabiro' AND table_name='project' AND column_name='qa_recording_enabled'`,
      ).toHaveLength(0);
      const previous = await readMedia(media, f, previousID);
      expect(previous.status).toBe(200);
      expect(new Uint8Array(await previous.arrayBuffer())).toEqual(previousVideo);
      expect((await review.get(f.changeID, f.userID)).feedback[0]?.id).toBe(
        fixtureValue(comment.feedbackId, "comment.feedbackId"),
      );
      const turn = await f.activeReview();
      const actions = wireRecordingHub(f, { turnID: turn.id });
      const browser = makeBrowser(f, "owned-automatic-recording-secret", media);
      const { grant } = await openReviewBrowser(browser, turn.id, turn.ownerToken);
      expect(actions).toEqual(["browser-call", "browser-recording-start"]);
      expect(
        (
          await f.database.client<
            { state: string; commit: string }[]
          >`SELECT state,commit_sha AS commit FROM kabiro.review_media WHERE id=${grant.sessionID}`
        )[0],
      ).toEqual({
        state: "recording",
        commit: f.commit,
      });
      await browser.renewTurn(turn.id, turn.ownerToken);
      expect(actions).toEqual(["browser-call", "browser-recording-start", "browser-renew"]);
      await browser.closeTurn(turn.id);
    },
  );

  runReview(
    "recording publication is scoped to the current owner, indexed manifest and exact candidate",
    async (f) => {
      const media = createReviewMedia(f.database, memoryPrivateObjects());
      const turn = await f.activeReview();
      wireRecordingHub(f, { turnID: turn.id, data: webmHeader });
      const browser = makeBrowser(f, "owned-publication-secret", media);
      const { grant } = await openReviewBrowser(browser, turn.id, turn.ownerToken);
      await browser.finishTurnRecording(turn.id, "not-the-owner");
      expect(await readMediaStatus(media, f, grant.sessionID)).toBe(404);
      await browser.finishTurnRecording(turn.id, turn.ownerToken);
      const response = await readMedia(media, f, grant.sessionID);
      expect(response.status).toBe(200);
      expect(Buffer.from(await response.arrayBuffer())).toEqual(webmHeader);
      expect(
        (
          await f.database.client<
            { sha: string; state: string }[]
          >`SELECT commit_sha AS sha,state FROM kabiro.review_media WHERE id=${grant.sessionID}`
        )[0],
      ).toEqual({
        sha: f.commit,
        state: "complete",
      });
      expect(
        (await createVisualReviewController(f.database).get(f.changeID, f.userID)).recording,
      ).toMatchObject({ durationMs: 1000, reason: null });
      await browser.closeTurn(turn.id);
      expect(await readMediaStatus(media, f, grant.sessionID)).toBe(200);
    },
  );

  test.each(["abort", "stop"] as const)(
    "%s fences a pending recording without replaying App actions or exporting chunks",
    (ending) =>
      withReview(async (f) => {
        const media = createReviewMedia(f.database, memoryPrivateObjects());
        const browser = makeBrowser(f, "owned-pending-secret", media);
        const pending = Promise.withResolvers<void>();
        const cancellation = new AbortController();
        let finishing: Promise<void> | undefined;
        try {
          const turn = await f.activeReview();
          const actions = wireRecordingHub(f, {
            turnID: turn.id,
            onFinish: () => {
              pending.resolve();
              return { state: "pending" };
            },
          });
          const { grant } = await openReviewBrowser(browser, turn.id, turn.ownerToken);
          finishing = browser.finishTurnRecording(turn.id, turn.ownerToken, cancellation.signal);
          await pending.promise;
          if (ending === "abort") cancellation.abort();
          else await browser.closeTurn(turn.id);
          await finishing;
          expect(await readMediaStatus(media, f, grant.sessionID)).toBe(404);
          expect(actions.filter((a) => a === "browser-call").length).toBe(1);
          expect(actions.filter((a) => a === "browser-recording-finish").length).toBe(1);
          expect(actions.includes("browser-recording-chunk")).toBe(false);
          await browser.closeTurn(turn.id);
        } finally {
          cancellation.abort();
          await finishing?.catch(() => {});
        }
      }),
  );

  test.each(["stop", "abort", "expired-owner"] as const)(
    "object storage I/O does not hold the turn lease lock and %s fences a staged recording",
    (ending) =>
      withReview(async (f) => {
        const objects = memoryPrivateObjects();
        const media = createReviewMedia(f.database, objects);
        const cancellation = new AbortController();
        const [staged, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
        const originalStage = media.stage;
        media.stage = async (...args) => {
          const proof = await originalStage(...args);
          staged.resolve();
          await release.promise;
          return proof;
        };
        let finishing: Promise<void> | undefined;
        try {
          const turn = await f.activeReview();
          wireRecordingHub(f, { turnID: turn.id, data: webmHeader });
          const browser = makeBrowser(f, "owned-stage-secret", media);
          const { grant } = await openReviewBrowser(browser, turn.id, turn.ownerToken);
          finishing = browser.finishTurnRecording(turn.id, turn.ownerToken, cancellation.signal);
          await Promise.race([
            staged.promise,
            finishing.then(() => {
              throw new Error("Recording did not reach staged publication");
            }),
          ]);
          expect(await f.turns.renew(turn.id, turn.ownerToken)).toBe(true);
          await media.sweep();
          expect(await mediaState(f, "id", grant.sessionID)).toBe("recording");
          if (ending === "stop") await browser.closeTurn(turn.id);
          else if (ending === "abort") cancellation.abort();
          else
            await f.database
              .client`UPDATE kabiro.agent_turn SET owner_expires_at=now()-interval '1 second' WHERE id=${turn.id}`;
          release.resolve();
          await finishing;
          expect(await readMediaStatus(media, f, grant.sessionID)).toBe(404);
          const interruptionReason =
            ending === "stop"
              ? "Recording interrupted. No App actions were repeated."
              : "QA recording unavailable. App observations and review results are separate.";
          const readRec = () =>
            f.database.client<
              { state: string; reason: string | null }[]
            >`SELECT state,reason FROM kabiro.review_media WHERE id=${grant.sessionID}`;
          const hasBlob = () =>
            [...objects.blobs.keys()].some((k) => k.endsWith(`/${grant.sessionID}`));
          expect((await readRec())[0]).toEqual({
            state: ending === "expired-owner" ? "recording" : "unavailable",
            reason: ending === "expired-owner" ? null : interruptionReason,
          });
          expect(hasBlob()).toBe(true);
          await media.sweep();
          await media.sweep();
          expect((await readRec())[0]).toEqual({
            state: "unavailable",
            reason:
              ending === "expired-owner"
                ? "Recording interrupted. Review results are separate."
                : interruptionReason,
          });
          expect(hasBlob()).toBe(false);
        } finally {
          cancellation.abort();
          release.resolve();
          await finishing?.catch(() => {});
        }
      }),
  );
});

describe("Review media storage and retention", () => {
  const withMedia = <T>(run: (ctx: MediaCtx) => Promise<T>) =>
    withReview((f) => {
      const objects = memoryPrivateObjects();
      return run({ f, objects, media: createReviewMedia(f.database, objects) });
    });

  const runMedia = (name: string, fn: (ctx: MediaCtx) => Promise<void>) =>
    test(name, () => withMedia(fn));
  runMedia(
    "media completion uses the caller's savepoint and keeps completed content and duration immutable",
    async ({ f, objects, media }) => {
      const id = uid();
      const data = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]);
      await seedIntendedRecording(f, id);
      const proof = await media.stage(id, data);
      await f.database.client.begin(async (sql) => {
        await expect(
          sql.savepoint(async (nested) => {
            await media.complete(proof, 1000, nested, "Unchanged frames shortened.");
            expect(
              (
                await nested<
                  { state: string }[]
                >`SELECT state FROM kabiro.review_media WHERE id=${id}`
              )[0]?.state,
            ).toBe("complete");
            throw new Error("Owned completion rollback");
          }),
        ).rejects.toThrow("Owned completion rollback");
        expect(
          (await sql<{ state: string }[]>`SELECT state FROM kabiro.review_media WHERE id=${id}`)[0]
            ?.state,
        ).toBe("intended");
        await media.complete(proof, 1500, sql, "Unchanged frames shortened.");
      });
      await media.publish(id, data, 9000);
      await expect(media.publish(id, new Uint8Array([4, 3, 2, 1]))).rejects.toThrow(
        "original content",
      );
      expect(
        (
          await f.database.client<
            { commit: string; duration: number; reason: string }[]
          >`SELECT commit_sha AS commit,duration_ms AS duration,reason FROM kabiro.review_media WHERE id=${id}`
        )[0],
      ).toEqual({
        commit: f.commit,
        duration: 1500,
        reason: "Unchanged frames shortened.",
      });
      expect([await media.bytes(id), objects.blobs.size]).toEqual([data, 1]);
      const [storage] = await f.database.client<
        { id: string }[]
      >`SELECT COALESCE(payload->>'id', key) AS id FROM kabiro.installation_setting WHERE key='attachment_storage'`;
      expect([...objects.blobs.keys()]).toEqual([`kabiro-review/${storage?.id}/${id}`]);
    },
  );

  runMedia(
    "interrupted publication cleanup retries failed deletion of a late object without touching another installation",
    async ({ f, objects, media }) => {
      const [writing, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      const original = objects.put;
      objects.put = async (...args) => {
        writing.resolve();
        await release.promise;
        await original(...args);
      };
      let staged: ReturnType<typeof media.stage> | undefined;
      try {
        const id = uid();
        const unownedKey = `kabiro-review/${uid()}/${id}`;
        const unownedData = new Uint8Array([4, 5, 6]);
        objects.blobs.set(unownedKey, unownedData);
        await f.database
          .client`INSERT INTO kabiro.review_media(id,change_id,review_id,kind,commit_sha,state)
            VALUES(${id},${f.changeID},${f.reviewID},'recording',${f.commit},'intended')`;
        staged = media.stage(id, new Uint8Array([1, 2, 3]));
        await writing.promise;
        await media.sweep();
        expect(
          (
            await f.database.client<
              { state: string; reason: string }[]
            >`SELECT state,reason FROM kabiro.review_media WHERE id=${id}`
          )[0],
        ).toEqual({
          state: "unavailable",
          reason: "Recording interrupted. Review results are separate.",
        });
        release.resolve();
        const proof = await staged;
        expect(objects.blobs.size).toBe(2);
        await expect(
          f.database.client.begin((sql) => media.complete(proof, 1000, sql)),
        ).rejects.toThrow("no longer current");
        expect(await readMediaStatus(media, f, id)).toBe(404);
        const remove = objects.remove;
        let failDeletion = true;
        objects.remove = async (key) => {
          expect(key).not.toBe(unownedKey);
          if (failDeletion) {
            failDeletion = false;
            throw new Error("Owned cleanup deletion failed");
          }
          await remove(key);
        };
        await expect(media.sweep()).rejects.toThrow("Owned cleanup deletion failed");
        expect(objects.blobs.size).toBe(2);
        await media.sweep();
        await media.sweep();
        expect([objects.blobs.size, objects.blobs.get(unownedKey)]).toEqual([1, unownedData]);
        expect(
          await f.database
            .client`SELECT id FROM kabiro.review_media WHERE id=${id} AND state='unavailable' AND sha256=${proof.sha}`,
        ).toHaveLength(1);
      } finally {
        release.resolve();
        await staged?.catch(() => {});
      }
    },
  );

  runMedia(
    "concurrent still retries retain the original author, Runtime Attempt basis and source context",
    async ({ f, media }) => {
      const [jpeg, id] = [sampleJpeg(), uid()];
      const context = {
        source: "preview",
        attemptId: f.attemptID,
        representation: "dom-reconstruction",
      };
      const [first, retry] = await Promise.all([
        media.still(f.changeID, f.userID, context, jpeg, id),
        media.still(f.changeID, f.userID, context, jpeg, id),
      ]);
      expect(retry).toEqual(first);
      expect(
        (
          await f.database.client<
            { author: string; commit: string; attempt: string; context: unknown }[]
          >`
              SELECT created_by AS author,commit_sha AS commit,runtime_attempt_id AS attempt,source_context AS context FROM kabiro.review_media WHERE id=${id}`
        )[0],
      ).toEqual({
        author: f.userID,
        commit: "a".repeat(40),
        attempt: f.attemptID,
        context: {
          ...context,
          checkoutState: "unverified",
          commitMeaning: "runtime-attempt-basis-not-a-clean-checkout-proof",
        },
      });
      await expect(
        media.still(f.changeID, f.userID, { ...context, representation: undefined }, jpeg, id),
      ).rejects.toThrow("identity changed input");
      await expect(
        media.still(f.changeID, f.userID, { ...context, attemptId: uid() }, jpeg, id),
      ).rejects.toThrow("identity changed input");
      expect(await media.bytes(id)).toEqual(jpeg);
    },
  );

  runMedia(
    "still retention rechecks feedback after a contended Change lock and preserves attached objects",
    async ({ f, objects, media }) => {
      const [id, unused] = [uid(), uid()];
      const [entered, release] = [Promise.withResolvers<number>(), Promise.withResolvers<void>()];
      let [attaching, sweeping]: [Promise<unknown> | undefined, Promise<boolean> | undefined] = [
        undefined,
        undefined,
      ];
      try {
        for (const item of [id, unused]) {
          await f.database
            .client`INSERT INTO kabiro.review_media(id,change_id,created_by,kind,commit_sha,state,created_at)
              VALUES(${item},${f.changeID},${f.userID},'still',${f.commit},'intended',now()-interval '2 days')`;
          await media.publish(item, new Uint8Array([1, 2, 3]));
        }
        attaching = f.database.client.begin(async (sql) => {
          await sql`SELECT id FROM kabiro.change WHERE id=${f.changeID} FOR UPDATE`;
          const [session] = await sql<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
          if (!session) throw new Error("Missing owned attachment transaction");
          entered.resolve(session.pid);
          await release.promise;
          await sql`INSERT INTO kabiro.review_feedback(id,change_id,author_id,kind,commit_sha,annotation,media_id)
              VALUES(${uid()},${f.changeID},${f.userID},'comment',${f.commit},'{}',${id})`;
        });
        const owner = await entered.promise;
        sweeping = media.sweep();
        await waitBlockedBy(f, owner, "Media retention did not contend on the Change lock", true);
        release.resolve();
        await Promise.all([attaching, sweeping]);
        expect(await media.bytes(id)).toEqual(new Uint8Array([1, 2, 3]));
        expect(await readMediaStatus(media, f, unused)).toBe(404);
        await media.sweep();
        expect(objects.blobs.size).toBe(1);
        expect([...objects.blobs.keys()][0]?.endsWith(`/${id}`)).toBe(true);
        expect(
          (
            await f.database.client<
              { state: string }[]
            >`SELECT state FROM kabiro.review_media WHERE id=${unused}`
          )[0]?.state,
        ).toBe("deleted");
        await expect(media.publish(unused, new Uint8Array([1, 2, 3]))).rejects.toThrow(
          "no longer current",
        );
      } finally {
        release.resolve();
        await Promise.allSettled([attaching, sweeping]);
      }
    },
  );
});
