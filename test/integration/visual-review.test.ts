import { expect, test } from "bun:test";
import { z } from "zod";
import { pendingReviewThreads, visualReviewSchema } from "#domain/conversation/visual-review";
import { createAccessController } from "../../apps/kabiro/src/access/controller";
import { createChangeAdmission } from "../../apps/kabiro/src/agent/change-admission";
import { createVisualReviewController } from "../../apps/kabiro/src/review/controller";
import { createReviewMedia } from "../../apps/kabiro/src/review/media";
import { createReviewService } from "../../apps/kabiro/src/review/service";
import type { KabiroServices } from "../../apps/kabiro/src/server-functions/context";
import { type ServerResult, serverCall } from "../../apps/kabiro/src/server-functions/result";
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

test("human feedback is idempotent, scoped, versioned and admits corrections only explicitly", async () => {
  const f = await candidateReviewFixture();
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
  async function native(name: string, args: unknown[]) {
    const response = await endpoint(await kabiroFunctionRequest(origin, name, args));
    const result = await decodeResponse<ServerResult<unknown>>(response);
    if (!result) throw new Error("Owned native Review command returned no result");
    return serverCall(Promise.resolve(result as ServerResult<unknown>));
  }
  const outcome = z.object({ feedbackId: z.string().nullish(), turnId: z.string().nullish() });
  try {
    const input = {
      commandId: crypto.randomUUID(),
      kind: "thread",
      body: "The empty state loses the form.",
    };
    const first = outcome.parse(await native("createReviewFeedback", [f.changeID, input]));
    expect(await native("createReviewFeedback", [f.changeID, input])).toMatchObject(first);
    await expect(
      native("createReviewFeedback", [f.changeID, { ...input, body: "Changed" }]),
    ).rejects.toThrow("no longer matches what was saved");
    const view = visualReviewSchema.parse(await native("getVisualReview", [f.changeID]));
    expect(view.feedback).toHaveLength(1);
    expect(view.feedback[0]?.messages[0]?.body).toBe(input.body);
    const [before] = await f.database.client<{ count: number }[]>`SELECT count(*)::int AS count
      FROM kabiro.agent_turn WHERE change_id=${f.changeID}`;
    expect(before?.count).toBe(1);
    const commandId = crypto.randomUUID();
    const selected = {
      commandId,
      feedback: [{ id: fixtureValue(first.feedbackId, "first.feedbackId"), version: 1 }],
    };
    const correction = outcome.parse(await native("sendReviewRevision", [f.changeID, selected]));
    expect(await native("sendReviewRevision", [f.changeID, selected])).toMatchObject(correction);
    const [intent] = await f.database.client<{ session: string; text: string }[]>`
      SELECT session_id AS session,prompt_text AS text FROM kabiro.change_agent_turn_intent WHERE turn_id=${fixtureValue(correction.turnId, "correction.turnId")}`;
    expect(intent?.session).toBe(f.sessionID);
    expect(intent?.text).toContain(input.body);
    expect(intent?.text).toContain("Do not resolve Threads");
    await native("updateReviewFeedback", [
      f.changeID,
      {
        commandId: crypto.randomUUID(),
        feedbackId: first.feedbackId,
        expectedVersion: 1,
        action: "reply",
        body: "Also after reload.",
      },
    ]);
    await expect(
      native("updateReviewFeedback", [
        f.changeID,
        {
          commandId: crypto.randomUUID(),
          feedbackId: first.feedbackId,
          expectedVersion: 1,
          action: "resolve",
        },
      ]),
    ).rejects.toThrow("changed");
    expect(
      visualReviewSchema.parse(await native("getVisualReview", [f.changeID])).feedback[0]?.state,
    ).toBe("open");
    await f.database
      .client`DELETE FROM kabiro.project_membership WHERE project_id=${f.projectID} AND user_id=${f.userID}`;
    await expect(native("getVisualReview", [f.changeID])).rejects.toThrow("not found");
    await expect(native("sendReviewRevision", [f.changeID, selected])).rejects.toThrow("not found");
  } finally {
    await f.dispose();
  }
});

