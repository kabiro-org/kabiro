import { expect, test } from "bun:test";
import { z } from "zod";
import { pendingReviewThreads, visualReviewSchema } from "#domain/conversation/visual-review";
import { createAccessController } from "../../apps/kabiro/src/platform/access/controller";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { createVisualReviewController } from "../../apps/kabiro/src/coding/review/controller";
import { createReviewMedia } from "../../apps/kabiro/src/coding/review/media";
import { createReviewService } from "../../apps/kabiro/src/coding/review/service";
import type { KabiroServices } from "../../apps/kabiro/src/platform/server-functions/context";
import {
  type ServerResult,
  serverCall,
} from "../../apps/kabiro/src/platform/server-functions/result";
import { createBuildBrowserFixture as createBuildBrowserController } from "../fixtures/build-browser";
import { candidateReviewFixture } from "../fixtures/candidate-review";
import { buildModelID } from "../fixtures/change-agent-turns";
import { memoryPrivateObjects } from "../fixtures/private-objects";
import {
  compiledKabiroEndpoint,
  decodeKabiroResponse as decodeResponse,
  kabiroFunctionRequest,
} from "../fixtures/server-functions";
import { fixtureValue } from "../fixtures/value";

type ReviewFixture = Awaited<ReturnType<typeof candidateReviewFixture>>;
type AdmitSql = Parameters<ReturnType<typeof createChangeAdmission>["admitIn"]>[0];

const uid = () => crypto.randomUUID();

function sampleJpeg() {
  const jpeg = new Uint8Array(32);
  jpeg.set([0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, 0, 1, 0, 1]);
  return jpeg;
}

async function withVisual<T>(fn: (f: ReviewFixture) => Promise<T>) {
  const f = await candidateReviewFixture();
  try {
    return await fn(f);
  } finally {
    await f.dispose();
  }
}

const admitPrompt = (f: ReviewFixture) => async (sql: AdmitSql, text: string, commandId: string) =>
  (
    await createChangeAdmission(f.database, buildModelID).admitIn(sql, f.changeID, f.userID, {
      kind: "change-prompt",
      commandId,
      text,
    })
  ).turn.id;

async function startRevisionTurn(f: ReviewFixture, turnId: string | null | undefined) {
  const id = fixtureValue(turnId, "turnId");
  const owner = await f.turns.claimPending(id);
  if (!owner?.ownerToken) throw new Error("Missing revision owner");
  await f.writers.prepareAgent(f.changeID, owner.id);
  await f.database
    .client`UPDATE kabiro.agent_turn SET coding_runtime_attempt_id=${f.attemptID} WHERE id=${owner.id}`;
  await f.database
    .client`UPDATE kabiro.change SET session_active_turn_id=${owner.id},session_state='starting' WHERE id=${f.changeID}`;
  await f.turns.beginDispatch(owner.id, owner.ownerToken);
  return { id: owner.id, ownerToken: owner.ownerToken };
}

