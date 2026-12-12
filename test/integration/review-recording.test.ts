import { expect, test } from "bun:test";
import { createAgentController } from "../../apps/kabiro/src/agents/agent/controller";
import { createVisualReviewController } from "../../apps/kabiro/src/coding/review/controller";
import { createReviewMedia } from "../../apps/kabiro/src/coding/review/media";
import {
  candidateReviewFixture,
  createBuildBrowserFixture as createBuildBrowserController,
} from "../fixtures/candidate-review";
import { observe } from "../fixtures/pinned-opencode";
import { memoryPrivateObjects } from "../fixtures/private-objects";
import { fixtureValue } from "../fixtures/value";

type ReviewFixture = Awaited<ReturnType<typeof candidateReviewFixture>>;
type BrowserCtl = ReturnType<typeof createBuildBrowserController>;

async function withRecording<T>(fn: (f: ReviewFixture) => Promise<T>) {
  const f = await candidateReviewFixture();
  try {
    return await fn(f);
  } finally {
    await f.dispose();
  }
}

const run = (name: string, fn: (f: ReviewFixture) => Promise<void>) =>
  test(name, () => withRecording(fn));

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
    if (op.action === "browser-call") {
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
    }
    if (op.action === "browser-recording-start") {
      return {
        data: JSON.stringify(
          opts.onStart ? opts.onStart() : { startedAt: new Date().toISOString() },
        ),
      };
    }
    if (op.action === "browser-recording-finish") {
      const count = actions.filter((a) => a === "browser-recording-finish").length;
      const fallback = opts.data ? { bytes: opts.data.length, durationMs: 1000 } : {};
      return { data: JSON.stringify(opts.onFinish ? opts.onFinish(count) : fallback) };
    }
    if (op.action === "browser-recording-chunk") {
      const offset = (scope.call?.arguments?.offset as number | undefined) ?? 0;
      const fallback = opts.data ? { offset: 0, data: opts.data.toString("base64") } : {};
      return { data: JSON.stringify(opts.onChunk ? opts.onChunk(offset) : fallback) };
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
  const result = await browser.call(
    auth.session,
    ownerToken,
    { name: "browser_open", arguments: args },
    1,
  );
  return { grant, result };
}