test("one revision atomically takes all pending Threads and excludes notes, sent work and human rechecks", async () => {
  const f = await candidateReviewFixture();
  const controller = createVisualReviewController(f.database);
  const admit = async (
    sql: Parameters<ReturnType<typeof createChangeAdmission>["admitIn"]>[0],
    text: string,
    commandId: string,
  ) =>
    (
      await createChangeAdmission(f.database, buildModelID).admitIn(sql, f.changeID, f.userID, {
        kind: "change-prompt",
        commandId,
        text,
      })
    ).turn.id;
  try {
    const first = await controller.create(f.changeID, f.userID, {
      commandId: crypto.randomUUID(),
      kind: "thread",
      body: "Keep the draft.",
    });
    const second = await controller.create(f.changeID, f.userID, {
      commandId: crypto.randomUUID(),
      kind: "thread",
      body: "Show the validation error.",
    });
    const note = await controller.create(f.changeID, f.userID, {
      commandId: crypto.randomUUID(),
      kind: "comment",
      body: "This is conversation, not another task.",
    });
    const implemented = await controller.create(f.changeID, f.userID, {
      commandId: crypto.randomUUID(),
      kind: "thread",
      body: "Await my recheck.",
    });
    await f.database
      .client`UPDATE kabiro.review_feedback SET state='implemented',version=2 WHERE id=${fixtureValue(implemented.feedbackId, "implemented.feedbackId")}`;
    const snapshot = {
      commandId: crypto.randomUUID(),
      feedback: [
        { id: fixtureValue(first.feedbackId, "first.feedbackId"), version: 1 },
        { id: fixtureValue(second.feedbackId, "second.feedbackId"), version: 1 },
      ],
    };
    for (const feedback of [
      [snapshot.feedback[0]],
      [...snapshot.feedback, { id: fixtureValue(note.feedbackId, "note.feedbackId"), version: 1 }],
      [
        ...snapshot.feedback,
        { id: fixtureValue(implemented.feedbackId, "implemented.feedbackId"), version: 2 },
      ],
    ])
      await expect(
        controller.dispatch(
          f.changeID,
          f.userID,
          {
            commandId: crypto.randomUUID(),
            feedback,
          },
          admit,
        ),
      ).rejects.toThrow("Open Threads changed");

    await controller.update(f.changeID, f.userID, {
      commandId: crypto.randomUUID(),
      feedbackId: second.feedbackId,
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
      controller.dispatch(
        f.changeID,
        f.userID,
        {
          ...snapshot,
          commandId: crypto.randomUUID(),
        },
        admit,
      ),
    ).rejects.toThrow("changed");
    const [intent] = await f.database.client<{ text: string }[]>`
      SELECT prompt_text AS text FROM kabiro.change_agent_turn_intent WHERE turn_id=${fixtureValue(revision.turnId, "revision.turnId")}`;
    expect(intent?.text).not.toContain("This is conversation");
    expect(intent?.text).not.toContain("Await my recheck");
    expect(intent?.text).toContain(fixtureValue(first.feedbackId, "first.feedbackId"));
    expect(intent?.text).toContain(fixtureValue(second.feedbackId, "second.feedbackId"));

    const owner = await f.turns.claimPending(fixtureValue(revision.turnId, "revision.turnId"));
    if (!owner?.ownerToken) throw new Error("Missing revision owner");
    await f.writers.prepareAgent(f.changeID, owner.id);
    await f.database
      .client`UPDATE kabiro.change_agent_turn_intent SET runtime_attempt_id=${f.attemptID} WHERE turn_id=${owner.id}`;
    await f.database
      .client`UPDATE kabiro.change_agent_session SET active_turn_id=${owner.id},state='starting' WHERE change_id=${f.changeID}`;
    await f.turns.beginDispatch(owner.id, owner.ownerToken);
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
    expect(sent.feedback.find((item) => item.id === first.feedbackId)?.correctionState).toBe(
      "sent",
    );
    expect(pendingReviewThreads(sent.feedback)).toHaveLength(0);
    await controller.update(f.changeID, f.userID, {
      commandId: crypto.randomUUID(),
      feedbackId: implemented.feedbackId,
      expectedVersion: 2,
      action: "reply",
      body: "I am checking this.",
    });
    expect(
      pendingReviewThreads((await controller.get(f.changeID, f.userID)).feedback),
    ).toHaveLength(0);
    await controller.update(f.changeID, f.userID, {
      commandId: crypto.randomUUID(),
      feedbackId: implemented.feedbackId,
      expectedVersion: 3,
      action: "reopen",
    });
    expect(
      pendingReviewThreads((await controller.get(f.changeID, f.userID)).feedback).map(
        (item) => item.id,
      ),
    ).toEqual([fixtureValue(implemented.feedbackId, "implemented.feedbackId")]);
  } finally {
    await f.dispose();
  }
});

test("large discussions are read through bounded tools instead of requiring checkbox-sized batches", async () => {
  const f = await candidateReviewFixture();
  const controller = createVisualReviewController(f.database);
  try {
    for (let index = 0; index < 60; index++)
      await controller.create(f.changeID, f.userID, {
        commandId: crypto.randomUUID(),
        kind: "thread",
        body: `${index}: ${"Long feedback. ".repeat(130)}`,
      });
    const view = await controller.get(f.changeID, f.userID);
    const result = await controller.dispatch(
      f.changeID,
      f.userID,
      {
        commandId: crypto.randomUUID(),
        feedback: pendingReviewThreads(view.feedback).map((item) => ({
          id: item.id,
          version: item.version,
        })),
      },
      async (sql, text, commandId) => {
        expect(text.length).toBeLessThan(10_000);
        expect(text).toContain("Read each complete discussion");
        return (
          await createChangeAdmission(f.database, buildModelID).admitIn(sql, f.changeID, f.userID, {
            kind: "change-prompt",
            commandId,
            text,
          })
        ).turn.id;
      },
    );
    expect(result.turnId).toBeTruthy();
  } finally {
    await f.dispose();
  }
});

test("a failed revision becomes actionable only for another explicit request", async () => {
  const f = await candidateReviewFixture();
  const controller = createVisualReviewController(f.database);
  const admit = async (
    sql: Parameters<ReturnType<typeof createChangeAdmission>["admitIn"]>[0],
    text: string,
    commandId: string,
  ) =>
    (
      await createChangeAdmission(f.database, buildModelID).admitIn(sql, f.changeID, f.userID, {
        kind: "change-prompt",
        commandId,
        text,
      })
    ).turn.id;
  try {
    const thread = await controller.create(f.changeID, f.userID, {
      commandId: crypto.randomUUID(),
      kind: "thread",
      body: "Keep the error visible.",
    });
    const input = {
      commandId: crypto.randomUUID(),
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
    // Refresh and replay of the original command cannot create the retry turn.
    expect(await controller.dispatch(f.changeID, f.userID, input, admit)).toMatchObject(first);
    const second = await controller.dispatch(
      f.changeID,
      f.userID,
      {
        ...input,
        commandId: crypto.randomUUID(),
      },
      admit,
    );
    expect(second.turnId).not.toBe(first.turnId);
    expect(
      pendingReviewThreads((await controller.get(f.changeID, f.userID)).feedback),
    ).toHaveLength(0);
  } finally {
    await f.dispose();
  }
});

test("new complete video replaces annotated video but keeps stills; remaining video expires after completion", async () => {
  const f = await candidateReviewFixture();
  const media = createReviewMedia(f.database, memoryPrivateObjects());
  const controller = createVisualReviewController(f.database);
  try {
    const oldID = crypto.randomUUID(),
      nextID = crypto.randomUUID(),
      stillID = crypto.randomUUID();
    for (const [id, kind] of [
      [oldID, "recording"],
      [stillID, "still"],
    ] as const) {
      await f.database
        .client`INSERT INTO kabiro.review_media(id,change_id,review_id,created_by,kind,commit_sha,state,source_context)
        VALUES(${id},${f.changeID},${kind === "recording" ? f.reviewID : null},${f.userID},${kind},${f.commit},'intended',
          ${kind === "still" ? JSON.stringify({ source: "recording", recordingId: oldID, timestampMs: 1000 }) : null}::jsonb)`;
    }
    await media.publish(oldID, Buffer.from("old recording"), 2000);
    await media.publish(stillID, Buffer.from("original still"));
    await controller.create(f.changeID, f.userID, {
      commandId: crypto.randomUUID(),
      kind: "thread",
      body: "At this frame.",
      annotation: { source: "recording", mediaId: stillID, page: "/form", timestampMs: 1000 },
    });
    await media.sweep();
    expect((await media.read(f.changeID, f.userID, oldID, null)).status).toBe(200);
    await f.database
      .client`INSERT INTO kabiro.review_media(id,change_id,review_id,created_by,kind,commit_sha,state)
      VALUES(${nextID},${f.changeID},${f.reviewID},${f.userID},'recording',${f.commit},'intended')`;
    await media.publish(nextID, Buffer.from("new recording"), 2500);
    await media.sweep();
    expect((await media.read(f.changeID, f.userID, oldID, null)).status).toBe(404);
    expect((await media.read(f.changeID, f.userID, stillID, null)).status).toBe(200);
    const ranged = await media.read(f.changeID, f.userID, nextID, "bytes=0-2");
    expect(ranged.status).toBe(206);
    expect(await ranged.text()).toBe("new");
    expect((await media.read(f.changeID, f.userID, nextID, "bytes=0-999")).status).toBe(416);
    await f.database
      .client`UPDATE kabiro.change SET state='delivered',cancel_requested_at=now()-interval '31 days' WHERE id=${f.changeID}`;
    await media.sweep();
    await media.sweep();
    expect((await media.read(f.changeID, f.userID, nextID, null)).status).toBe(404);
    expect(await (await media.read(f.changeID, f.userID, stillID, null)).text()).toBe(
      "original still",
    );
    expect((await controller.get(f.changeID, f.userID)).feedback[0]?.messages[0]?.body).toBe(
      "At this frame.",
    );
    await f.database
      .client`DELETE FROM kabiro.project_membership WHERE project_id=${f.projectID} AND user_id=${f.userID}`;
    await expect(media.read(f.changeID, f.userID, stillID, null)).rejects.toThrow();
  } finally {
    await f.dispose();
  }
});

test("compact chapters and saved frame context use presentation time, not wall dates or source checks", async () => {
  const f = await candidateReviewFixture();
  const media = createReviewMedia(f.database, memoryPrivateObjects());
  const controller = createVisualReviewController(f.database);
  try {
    const turn = await f.activeReview();
    const browser = createBuildBrowserController(
      f.database,
      f.hub,
      "owned-compact-chapters",
      media,
    );
    const grant = await browser.prepare(turn.id, turn.ownerToken);
    const recordingID = crypto.randomUUID();
    await f.database.client`
      INSERT INTO kabiro.review_media(id,change_id,review_id,browser_session_id,kind,commit_sha,state)
      VALUES(${recordingID},${f.changeID},${f.reviewID},${grant.sessionID},'recording',${f.commit},'intended')`;
    await media.publish(recordingID, new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]), 1500);
    for (const [index, item] of [
      { id: "first-app", kind: "app", position: 0 },
      { id: "source-check", kind: "source", position: null },
      { id: "second-app", kind: "app", position: 750 },
    ].entries()) {
      const startedAt = new Date(Date.UTC(2000 + index * 10, 0, 1)).toISOString();
      const endedAt = new Date(Date.UTC(2000 + index * 10, 0, 1, 0, 0, 1)).toISOString();
      await f.database.client`
        INSERT INTO kabiro.operation(
          id,kind,scope_type,scope_id,idempotency_key,state,payload,created_at,updated_at,completed_at)
        VALUES(${crypto.randomUUID()},'review.scenario','candidate_review',${f.reviewID},
          ${`review.scenario:${f.reviewID}:${item.id}`},'passed',
          ${JSON.stringify({
            reviewId: f.reviewID,
            id: item.id,
            title: item.id,
            category: "normal",
            observationKind: item.kind,
            criterion: 1,
            expected: "Expected",
            observed: "Observed",
            status: "passed",
            startedAt,
            endedAt,
            mediaStartedMs: item.position,
            mediaSessionId: item.kind === "app" ? grant.sessionID : null,
          })}::jsonb,
          ${startedAt}::timestamptz,${endedAt}::timestamptz,${endedAt}::timestamptz)`;
    }
    await f.database.client`UPDATE kabiro.candidate_review SET evidence=${JSON.stringify([
      {
        kind: "browser",
        context: {
          sessionId: grant.sessionID,
          app: "app",
          page: "/first",
          observedAt: "2000-01-01T00:00:00.000Z",
          recordingTimeMs: 0,
        },
      },
      {
        kind: "browser",
        context: {
          sessionId: grant.sessionID,
          app: "app",
          page: "/second",
          observedAt: "2020-01-01T00:00:00.000Z",
          recordingTimeMs: 750,
        },
      },
      {
        kind: "browser",
        context: {
          sessionId: crypto.randomUUID(),
          app: "app",
          page: "/another-session",
          observedAt: "2026-01-01T00:00:00.000Z",
          recordingTimeMs: 0,
        },
      },
    ])}::jsonb WHERE id=${f.reviewID}`;
    const view = await controller.get(f.changeID, f.userID);
    expect(view.scenarios.find((item) => item.id === "first-app")).toMatchObject({
      observationKind: "app",
      startedMs: 0,
      endedMs: 750,
      hasRecordingPosition: true,
    });
    expect(view.scenarios.find((item) => item.id === "second-app")).toMatchObject({
      observationKind: "app",
      startedMs: 750,
      endedMs: 1500,
      hasRecordingPosition: true,
    });
    expect(view.scenarios.find((item) => item.id === "source-check")).toMatchObject({
      observationKind: "source",
      hasRecordingPosition: false,
    });
    const jpeg = new Uint8Array(32);
    jpeg.set([0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, 0, 1, 0, 1]);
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
      const [saved] = await f.database.client<{ context: unknown }[]>`
        SELECT source_context AS context FROM kabiro.review_media WHERE id=${frame.id}`;
      expect(saved?.context).toEqual({
        source: "recording",
        recordingId: recordingID,
        timestampMs,
        page: observedPage,
      });
    }
  } finally {
    await f.dispose();
  }
});