test("human feedback is idempotent, scoped, versioned and admits corrections only explicitly", () =>
  withVisual(async (f) => {
    const controller = createVisualReviewController(f.database);
    const origin = "https://owned-review.test";
    const endpoint = await compiledKabiroEndpoint({
      origin,
      services: {
        review: createReviewService({
          controller,
          access: createAccessController(f.database),
          admit: async (changeID, userID, sql, text, commandId) =>
            (
              await createChangeAdmission(f.database, buildModelID).admitIn(sql, changeID, userID, {
                kind: "change-prompt",
                commandId,
                text,
              })
            ).turn.id,
          dispatchPending: async () => {},
        }),
      } as KabiroServices,
      session: async () => ({ user: { id: f.userID } }),
      maintenance: async () => false,
      requireFresh: async () => {},
    });
    const native = async (name: string, args: unknown[]) => {
      const result = await decodeResponse<ServerResult<unknown>>(
        await endpoint(await kabiroFunctionRequest(origin, name, args)),
      );
      if (!result) throw new Error("Owned native Review command returned no result");
      return serverCall(Promise.resolve(result));
    };
    const outcome = z.object({ feedbackId: z.string().nullish(), turnId: z.string().nullish() });
    const input = { commandId: uid(), kind: "thread", body: "The empty state loses the form." };
    const first = outcome.parse(await native("createReviewFeedback", [f.changeID, input]));
    expect(await native("createReviewFeedback", [f.changeID, input])).toMatchObject(first);
    await expect(
      native("createReviewFeedback", [f.changeID, { ...input, body: "Changed" }]),
    ).rejects.toThrow("no longer matches what was saved");
    const view = visualReviewSchema.parse(await native("getVisualReview", [f.changeID]));
    expect(view.feedback).toHaveLength(1);
    expect(view.feedback[0]?.messages[0]?.body).toBe(input.body);
    expect(
      (
        await f.database.client<
          { count: number }[]
        >`SELECT count(*)::int AS count FROM kabiro.agent_turn WHERE change_id=${f.changeID}`
      )[0]?.count,
    ).toBe(1);
    const selected = {
      commandId: uid(),
      feedback: [{ id: fixtureValue(first.feedbackId, "first.feedbackId"), version: 1 }],
    };
    const correction = outcome.parse(await native("sendReviewRevision", [f.changeID, selected]));
    expect(await native("sendReviewRevision", [f.changeID, selected])).toMatchObject(correction);
    const [intent] = await f.database.client<{ session: string; text: string }[]>`
      SELECT coding_session_id AS session,meta->>'codingPromptText' AS text FROM kabiro.agent_turn
      WHERE id=${fixtureValue(correction.turnId, "correction.turnId")} AND coding_prompt_id IS NOT NULL`;
    expect(intent?.session).toBe(f.sessionID);
    expect(intent?.text).toContain(input.body);
    expect(intent?.text).toContain("Do not resolve Threads");
    await native("updateReviewFeedback", [
      f.changeID,
      {
        commandId: uid(),
        feedbackId: first.feedbackId,
        expectedVersion: 1,
        action: "reply",
        body: "Also after reload.",
      },
    ]);
    await expect(
      native("updateReviewFeedback", [
        f.changeID,
        { commandId: uid(), feedbackId: first.feedbackId, expectedVersion: 1, action: "resolve" },
      ]),
    ).rejects.toThrow("changed");
    expect(
      visualReviewSchema.parse(await native("getVisualReview", [f.changeID])).feedback[0]?.state,
    ).toBe("open");
    await f.database
      .client`DELETE FROM kabiro.project_membership WHERE project_id=${f.projectID} AND user_id=${f.userID}`;
    await expect(native("getVisualReview", [f.changeID])).rejects.toThrow("not found");
    await expect(native("sendReviewRevision", [f.changeID, selected])).rejects.toThrow("not found");
  }));

