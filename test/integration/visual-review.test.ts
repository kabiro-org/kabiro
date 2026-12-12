import { expect, test } from "bun:test";
import { z } from "zod";
import { pendingReviewThreads, visualReviewSchema } from "#domain/review";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import {
  createReviewService,
  createVisualReviewController,
} from "../../apps/kabiro/src/coding/review/controller";
import { createReviewMedia } from "../../apps/kabiro/src/coding/review/media";
import { createAccessController } from "../../apps/kabiro/src/platform/access/controller";
import type { KabiroServices } from "../../apps/kabiro/src/platform/server-functions/context";
import {
  type ServerResult,
  serverCall,
} from "../../apps/kabiro/src/platform/server-functions/result";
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
  await f.database
    .client`UPDATE kabiro.agent_turn SET coding_runtime_attempt_id=${f.attemptID} WHERE id=${owner.id}`;
  await f.database
    .client`UPDATE kabiro.change SET session_active_turn_id=${owner.id},session_state='starting' WHERE id=${f.changeID}`;
  await f.turns.beginDispatch(owner.id, owner.ownerToken);
  return { id: owner.id, ownerToken: owner.ownerToken };
}

test("review feedback enforces access, optimistic versioning and explicit revision dispatch", () =>
  withVisual(async (f) => {
    const controller = createVisualReviewController(f.database);
    const origin = "https://review.test";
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
      if (!result) throw new Error("Review command returned no result");
      return serverCall(Promise.resolve(result));
    };
    const outcome = z.object({ feedbackId: z.string().nullish(), turnId: z.string().nullish() });

    const created = outcome.parse(
      await native("createReviewFeedback", [
        f.changeID,
        { commandId: uid(), kind: "thread", body: "The empty state loses the form." },
      ]),
    );
    const feedbackId = fixtureValue(created.feedbackId, "created.feedbackId");
    const view = visualReviewSchema.parse(await native("getVisualReview", [f.changeID]));
    expect(view.feedback).toHaveLength(1);
    expect(view.feedback[0]?.messages[0]?.body).toBe("The empty state loses the form.");
    expect(
      (
        await f.database.client<
          { count: number }[]
        >`SELECT count(*)::int AS count FROM kabiro.agent_turn WHERE change_id=${f.changeID}`
      )[0]?.count,
    ).toBe(1);

    // Explicit dispatch admits one correction turn.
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

    // Optimistic version check blocks stale resolve after reply; membership removal blocks access.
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
  }));

test("revision batches take all open Threads, exclude notes/implemented items and retry cleanly on failure", () =>
  withVisual(async (f) => {
    const controller = createVisualReviewController(f.database);
    const admit = admitPrompt(f);
    const create = (kind: "thread" | "comment", body: string) =>
      controller.create(f.changeID, f.userID, { commandId: uid(), kind, body });
    const firstID = fixtureValue((await create("thread", "Keep the draft.")).feedbackId, "first");
    const secondID = fixtureValue(
      (await create("thread", "Show the validation error.")).feedbackId,
      "second",
    );
    const noteID = fixtureValue((await create("comment", "Just a note.")).feedbackId, "note");
    const implID = fixtureValue((await create("thread", "Await recheck.")).feedbackId, "impl");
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
    ]) {
      await expect(
        controller.dispatch(f.changeID, f.userID, { commandId: uid(), feedback: badBatch }, admit),
      ).rejects.toThrow("Open Threads changed");
    }

    const batch = [
      { id: firstID, version: 1 },
      { id: secondID, version: 1 },
    ];
    const first = await controller.dispatch(
      f.changeID,
      f.userID,
      { commandId: uid(), feedback: batch },
      admit,
    );
    expect(
      pendingReviewThreads((await controller.get(f.changeID, f.userID)).feedback),
    ).toHaveLength(0);

    // Failed turn marks threads retryable for another explicit dispatch.
    const failedTurn = await startRevisionTurn(f, first.turnId);
    await f.turns.settle(failedTurn.id, failedTurn.ownerToken, "failed", "Revision failure");
    await f.database
      .client`UPDATE kabiro.change SET session_active_turn_id=NULL,session_state='failed' WHERE id=${f.changeID}`;
    const retryable = pendingReviewThreads((await controller.get(f.changeID, f.userID)).feedback);
    expect(retryable).toHaveLength(2);
    expect(retryable[0]?.correctionState).toBe("retry");
    const second = await controller.dispatch(
      f.changeID,
      f.userID,
      { commandId: uid(), feedback: batch },
      admit,
    );
    expect(second.turnId).not.toBe(first.turnId);

    // Reopening an implemented thread makes it pending again.
    await controller.update(f.changeID, f.userID, {
      commandId: uid(),
      feedbackId: implID,
      expectedVersion: 2,
      action: "reopen",
    });
    expect(
      pendingReviewThreads((await controller.get(f.changeID, f.userID)).feedback).map((i) => i.id),
    ).toEqual([implID]);
  }));