test("image-free Preview anchors are idempotent and retain only their own Change's Runtime Attempt", async () => {
  const f = await candidateReviewFixture();
  const controller = createVisualReviewController(f.database);
  try {
    const annotation = {
      source: "preview",
      attemptId: f.attemptID,
      documentId: crypto.randomUUID(),
      selector: "#project-name",
      page: "/projects/new",
      element: "input Project name",
      region: { x: 0.1, y: 0.2, width: 0.4, height: 0.05 },
    };
    const input = {
      commandId: crypto.randomUUID(),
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
        commandId: crypto.randomUUID(),
        annotation: { ...annotation, attemptId: crypto.randomUUID() },
      }),
    ).rejects.toThrow("does not belong");
    const [turns] = await f.database.client<
      { count: number }[]
    >`SELECT count(*)::int AS count FROM kabiro.agent_turn WHERE change_id=${f.changeID}`;
    expect(turns?.count).toBe(1);
  } finally {
    await f.dispose();
  }
});

test("DOM images are labelled reconstructions and cannot replace a recording's original provenance", async () => {
  const f = await candidateReviewFixture();
  const media = createReviewMedia(f.database, memoryPrivateObjects());
  const controller = createVisualReviewController(f.database);
  const jpeg = new Uint8Array(32);
  jpeg.set([0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, 0, 1, 0, 1]);
  try {
    const image = await media.still(
      f.changeID,
      f.userID,
      { source: "preview", attemptId: f.attemptID, representation: "dom-reconstruction" },
      jpeg,
    );
    await controller.create(f.changeID, f.userID, {
      commandId: crypto.randomUUID(),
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
        commandId: crypto.randomUUID(),
        kind: "comment",
        body: "Wrong source.",
        annotation: { source: "recording", mediaId: image.id, page: "/form", timestampMs: 1000 },
      }),
    ).rejects.toThrow("source");
    await expect(
      controller.create(f.changeID, f.userID, {
        commandId: crypto.randomUUID(),
        kind: "comment",
        body: "Wrong attempt.",
        annotation: {
          source: "preview",
          attemptId: crypto.randomUUID(),
          mediaId: image.id,
          page: "/form",
        },
      }),
    ).rejects.toThrow("changed its Runtime Attempt");
  } finally {
    await f.dispose();
  }
});