test("one revision atomically takes all pending Threads and excludes notes, sent work and human rechecks", () =>
  withVisual(async (f) => {
    const controller = createVisualReviewController(f.database);
    const admit = admitPrompt(f);
    const create = (kind: "thread" | "comment", body: string) =>
      controller.create(f.changeID, f.userID, { commandId: uid(), kind, body });
    const first = await create("thread", "Keep the draft.");
    const second = await create("thread", "Show the validation error.");
    const note = await create("comment", "This is conversation, not another task.");
    const implemented = await create("thread", "Await my recheck.");
    const implID = fixtureValue(implemented.feedbackId, "implemented.feedbackId");
    const firstID = fixtureValue(first.feedbackId, "first.feedbackId");
    const secondID = fixtureValue(second.feedbackId, "second.feedbackId");
    await f.database
      .client`UPDATE kabiro.review_feedback SET state='implemented',version=2 WHERE id=${implID}`;
    const snapshot = {
      commandId: uid(),
      feedback: [
        { id: firstID, version: 1 },
        { id: secondID, version: 1 },
      ],
    };
    for (const feedback of [
      [snapshot.feedback[0]],
      [...snapshot.feedback, { id: fixtureValue(note.feedbackId, "note.feedbackId"), version: 1 }],
      [...snapshot.feedback, { id: implID, version: 2 }],
    ]) {
      await expect(
        controller.dispatch(f.changeID, f.userID, { commandId: uid(), feedback }, admit),
      ).rejects.toThrow("Open Threads changed");
    }
    await controller.update(f.changeID, f.userID, {
      commandId: uid(),
      feedbackId: secondID,
      expectedVersion: 1,
      action: "reply",
      body: "Beside the input.",
    });
    await expect(controller.dispatch(f.changeID, f.userID, snapshot, admit)).rejects.toThrow(
      "changed",
    );
    fixtureValue(snapshot.feedback[1], "snapshot.feedback[1]").version = 2;
    const revision = await controller.dispatch(f.changeID, f.userID, snapshot, admit);
    expect(await controller.dispatch(f.changeID, f.userID, snapshot, admit)).toMatchObject(
      revision,
    );
    expect(
      pendingReviewThreads((await controller.get(f.changeID, f.userID)).feedback),
    ).toHaveLength(0);
    await expect(
      controller.dispatch(f.changeID, f.userID, { ...snapshot, commandId: uid() }, admit),
    ).rejects.toThrow("changed");
    const [intent] = await f.database.client<{ text: string }[]>`
      SELECT meta->>'codingPromptText' AS text FROM kabiro.agent_turn WHERE id=${fixtureValue(revision.turnId, "revision.turnId")} AND coding_prompt_id IS NOT NULL`;
    expect(intent?.text).not.toContain("This is conversation");
    expect(intent?.text).not.toContain("Await my recheck");
    expect(intent?.text).toContain(firstID);
    expect(intent?.text).toContain(secondID);
    const owner = await startRevisionTurn(f, revision.turnId);
    const listed = await controller.call(owner.id, owner.ownerToken, {
      name: "feedback_list",
      arguments: {},
    });
    const listedContent = fixtureValue(listed.content[0], "listed.content[0]");
    expect(JSON.parse(listedContent.type === "text" ? listedContent.text : "null")).toEqual(
      snapshot.feedback,
    );
    await f.turns.settle(owner.id, owner.ownerToken, "completed", "Owned revision finished");
    const sent = await controller.get(f.changeID, f.userID);
    expect(sent.feedback.find((i) => i.id === firstID)?.correctionState).toBe("sent");
    expect(pendingReviewThreads(sent.feedback)).toHaveLength(0);
    await controller.update(f.changeID, f.userID, {
      commandId: uid(),
      feedbackId: implID,
      expectedVersion: 2,
      action: "reply",
      body: "I am checking this.",
    });
    expect(
      pendingReviewThreads((await controller.get(f.changeID, f.userID)).feedback),
    ).toHaveLength(0);
    await controller.update(f.changeID, f.userID, {
      commandId: uid(),
      feedbackId: implID,
      expectedVersion: 3,
      action: "reopen",
    });
    expect(
      pendingReviewThreads((await controller.get(f.changeID, f.userID)).feedback).map((i) => i.id),
    ).toEqual([implID]);
  }));

test("large discussions are read through bounded tools instead of requiring checkbox-sized batches", () =>
  withVisual(async (f) => {
    const controller = createVisualReviewController(f.database);
    for (let i = 0; i < 60; i++) {
      await controller.create(f.changeID, f.userID, {
        commandId: uid(),
        kind: "thread",
        body: `${i}: ${"Long feedback. ".repeat(130)}`,
      });
    }
    const view = await controller.get(f.changeID, f.userID);
    const result = await controller.dispatch(
      f.changeID,
      f.userID,
      {
        commandId: uid(),
        feedback: pendingReviewThreads(view.feedback).map(({ id, version }) => ({ id, version })),
      },
      async (sql, text, commandId) => {
        expect(text.length).toBeLessThan(10_000);
        expect(text).toContain("Read each complete discussion");
        return admitPrompt(f)(sql, text, commandId);
      },
    );
    expect(result.turnId).toBeTruthy();
  }));

test("a failed revision becomes actionable only for another explicit request", () =>
  withVisual(async (f) => {
    const controller = createVisualReviewController(f.database);
    const admit = admitPrompt(f);
    const thread = await controller.create(f.changeID, f.userID, {
      commandId: uid(),
      kind: "thread",
      body: "Keep the error visible.",
    });
    const input = {
      commandId: uid(),
      feedback: [{ id: fixtureValue(thread.feedbackId, "thread.feedbackId"), version: 1 }],
    };
    const first = await controller.dispatch(f.changeID, f.userID, input, admit);
    const owner = await f.turns.claimPending(fixtureValue(first.turnId, "first.turnId"));
    if (!owner?.ownerToken) throw new Error("Missing owned revision");
    await f.writers.prepareAgent(f.changeID, owner.id);
    await f.turns.beginDispatch(owner.id, owner.ownerToken);
    await f.turns.settle(owner.id, owner.ownerToken, "failed", "Owned revision failure");
    const pending = pendingReviewThreads((await controller.get(f.changeID, f.userID)).feedback);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.correctionState).toBe("retry");
    expect(await controller.dispatch(f.changeID, f.userID, input, admit)).toMatchObject(first);
    const second = await controller.dispatch(
      f.changeID,
      f.userID,
      { ...input, commandId: uid() },
      admit,
    );
    expect(second.turnId).not.toBe(first.turnId);
    expect(
      pendingReviewThreads((await controller.get(f.changeID, f.userID)).feedback),
    ).toHaveLength(0);
  }));