test("annotations validate media provenance and Runtime Attempts, and media sweeps preserve stills", () =>
  withVisual(async (f) => {
    const sql = f.database.client;
    const media = createReviewMedia(f.database, memoryPrivateObjects());
    const controller = createVisualReviewController(f.database);

    // Image-free preview anchor binds to this Change's attempt and rejects foreign attempts.
    const anchor = {
      source: "preview" as const,
      attemptId: f.attemptID,
      documentId: uid(),
      selector: "#project-name",
      page: "/projects/new",
    };
    await controller.create(f.changeID, f.userID, {
      commandId: uid(),
      kind: "thread",
      body: "Make the name limit visible.",
      annotation: anchor,
    });
    expect((await controller.get(f.changeID, f.userID)).feedback[0]).toMatchObject({
      commitSha: "a".repeat(40),
      annotation: { ...anchor, representation: "unavailable" },
    });
    await expect(
      controller.create(f.changeID, f.userID, {
        commandId: uid(),
        kind: "thread",
        body: "Foreign attempt",
        annotation: { ...anchor, attemptId: uid() },
      }),
    ).rejects.toThrow("does not belong");

    // DOM reconstruction label is preserved and cannot be forged as a recording frame.
    const domImage = await media.still(
      f.changeID,
      f.userID,
      { source: "preview", attemptId: f.attemptID, representation: "dom-reconstruction" },
      sampleJpeg(),
    );
    await controller.create(f.changeID, f.userID, {
      commandId: uid(),
      kind: "comment",
      body: "DOM context.",
      annotation: {
        source: "preview",
        attemptId: f.attemptID,
        mediaId: domImage.id,
        page: "/form",
        representation: "original",
      },
    });
    expect((await controller.get(f.changeID, f.userID)).feedback[1]?.annotation).toMatchObject({
      representation: "dom-reconstruction",
    });
    await expect(
      controller.create(f.changeID, f.userID, {
        commandId: uid(),
        kind: "comment",
        body: "Wrong source.",
        annotation: { source: "recording", mediaId: domImage.id, page: "/form", timestampMs: 1000 },
      }),
    ).rejects.toThrow("source");

    // Replacing a recording sweeps old video while keeping referenced stills and supporting range reads.
    const [oldID, nextID, stillID] = [uid(), uid(), uid()];
    await sql`INSERT INTO kabiro.review_media(id,change_id,review_id,created_by,kind,commit_sha,state)
      VALUES(${oldID},${f.changeID},${f.reviewID},${f.userID},'recording',${f.commit},'intended')`;
    await sql`INSERT INTO kabiro.review_media(id,change_id,review_id,created_by,kind,commit_sha,state,source_context)
      VALUES(${stillID},${f.changeID},NULL,${f.userID},'still',${f.commit},'intended',${JSON.stringify({ source: "recording", recordingId: oldID, timestampMs: 1000 })}::jsonb)`;
    await media.publish(oldID, Buffer.from("old recording"), 2000);
    await media.publish(stillID, Buffer.from("original still"));
    await sql`INSERT INTO kabiro.review_media(id,change_id,review_id,created_by,kind,commit_sha,state)
      VALUES(${nextID},${f.changeID},${f.reviewID},${f.userID},'recording',${f.commit},'intended')`;
    await media.publish(nextID, Buffer.from("new recording"), 2500);
    await media.sweep();
    expect((await media.read(f.changeID, f.userID, oldID, null)).status).toBe(404);
    expect((await media.read(f.changeID, f.userID, stillID, null)).status).toBe(200);
    const ranged = await media.read(f.changeID, f.userID, nextID, "bytes=0-2");
    expect(ranged.status).toBe(206);
    expect(await ranged.text()).toBe("new");
  }));

test("revision feedback tools read discussions with missing-image fallback, mark implemented and fence stale replies", () =>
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
      body: "Clear the stale validation error.",
      annotation: { source: "preview", attemptId: f.attemptID, mediaId: frame.id, page: "/tasks" },
    });
    const feedbackId = fixtureValue(thread.feedbackId, "thread.feedbackId");
    const correction = await controller.dispatch(
      f.changeID,
      f.userID,
      { commandId: uid(), feedback: [{ id: feedbackId, version: 1 }] },
      admitPrompt(f),
    );
    const turn = await startRevisionTurn(f, correction.turnId);

    const listed = await controller.call(turn.id, turn.ownerToken, {
      name: "feedback_list",
      arguments: {},
    });
    const listPart = fixtureValue(listed.content[0], "listPart");
    expect(JSON.parse(listPart.type === "text" ? listPart.text : "null")).toEqual([
      { id: feedbackId, version: 1 },
    ]);

    const readCall = { name: "feedback_read", arguments: { feedbackId } };
    const withImage = await controller.call(turn.id, turn.ownerToken, readCall);
    expect(withImage.content[1]).toEqual({
      type: "image",
      mimeType: "image/jpeg",
      data: Buffer.from(jpeg).toString("base64"),
    });
    for (const key of objects.blobs.keys())
      if (key.endsWith(`/${frame.id}`)) await objects.remove(key);
    const withoutImage = await controller.call(turn.id, turn.ownerToken, readCall);
    expect(withoutImage.content[0]).toEqual(withImage.content[0]);
    expect(withoutImage.content).toContainEqual({
      type: "text",
      text: "Saved feedback image is unavailable. The complete discussion and saved source context are included; inspect the current App before claiming a fix.",
    });
    await expect(
      controller.call(turn.id, turn.ownerToken, {
        name: "feedback_read",
        arguments: { feedbackId: uid() },
      }),
    ).rejects.toThrow("not in this revision batch");

    // Agent can mark implemented (idempotently), cannot resolve, and is fenced after a human reply.
    const implCall = { name: "feedback_implemented", arguments: { feedbackId } };
    await controller.call(turn.id, turn.ownerToken, implCall);
    await controller.call(turn.id, turn.ownerToken, implCall);
    expect((await controller.get(f.changeID, f.userID)).feedback[0]).toMatchObject({
      state: "implemented",
      version: 2,
    });
    await expect(
      controller.call(turn.id, turn.ownerToken, {
        name: "feedback_resolve",
        arguments: { feedbackId },
      }),
    ).rejects.toThrow();
    await controller.update(f.changeID, f.userID, {
      commandId: uid(),
      feedbackId,
      expectedVersion: 2,
      action: "reply",
      body: "Also keep the chosen option.",
    });
    await expect(controller.call(turn.id, turn.ownerToken, implCall)).rejects.toThrow("changed");
  }));
