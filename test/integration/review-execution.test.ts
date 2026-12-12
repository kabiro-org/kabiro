import { expect, test } from "bun:test";
import { createVisualReviewController } from "../../apps/kabiro/src/coding/review/controller";
import { candidateReviewFixture } from "../fixtures/candidate-review";
import { eventually } from "../fixtures/kabiro-process";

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