run(
  "native review settlement publishes every recording chunk before closing its browser without a global media sweep",
  async (f) => {
    const media = createReviewMedia(f.database, memoryPrivateObjects());
    let sweeps = 0;
    media.sweep = async () => {
      sweeps++;
      throw new Error("Unrelated installation cleanup failed");
    };
    const browser = createBuildBrowserController(f.database, f.hub, "owned-finish-secret", media);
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
      const [turn] = await f.database.client<{ id: string; token: string }[]>`
      SELECT id,owner_token AS token FROM kabiro.agent_turn WHERE command_id=${f.reviewID}`;
      if (!turn) throw new Error("Missing owned review turn");
      const { grant } = await openReviewBrowser(browser, turn.id, turn.token);
      f.finish("Independent review finished without a report.");
      await observe(
        () => f.review(),
        (r) => r?.state === "incomplete",
      );
      await observe(
        async () =>
          (
            await f.database.client<{ state: string }[]>`
            SELECT session->>'state' AS state
            FROM kabiro.runtime_attempt attempt
            CROSS JOIN LATERAL jsonb_array_elements(attempt.browser_sessions) AS session
            WHERE session->>'id'=${grant.sessionID}`
          )[0]?.state,
        (state) => state === "closed",
      );
      const response = await media.read(f.changeID, f.userID, grant.sessionID, null);
      expect(response.status).toBe(200);
      expect(Buffer.from(await response.arrayBuffer())).toEqual(data);
      expect(offsets).toEqual([0, 49_152, 98_304]);
      expect(operations.filter((a) => a === "browser-recording-finish")).toHaveLength(3);
      expect(operations.at(-1)).toBe("browser-close");
      expect(f.requests()).toBe(1);
      expect(f.commitCalls).toEqual([]);
      expect(sweeps).toBe(0);
      const view = await createVisualReviewController(f.database).get(f.changeID, f.userID);
      expect(view.recording).toMatchObject({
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

test.each(["abort", "stop"] as const)(
  "%s fences a pending recording without replaying App actions or exporting chunks",
  (ending) =>
    withRecording(async (f) => {
      const media = createReviewMedia(f.database, memoryPrivateObjects());
      const browser = createBuildBrowserController(
        f.database,
        f.hub,
        "owned-pending-secret",
        media,
      );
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
        expect((await media.read(f.changeID, f.userID, grant.sessionID, null)).status).toBe(404);
        expect(actions.filter((a) => a === "browser-call")).toHaveLength(1);
        expect(actions.filter((a) => a === "browser-recording-finish")).toHaveLength(1);
        expect(actions).not.toContain("browser-recording-chunk");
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
    withRecording(async (f) => {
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
        const data = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4]);
        wireRecordingHub(f, { turnID: turn.id, data });
        const browser = createBuildBrowserController(
          f.database,
          f.hub,
          "owned-stage-secret",
          media,
        );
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
        expect(
          (
            await f.database.client<
              { state: string }[]
            >`SELECT state FROM kabiro.review_media WHERE id=${grant.sessionID}`
          )[0]?.state,
        ).toBe("recording");
        if (ending === "stop") await browser.closeTurn(turn.id);
        else if (ending === "abort") cancellation.abort();
        else
          await f.database
            .client`UPDATE kabiro.agent_turn SET owner_expires_at=now()-interval '1 second' WHERE id=${turn.id}`;
        release.resolve();
        await finishing;
        expect((await media.read(f.changeID, f.userID, grant.sessionID, null)).status).toBe(404);
        const interruptionReason =
          ending === "stop"
            ? "Recording interrupted. No App actions were repeated."
            : "QA recording unavailable. App observations and review results are separate.";
        const readRec = () =>
          f.database.client<{ state: string; reason: string | null }[]>`
            SELECT state,reason FROM kabiro.review_media WHERE id=${grant.sessionID}`;
        expect((await readRec())[0]).toEqual({
          state: ending === "expired-owner" ? "recording" : "unavailable",
          reason: ending === "expired-owner" ? null : interruptionReason,
        });
        expect([...objects.blobs.keys()].some((k) => k.endsWith(`/${grant.sessionID}`))).toBe(true);
        await media.sweep();
        await media.sweep();
        expect((await readRec())[0]).toEqual({
          state: "unavailable",
          reason:
            ending === "expired-owner"
              ? "Recording interrupted. Review results are separate."
              : interruptionReason,
        });
        expect([...objects.blobs.keys()].some((k) => k.endsWith(`/${grant.sessionID}`))).toBe(
          false,
        );
      } finally {
        cancellation.abort();
        release.resolve();
        await finishing?.catch(() => {});
      }
    }),
);

run(
  "encoder failure is distinct from successful App observations and never replays the browser action",
  async (f) => {
    const turn = await f.activeReview();
    const actions = wireRecordingHub(f, {
      turnID: turn.id,
      onStart: () => {
        throw new Error("Owned encoder fault, not an App failure");
      },
    });
    const browser = createBuildBrowserController(
      f.database,
      f.hub,
      "owned-review-recording-secret",
    );
    const { grant, result } = await openReviewBrowser(browser, turn.id, turn.ownerToken, {
      app: "app",
      path: "/",
    });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent?.headCommit).toBe(f.commit);
    expect(actions).toEqual(["browser-call", "browser-recording-start"]);
    expect(
      (
        await f.database.client<
          { state: string }[]
        >`SELECT state FROM kabiro.review_media WHERE browser_session_id=${grant.sessionID}`
      )[0]?.state,
    ).toBe("unavailable");
    expect(
      (
        await f.database.client<{ state: string }[]>`
          SELECT session->>'state' AS state
          FROM kabiro.runtime_attempt attempt
          CROSS JOIN LATERAL jsonb_array_elements(attempt.browser_sessions) AS session
          WHERE session->>'id'=${grant.sessionID}`
      )[0]?.state,
    ).toBe("active");
    await browser.finishTurnRecording(turn.id, turn.ownerToken);
    expect(actions).toEqual(["browser-call", "browser-recording-start"]);
    await browser.closeTurn(turn.id);
  },
);

run(
  "a Project preserves earlier review evidence and automatically records its next QA browser",
  async (f) => {
    const media = createReviewMedia(f.database, memoryPrivateObjects());
    const review = createVisualReviewController(f.database);
    const previousID = crypto.randomUUID();
    const previousVideo = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]);
    await f.database.client`INSERT INTO kabiro.review_media(
    id,change_id,review_id,kind,commit_sha,runtime_attempt_id,state)
    VALUES(${previousID},${f.changeID},${f.reviewID},'recording',${f.commit},${f.attemptID},'intended')`;
    await media.publish(previousID, previousVideo, 1000);
    const comment = await review.create(f.changeID, f.userID, {
      commandId: crypto.randomUUID(),
      kind: "comment",
      body: "Keep this review discussion.",
    });
    expect(
      await f.database.client`SELECT column_name FROM information_schema.columns
      WHERE table_schema='kabiro' AND table_name='project' AND column_name='qa_recording_enabled'`,
    ).toHaveLength(0);
    const previous = await media.read(f.changeID, f.userID, previousID, null);
    expect(previous.status).toBe(200);
    expect(new Uint8Array(await previous.arrayBuffer())).toEqual(previousVideo);
    expect((await review.get(f.changeID, f.userID)).feedback[0]?.id).toBe(
      fixtureValue(comment.feedbackId, "comment.feedbackId"),
    );
    const turn = await f.activeReview();
    const actions = wireRecordingHub(f, { turnID: turn.id });
    const browser = createBuildBrowserController(
      f.database,
      f.hub,
      "owned-automatic-recording-secret",
      media,
    );
    const { grant } = await openReviewBrowser(browser, turn.id, turn.ownerToken);
    expect(actions).toEqual(["browser-call", "browser-recording-start"]);
    expect(
      (
        await f.database.client<
          { state: string; commit: string }[]
        >`SELECT state,commit_sha AS commit FROM kabiro.review_media WHERE id=${grant.sessionID}`
      )[0],
    ).toEqual({ state: "recording", commit: f.commit });
    await browser.renewTurn(turn.id, turn.ownerToken);
    expect(actions).toEqual(["browser-call", "browser-recording-start", "browser-renew"]);
    await browser.closeTurn(turn.id);
  },
);