test("new complete video replaces annotated video but keeps stills; remaining video expires after completion", () =>
  withVisual(async (f) => {
    const sql = f.database.client;
    const media = createReviewMedia(f.database, memoryPrivateObjects());
    const controller = createVisualReviewController(f.database);
    const [oldID, nextID, stillID] = [uid(), uid(), uid()];
    for (const [id, kind] of [
      [oldID, "recording"],
      [stillID, "still"],
    ] as const) {
      await sql`INSERT INTO kabiro.review_media(id,change_id,review_id,created_by,kind,commit_sha,state,source_context)
        VALUES(${id},${f.changeID},${kind === "recording" ? f.reviewID : null},${f.userID},${kind},${f.commit},'intended',
          ${kind === "still" ? JSON.stringify({ source: "recording", recordingId: oldID, timestampMs: 1000 }) : null}::jsonb)`;
    }
    await media.publish(oldID, Buffer.from("old recording"), 2000);
    await media.publish(stillID, Buffer.from("original still"));
    await controller.create(f.changeID, f.userID, {
      commandId: uid(),
      kind: "thread",
      body: "At this frame.",
      annotation: { source: "recording", mediaId: stillID, page: "/form", timestampMs: 1000 },
    });
    await media.sweep();
    expect((await media.read(f.changeID, f.userID, oldID, null)).status).toBe(200);
    await sql`INSERT INTO kabiro.review_media(id,change_id,review_id,created_by,kind,commit_sha,state)
      VALUES(${nextID},${f.changeID},${f.reviewID},${f.userID},'recording',${f.commit},'intended')`;
    await media.publish(nextID, Buffer.from("new recording"), 2500);
    await media.sweep();
    expect((await media.read(f.changeID, f.userID, oldID, null)).status).toBe(404);
    expect((await media.read(f.changeID, f.userID, stillID, null)).status).toBe(200);
    const ranged = await media.read(f.changeID, f.userID, nextID, "bytes=0-2");
    expect(ranged.status).toBe(206);
    expect(await ranged.text()).toBe("new");
    expect((await media.read(f.changeID, f.userID, nextID, "bytes=0-999")).status).toBe(416);
    await sql`UPDATE kabiro.change SET state='delivered',cancel_requested_at=now()-interval '31 days' WHERE id=${f.changeID}`;
    await media.sweep();
    await media.sweep();
    expect((await media.read(f.changeID, f.userID, nextID, null)).status).toBe(404);
    expect(await (await media.read(f.changeID, f.userID, stillID, null)).text()).toBe(
      "original still",
    );
    expect((await controller.get(f.changeID, f.userID)).feedback[0]?.messages[0]?.body).toBe(
      "At this frame.",
    );
    await sql`DELETE FROM kabiro.project_membership WHERE project_id=${f.projectID} AND user_id=${f.userID}`;
    await expect(media.read(f.changeID, f.userID, stillID, null)).rejects.toThrow();
  }));