test("review exposes recording availability without a Project recording preference", async () => {
  const f = await candidateReviewFixture();
  try {
    const controller = createVisualReviewController(f.database);
    const view = await controller.get(f.changeID, f.userID);
    expect(view.recording).toBeNull();
    expect(view).not.toHaveProperty("recordingEnabled");
    expect(controller).not.toHaveProperty("recordingSetting");
  } finally {
    await f.dispose();
  }
});

test("saved frames retain deleted-video and superseded-Preview context without resurrecting video", async () => {
  const f = await candidateReviewFixture();
  const media = createReviewMedia(f.database, memoryPrivateObjects());
  const jpeg = new Uint8Array(32);
  jpeg.set([0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, 0, 1, 0, 1]);
  try {
    const recordingID = crypto.randomUUID();
    await f.database
      .client`INSERT INTO kabiro.review_media(id,change_id,review_id,kind,commit_sha,runtime_attempt_id,state)
      VALUES(${recordingID},${f.changeID},${f.reviewID},'recording',${f.commit},${f.attemptID},'intended')`;
    await media.publish(recordingID, new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]), 5000);
    await f.database
      .client`UPDATE kabiro.review_media SET state='deleted',deleted_at=now() WHERE id=${recordingID}`;
    await media.sweep();
    const uploadID = crypto.randomUUID();
    const frame = await media.still(
      f.changeID,
      f.userID,
      { source: "recording", recordingId: recordingID, timestampMs: 2500 },
      jpeg,
      uploadID,
    );
    expect(
      await media.still(
        f.changeID,
        f.userID,
        { source: "recording", recordingId: recordingID, timestampMs: 2500 },
        jpeg,
        uploadID,
      ),
    ).toEqual(frame);
    const changed = jpeg.slice();
    changed[31] = 1;
    await expect(
      media.still(
        f.changeID,
        f.userID,
        { source: "recording", recordingId: recordingID, timestampMs: 2500 },
        changed,
        uploadID,
      ),
    ).rejects.toThrow("identity changed");
    expect((await media.read(f.changeID, f.userID, recordingID, null)).status).toBe(404);
    const [saved] = await f.database.client<{ commit: string; context: { timestampMs: number } }[]>`
      SELECT commit_sha AS commit,source_context AS context FROM kabiro.review_media WHERE id=${frame.id}`;
    expect(saved?.commit).toBe(f.commit);
    expect(saved?.context.timestampMs).toBe(2500);
    const review = createVisualReviewController(f.database);
    await expect(
      review.create(f.changeID, f.userID, {
        commandId: crypto.randomUUID(),
        kind: "comment",
        body: "Original frame",
        annotation: { source: "recording", mediaId: frame.id, page: "/form", timestampMs: 3000 },
      }),
    ).rejects.toThrow("timestamp");
    await f.database
      .client`UPDATE kabiro.change SET runtime_attempt_id=NULL WHERE id=${f.changeID}`;
    const preview = await media.still(
      f.changeID,
      f.userID,
      { source: "preview", attemptId: f.attemptID },
      jpeg,
    );
    const [basis] = await f.database.client<{ commit: string; attempt: string }[]>`
      SELECT commit_sha AS commit,runtime_attempt_id AS attempt FROM kabiro.review_media WHERE id=${preview.id}`;
    expect(basis).toEqual({ commit: "a".repeat(40), attempt: f.attemptID });
  } finally {
    await f.database
      .client`UPDATE kabiro.change SET runtime_attempt_id=${f.attemptID} WHERE id=${f.changeID}`;
    await f.dispose();
  }
});