run(
  "recording publication is scoped to the current owner, indexed manifest and exact candidate",
  async (f) => {
    const media = createReviewMedia(f.database, memoryPrivateObjects());
    const data = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4]);
    const turn = await f.activeReview();
    wireRecordingHub(f, { turnID: turn.id, data });
    const browser = createBuildBrowserController(
      f.database,
      f.hub,
      "owned-publication-secret",
      media,
    );
    const { grant } = await openReviewBrowser(browser, turn.id, turn.ownerToken);
    await browser.finishTurnRecording(turn.id, "not-the-owner");
    expect((await media.read(f.changeID, f.userID, grant.sessionID, null)).status).toBe(404);
    await browser.finishTurnRecording(turn.id, turn.ownerToken);
    const response = await media.read(f.changeID, f.userID, grant.sessionID, null);
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(data);
    expect(
      (
        await f.database.client<
          { sha: string; state: string }[]
        >`SELECT commit_sha AS sha,state FROM kabiro.review_media WHERE id=${grant.sessionID}`
      )[0],
    ).toEqual({ sha: f.commit, state: "complete" });
    expect(
      (await createVisualReviewController(f.database).get(f.changeID, f.userID)).recording,
    ).toMatchObject({
      durationMs: 1000,
      reason: null,
    });
    await browser.closeTurn(turn.id);
    expect((await media.read(f.changeID, f.userID, grant.sessionID, null)).status).toBe(200);
  },
);