test("compact chapters and saved frame context use presentation time, not wall dates or source checks", () =>
  withVisual(async (f) => {
    const sql = f.database.client;
    const media = createReviewMedia(f.database, memoryPrivateObjects());
    const controller = createVisualReviewController(f.database);
    const turn = await f.activeReview();
    const browser = createBuildBrowserController(
      f.database,
      f.hub,
      "owned-compact-chapters",
      media,
    );
    const grant = await browser.prepare(turn.id, turn.ownerToken);
    const recordingID = uid();
    await sql`INSERT INTO kabiro.review_media(id,change_id,review_id,browser_session_id,kind,commit_sha,state)
      VALUES(${recordingID},${f.changeID},${f.reviewID},${grant.sessionID},'recording',${f.commit},'intended')`;
    await media.publish(recordingID, new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]), 1500);
    const scenarios = [
      { id: "first-app", kind: "app", position: 0 },
      { id: "source-check", kind: "source", position: null },
      { id: "second-app", kind: "app", position: 750 },
    ].map((item, index) => ({
      reviewId: f.reviewID,
      id: item.id,
      title: item.id,
      category: "normal",
      observationKind: item.kind,
      criterion: 1,
      expected: "Expected",
      observed: "Observed",
      state: "completed",
      status: "passed",
      startedAt: new Date(Date.UTC(2000 + index * 10, 0, 1)).toISOString(),
      endedAt: new Date(Date.UTC(2000 + index * 10, 0, 1, 0, 0, 1)).toISOString(),
      mediaStartedMs: item.position,
      mediaSessionId: item.kind === "app" ? grant.sessionID : null,
    }));
    const evidence = [
      [grant.sessionID, "/first", "2000-01-01T00:00:00.000Z", 0],
      [grant.sessionID, "/second", "2020-01-01T00:00:00.000Z", 750],
      [uid(), "/another-session", "2026-01-01T00:00:00.000Z", 0],
    ].map(([sessionId, page, observedAt, recordingTimeMs]) => ({
      kind: "browser",
      context: { sessionId, app: "app", page, observedAt, recordingTimeMs },
    }));
    await sql`UPDATE kabiro.candidate_review SET scenarios=${JSON.stringify(scenarios)}::jsonb,evidence=${JSON.stringify(evidence)}::jsonb WHERE id=${f.reviewID}`;
    const view = await controller.get(f.changeID, f.userID);
    expect(view.scenarios.find((i) => i.id === "first-app")).toMatchObject({
      observationKind: "app",
      startedMs: 0,
      endedMs: 750,
      hasRecordingPosition: true,
    });
    expect(view.scenarios.find((i) => i.id === "second-app")).toMatchObject({
      observationKind: "app",
      startedMs: 750,
      endedMs: 1500,
      hasRecordingPosition: true,
    });
    expect(view.scenarios.find((i) => i.id === "source-check")).toMatchObject({
      observationKind: "source",
      hasRecordingPosition: false,
    });
    const jpeg = sampleJpeg();
    for (const [timestampMs, page] of [
      [0, "/first"],
      [750, "/second"],
    ] as const) {
      const frame = await media.still(
        f.changeID,
        f.userID,
        { source: "recording", recordingId: recordingID, timestampMs },
        jpeg,
      );
      const observedPage = `Last observed page: app${page}`;
      expect(frame.page).toBe(observedPage);
      const [saved] = await sql<
        { context: unknown }[]
      >`SELECT source_context AS context FROM kabiro.review_media WHERE id=${frame.id}`;
      expect(saved?.context).toEqual({
        source: "recording",
        recordingId: recordingID,
        timestampMs,
        page: observedPage,
      });
    }
  }));

test("image-free Preview anchors are idempotent and retain only their own Change's Runtime Attempt", () =>
  withVisual(async (f) => {
    const controller = createVisualReviewController(f.database);
    const annotation = {
      source: "preview",
      attemptId: f.attemptID,
      documentId: uid(),
      selector: "#project-name",
      page: "/projects/new",
      element: "input Project name",
      region: { x: 0.1, y: 0.2, width: 0.4, height: 0.05 },
    };
    const input = {
      commandId: uid(),
      kind: "thread",
      body: "Make the name limit visible.",
      annotation,
    };
    const saved = await controller.create(f.changeID, f.userID, input);
    expect(await controller.create(f.changeID, f.userID, input)).toMatchObject(saved);
    const view = await controller.get(f.changeID, f.userID);
    expect(view.feedback).toHaveLength(1);
    expect(view.feedback[0]).toMatchObject({
      commitSha: "a".repeat(40),
      annotation: { ...annotation, representation: "unavailable" },
      state: "open",
    });
    const savedAnnotation = view.feedback[0]?.annotation;
    expect(
      savedAnnotation && savedAnnotation.source !== "terminal"
        ? savedAnnotation.mediaId
        : undefined,
    ).toBeUndefined();
    expect(view.currentCommitSha).toBe(f.commit);
    await expect(
      controller.create(f.changeID, f.userID, {
        ...input,
        commandId: uid(),
        annotation: { ...annotation, attemptId: uid() },
      }),
    ).rejects.toThrow("does not belong");
    expect(
      (
        await f.database.client<
          { count: number }[]
        >`SELECT count(*)::int AS count FROM kabiro.agent_turn WHERE change_id=${f.changeID}`
      )[0]?.count,
    ).toBe(1);
  }));