test("the correction agent may request rechecking but cannot resolve or silently consume newer replies", async () => {
  const f = await candidateReviewFixture();
  const controller = createVisualReviewController(f.database);
  try {
    const first = await controller.create(f.changeID, f.userID, {
      commandId: crypto.randomUUID(),
      kind: "thread",
      body: "Keep my input after validation fails.",
    });
    const correction = await controller.dispatch(
      f.changeID,
      f.userID,
      {
        commandId: crypto.randomUUID(),
        feedback: [{ id: fixtureValue(first.feedbackId, "first.feedbackId"), version: 1 }],
      },
      async (sql, text, commandId) =>
        (
          await createChangeAdmission(f.database, buildModelID).admitIn(sql, f.changeID, f.userID, {
            kind: "change-prompt",
            text,
            commandId,
          })
        ).turn.id,
    );
    const turn = await f.turns.claimPending(fixtureValue(correction.turnId, "correction.turnId"));
    if (!turn?.ownerToken) throw new Error("Missing correction owner");
    await f.writers.prepareAgent(f.changeID, turn.id);
    await f.database
      .client`UPDATE kabiro.change_agent_turn_intent SET runtime_attempt_id=${f.attemptID} WHERE turn_id=${turn.id}`;
    await f.database
      .client`UPDATE kabiro.change_agent_session SET active_turn_id=${turn.id},state='starting' WHERE change_id=${f.changeID}`;
    await f.turns.beginDispatch(turn.id, turn.ownerToken);
    const call = { name: "feedback_implemented", arguments: { feedbackId: first.feedbackId } };
    await controller.call(turn.id, turn.ownerToken, call);
    await controller.call(turn.id, turn.ownerToken, call);
    expect((await controller.get(f.changeID, f.userID)).feedback[0]).toMatchObject({
      state: "implemented",
      version: 2,
    });
    await controller.update(f.changeID, f.userID, {
      commandId: crypto.randomUUID(),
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
  } finally {
    await f.dispose();
  }
});

test("revision tools retain the complete discussion when its supplementary saved image is missing", async () => {
  const f = await candidateReviewFixture();
  const objects = memoryPrivateObjects();
  const media = createReviewMedia(f.database, objects);
  const controller = createVisualReviewController(f.database, media.bytes);
  const jpeg = new Uint8Array(32);
  jpeg.set([0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, 0, 1, 0, 1]);
  try {
    const frame = await media.still(
      f.changeID,
      f.userID,
      { source: "preview", attemptId: f.attemptID, representation: "dom-reconstruction" },
      jpeg,
    );
    const thread = await controller.create(f.changeID, f.userID, {
      commandId: crypto.randomUUID(),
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
      commandId: crypto.randomUUID(),
      feedbackId: thread.feedbackId,
      expectedVersion: 1,
      action: "reply",
      body: "Also prevent an older failure from replacing a newer success.",
    });
    const correction = await controller.dispatch(
      f.changeID,
      f.userID,
      {
        commandId: crypto.randomUUID(),
        feedback: [{ id: fixtureValue(thread.feedbackId, "thread.feedbackId"), version: 2 }],
      },
      async (sql, text, commandId) =>
        (
          await createChangeAdmission(f.database, buildModelID).admitIn(sql, f.changeID, f.userID, {
            kind: "change-prompt",
            text,
            commandId,
          })
        ).turn.id,
    );
    const turn = await f.turns.claimPending(fixtureValue(correction.turnId, "correction.turnId"));
    if (!turn?.ownerToken) throw new Error("Missing correction owner");
    await f.writers.prepareAgent(f.changeID, turn.id);
    await f.database
      .client`UPDATE kabiro.change_agent_turn_intent SET runtime_attempt_id=${f.attemptID} WHERE turn_id=${turn.id}`;
    await f.database
      .client`UPDATE kabiro.change_agent_session SET active_turn_id=${turn.id},state='starting' WHERE change_id=${f.changeID}`;
    await f.turns.beginDispatch(turn.id, turn.ownerToken);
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
        arguments: { feedbackId: crypto.randomUUID() },
      }),
    ).rejects.toThrow("not in this revision batch");
  } finally {
    await f.dispose();
  }
});