test("DOM images are labelled reconstructions and cannot replace a recording's original provenance", () =>
  withVisual(async (f) => {
    const media = createReviewMedia(f.database, memoryPrivateObjects());
    const controller = createVisualReviewController(f.database);
    const image = await media.still(
      f.changeID,
      f.userID,
      { source: "preview", attemptId: f.attemptID, representation: "dom-reconstruction" },
      sampleJpeg(),
    );
    await controller.create(f.changeID, f.userID, {
      commandId: uid(),
      kind: "comment",
      body: "Context only.",
      annotation: {
        source: "preview",
        attemptId: f.attemptID,
        mediaId: image.id,
        page: "/form",
        representation: "original",
      },
    });
    expect((await controller.get(f.changeID, f.userID)).feedback[0]?.annotation).toMatchObject({
      representation: "dom-reconstruction",
    });
    await expect(
      controller.create(f.changeID, f.userID, {
        commandId: uid(),
        kind: "comment",
        body: "Wrong source.",
        annotation: { source: "recording", mediaId: image.id, page: "/form", timestampMs: 1000 },
      }),
    ).rejects.toThrow("source");
    await expect(
      controller.create(f.changeID, f.userID, {
        commandId: uid(),
        kind: "comment",
        body: "Wrong attempt.",
        annotation: { source: "preview", attemptId: uid(), mediaId: image.id, page: "/form" },
      }),
    ).rejects.toThrow("changed its Runtime Attempt");
  }));

test("review exposes recording availability without a Project recording preference", () =>
  withVisual(async (f) => {
    const controller = createVisualReviewController(f.database);
    const view = await controller.get(f.changeID, f.userID);
    expect(view.recording).toBeNull();
    expect(view).not.toHaveProperty("recordingEnabled");
    expect(controller).not.toHaveProperty("recordingSetting");
  }));

test("saved frames retain deleted-video and superseded-Preview context without resurrecting video", () =>
  withVisual(async (f) => {
    const sql = f.database.client;
    const media = createReviewMedia(f.database, memoryPrivateObjects());
    const jpeg = sampleJpeg();
    try {
      const recordingID = uid();
      await sql`INSERT INTO kabiro.review_media(id,change_id,review_id,kind,commit_sha,runtime_attempt_id,state)
        VALUES(${recordingID},${f.changeID},${f.reviewID},'recording',${f.commit},${f.attemptID},'intended')`;
      await media.publish(recordingID, new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]), 5000);
      await sql`UPDATE kabiro.review_media SET state='deleted',deleted_at=now() WHERE id=${recordingID}`;
      await media.sweep();
      const uploadID = uid();
      const ctx = { source: "recording" as const, recordingId: recordingID, timestampMs: 2500 };
      const frame = await media.still(f.changeID, f.userID, ctx, jpeg, uploadID);
      expect(await media.still(f.changeID, f.userID, ctx, jpeg, uploadID)).toEqual(frame);
      const changed = jpeg.slice();
      changed[31] = 1;
      await expect(media.still(f.changeID, f.userID, ctx, changed, uploadID)).rejects.toThrow(
        "identity changed",
      );
      expect((await media.read(f.changeID, f.userID, recordingID, null)).status).toBe(404);
      const [saved] = await sql<{ commit: string; context: { timestampMs: number } }[]>`
        SELECT commit_sha AS commit,source_context AS context FROM kabiro.review_media WHERE id=${frame.id}`;
      expect(saved?.commit).toBe(f.commit);
      expect(saved?.context.timestampMs).toBe(2500);
      await expect(
        createVisualReviewController(f.database).create(f.changeID, f.userID, {
          commandId: uid(),
          kind: "comment",
          body: "Original frame",
          annotation: { source: "recording", mediaId: frame.id, page: "/form", timestampMs: 3000 },
        }),
      ).rejects.toThrow("timestamp");
      await sql`UPDATE kabiro.change SET runtime_attempt_id=NULL WHERE id=${f.changeID}`;
      const preview = await media.still(
        f.changeID,
        f.userID,
        { source: "preview", attemptId: f.attemptID },
        jpeg,
      );
      const [basis] = await sql<{ commit: string; attempt: string }[]>`
        SELECT commit_sha AS commit,runtime_attempt_id AS attempt FROM kabiro.review_media WHERE id=${preview.id}`;
      expect(basis).toEqual({ commit: "a".repeat(40), attempt: f.attemptID });
    } finally {
      await sql`UPDATE kabiro.change SET runtime_attempt_id=${f.attemptID} WHERE id=${f.changeID}`;
    }
  }));

test("the correction agent may request rechecking but cannot resolve or silently consume newer replies", () =>
  withVisual(async (f) => {
    const controller = createVisualReviewController(f.database);
    const first = await controller.create(f.changeID, f.userID, {
      commandId: uid(),
      kind: "thread",
      body: "Keep my input after validation fails.",
    });
    const correction = await controller.dispatch(
      f.changeID,
      f.userID,
      {
        commandId: uid(),
        feedback: [{ id: fixtureValue(first.feedbackId, "first.feedbackId"), version: 1 }],
      },
      admitPrompt(f),
    );
    const turn = await startRevisionTurn(f, correction.turnId);
    const call = { name: "feedback_implemented", arguments: { feedbackId: first.feedbackId } };
    await controller.call(turn.id, turn.ownerToken, call);
    await controller.call(turn.id, turn.ownerToken, call);
    expect((await controller.get(f.changeID, f.userID)).feedback[0]).toMatchObject({
      state: "implemented",
      version: 2,
    });
    await controller.update(f.changeID, f.userID, {
      commandId: uid(),
      feedbackId: first.feedbackId,
      expectedVersion: 2,
      action: "reply",
      body: "Please also keep the chosen option.",
    });
    await expect(controller.call(turn.id, turn.ownerToken, call)).rejects.toThrow("changed");
    await expect(
      controller.call(turn.id, turn.ownerToken, {
        name: "feedback_resolve",
        arguments: { feedbackId: first.feedbackId },
      }),
    ).rejects.toThrow();
    expect((await controller.get(f.changeID, f.userID)).feedback[0]?.state).toBe("implemented");
  }));

test("revision tools retain the complete discussion when its supplementary saved image is missing", () =>
  withVisual(async (f) => {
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
      body: "Clear the stale validation error after a successful rename.",
      annotation: {
        source: "preview",
        attemptId: f.attemptID,
        mediaId: frame.id,
        page: "/tasks",
        element: "alert Enter a task title.",
      },
    });
    await controller.update(f.changeID, f.userID, {
      commandId: uid(),
      feedbackId: thread.feedbackId,
      expectedVersion: 1,
      action: "reply",
      body: "Also prevent an older failure from replacing a newer success.",
    });
    const correction = await controller.dispatch(
      f.changeID,
      f.userID,
      {
        commandId: uid(),
        feedback: [{ id: fixtureValue(thread.feedbackId, "thread.feedbackId"), version: 2 }],
      },
      admitPrompt(f),
    );
    const turn = await startRevisionTurn(f, correction.turnId);
    const call = { name: "feedback_read", arguments: { feedbackId: thread.feedbackId } };
    const complete = await controller.call(turn.id, turn.ownerToken, call);
    expect(complete.isError).not.toBe(true);
    expect(complete.content[1]).toEqual({
      type: "image",
      mimeType: "image/jpeg",
      data: Buffer.from(jpeg).toString("base64"),
    });
    for (const key of objects.blobs.keys())
      if (key.endsWith(`/${frame.id}`)) await objects.remove(key);
    const withoutImage = await controller.call(turn.id, turn.ownerToken, call);
    expect(withoutImage.isError).not.toBe(true);
    expect(withoutImage.content[0]).toEqual(complete.content[0]);
    expect(withoutImage.content).toContainEqual({
      type: "text",
      text: "Saved feedback image is unavailable. The complete discussion and saved source context are included; inspect the current App before claiming a fix.",
    });
    const discussion = withoutImage.content[0];
    if (discussion?.type !== "text") throw new Error("Missing complete discussion");
    expect(JSON.parse(discussion.text)).toMatchObject({
      id: thread.feedbackId,
      messages: [
        "Clear the stale validation error after a successful rename.",
        "Also prevent an older failure from replacing a newer success.",
      ],
    });
    expect((await controller.get(f.changeID, f.userID)).feedback[0]).toMatchObject({
      state: "open",
      version: 2,
    });
    await expect(
      controller.call(turn.id, turn.ownerToken, {
        name: "feedback_read",
        arguments: { feedbackId: uid() },
      }),
    ).rejects.toThrow("not in this revision batch");
  }));
