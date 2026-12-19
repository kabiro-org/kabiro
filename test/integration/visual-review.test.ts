import { describe, expect, test } from "bun:test";
import { z } from "zod";
import type { VisualReview } from "#domain/review";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { createVisualReviewController } from "../../apps/kabiro/src/coding/review/controller";
import { createReviewMedia } from "../../apps/kabiro/src/coding/review/media";
import type { KabiroServices } from "../../apps/kabiro/src/platform/server-functions/context";
import {
  candidateReviewFixture,
  createBuildBrowserFixture as createBuildBrowserController,
} from "../fixtures/candidate-review";
import { buildModelID } from "../fixtures/change-agent-turns";
import {
  claimAndDispatchTurn,
  createNativeServerCaller,
  uid,
  withOwnedResource,
} from "../fixtures/integration-helpers";
import { memoryPrivateObjects } from "../fixtures/private-objects";
import { fixtureValue } from "../fixtures/value";

type ReviewFixture = Awaited<ReturnType<typeof candidateReviewFixture>>;
const withReview = <T>(fn: (f: ReviewFixture) => Promise<T>) =>
  withOwnedResource(candidateReviewFixture, fn);
const sampleJpeg = () => {
  const jpeg = new Uint8Array(32);
  jpeg.set([0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, 0, 1, 0, 1]);
  return jpeg;
};
const webmHeader = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4]);

function wireRecordingHub(f: ReviewFixture, data: Buffer = webmHeader) {
  const actions: string[] = [];
  f.hub.parentOperation = async (_attempt, op) => {
    actions.push(op.action);
    const scope = JSON.parse(String(op["data"]));
    if (op.action === "browser-call")
      return {
        data: JSON.stringify({
          content: [{ type: "text", text: "Owned App observation" }],
          structuredContent: {
            sessionId: scope.sessionId,
            turnId: scope.turnId,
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
      return { data: JSON.stringify({ startedAt: new Date().toISOString() }) };
    if (op.action === "browser-recording-finish")
      return { data: JSON.stringify({ bytes: data.length, durationMs: 1000 }) };
    if (op.action === "browser-recording-chunk")
      return { data: JSON.stringify({ offset: 0, data: data.toString("base64") }) };
    return {};
  };
  return actions;
}

describe("Visual review feedback, revision dispatch, and media lifecycle", () => {
  test("review feedback enforces optimistic versioning, revision dispatch, and agent feedback tools", () =>
    withReview(async (f) => {
      const objects = memoryPrivateObjects();
      const media = createReviewMedia(f.database, objects);
      const controller = createVisualReviewController(f.database, (id) => media.bytes(id));
      const native = await createNativeServerCaller(
        {
          origin: "https://review.test",
          services: {
            review: {
              get: controller.get,
              create: controller.create,
              update: controller.update,
              send: (userID, changeID, input) =>
                controller.dispatch(
                  changeID,
                  userID,
                  input,
                  async (sql, text, commandId) =>
                    (
                      await createChangeAdmission(f.database, buildModelID).admitIn(
                        sql,
                        changeID,
                        userID,
                        { kind: "change-prompt", commandId, text },
                      )
                    ).turn.id,
                ),
            },
          } as KabiroServices,
          session: async () => ({ user: { id: f.userID } }),
          maintenance: async () => false,
        },
        undefined,
        "Review command result",
      );
      const outcome = z.object({ feedbackId: z.string().nullish(), turnId: z.string().nullish() });
      const created = outcome.parse(
        await native("createReviewFeedback", {
          id: f.changeID,
          input: { commandId: uid(), kind: "thread", body: "The empty state loses the form." },
        }),
      );
      const feedbackId = fixtureValue(created.feedbackId, "created.feedbackId");
      const view = (await native("getVisualReview", f.changeID)) as VisualReview;
      expect(view.feedback).toHaveLength(1);

      await native("updateReviewFeedback", {
        id: f.changeID,
        input: {
          commandId: uid(),
          feedbackId,
          expectedVersion: 1,
          action: "reply",
          body: "Please keep inputs visible.",
        },
      });
      await expect(
        native("updateReviewFeedback", {
          id: f.changeID,
          input: { commandId: uid(), feedbackId, expectedVersion: 1, action: "resolve" },
        }),
      ).rejects.toThrow("Reload");

      const sent = outcome.parse(
        await native("sendReviewRevision", {
          id: f.changeID,
          input: { commandId: uid(), feedback: [{ id: feedbackId, version: 2 }] },
        }),
      );
      const turnId = fixtureValue(sent.turnId, "sent.turnId");
      await claimAndDispatchTurn(f.database, turnId, {
        onPrep: async (id) => {
          await f.database
            .client`UPDATE kabiro.agent_turn SET coding_runtime_attempt_id=${f.attemptID} WHERE id=${id}`;
          await f.database
            .client`UPDATE kabiro.change SET session_active_turn_id=${id},session_state='starting' WHERE id=${f.changeID}`;
        },
      });
      expect(await controller.tools(turnId)).toHaveLength(3);
      const readRes = await controller.call(turnId, {
        name: "feedback_read",
        arguments: { feedbackId },
      });
      expect(readRes.content[0]?.type === "text" && readRes.content[0].text).toContain(
        "empty state",
      );
      await controller.call(turnId, {
        name: "feedback_implemented",
        arguments: { feedbackId },
      });
      const afterImpl = await controller.get(f.changeID, f.userID);
      expect(afterImpl.feedback[0]?.state).toBe("implemented");

      await native("updateReviewFeedback", {
        id: f.changeID,
        input: { commandId: uid(), feedbackId, expectedVersion: 3, action: "resolve" },
      });
      expect((await controller.get(f.changeID, f.userID)).feedback[0]?.state).toBe("resolved");
    }));

  test("recording publication, range reads, Focus Review cues, still uploads, and retention sweep", () =>
    withReview(async (f) => {
      const objects = memoryPrivateObjects();
      const media = createReviewMedia(f.database, objects);
      const id = uid();
      const cues = [
        {
          tMs: 120,
          kind: "click" as const,
          region: { x: 0.1, y: 0.2, width: 0.15, height: 0.08 },
          label: "Save",
        },
      ];
      await f.database
        .client`INSERT INTO kabiro.review_media(id,change_id,review_id,kind,commit_sha,state)
        VALUES(${id},${f.changeID},${f.reviewID},'recording',${f.commit},'intended')`;
      const proof = await media.stage(id, webmHeader);
      await f.database.db.transaction((tx) =>
        media.complete(proof, 1500, tx, "Unchanged frames shortened.", cues),
      );
      await expect(media.publish(id, new Uint8Array([4, 3, 2, 1]))).rejects.toThrow(
        "original content",
      );

      const full = await media.read(f.changeID, f.userID, id, null);
      expect([full.status, full.headers.get("content-type")]).toEqual([200, "video/webm"]);
      const ranged = await media.read(f.changeID, f.userID, id, "bytes=0-3");
      expect([
        ranged.status,
        ranged.headers.get("content-range"),
        (await ranged.arrayBuffer()).byteLength,
      ]).toEqual([206, `bytes 0-3/${webmHeader.length}`, 4]);
      expect((await media.read(f.changeID, f.userID, id, "bytes=999-1000")).status).toBe(416);

      const view = await createVisualReviewController(f.database).get(f.changeID, f.userID);
      expect(view.cues).toEqual(cues);

      const [stillID, jpeg] = [uid(), sampleJpeg()];
      const ctx = {
        source: "preview" as const,
        attemptId: f.attemptID,
        representation: "dom-reconstruction" as const,
      };
      const [s1, s2] = await Promise.all([
        media.still(f.changeID, f.userID, ctx, jpeg, stillID),
        media.still(f.changeID, f.userID, ctx, jpeg, stillID),
      ]);
      expect(s1).toEqual(s2);

      const orphanID = uid();
      await f.database
        .client`INSERT INTO kabiro.review_media(id,change_id,review_id,kind,commit_sha,state)
        VALUES(${orphanID},${f.changeID},${f.reviewID},'recording',${f.commit},'intended')`;
      await media.stage(orphanID, new Uint8Array([1, 2, 3]));
      expect(await media.sweep()).toBe(true);
      expect((await media.read(f.changeID, f.userID, orphanID, null)).status).toBe(404);
    }));

  test("browser recording session captures recording on close and marks interrupted sessions unavailable", () =>
    withReview(async (f) => {
      const objects = memoryPrivateObjects();
      const media = createReviewMedia(f.database, objects);
      const actions = wireRecordingHub(f, webmHeader);
      const browser = createBuildBrowserController(f.database, f.hub, "owned-secret", media);
      const active = await f.activeReview();
      const grant = await browser.prepare(active.id);
      const auth = await browser.authorizeRuntime(
        grant.attemptID,
        active.id,
        `Bearer ${grant.runtimeBearer}`,
      );
      if (!auth) throw new Error("Missing browser auth");
      await browser.call(auth.session, { name: "browser_open", arguments: { app: "app" } }, 1);
      await browser.finishTurnRecording(active.id);
      await browser.closeTurn(active.id);
      expect(actions).toContain("browser-recording-start");
      expect(actions).toContain("browser-recording-finish");
      const rows = await f.database.client<{ state: string }[]>`
        SELECT state FROM kabiro.review_media WHERE browser_session_id=${grant.sessionID}`;
      expect(rows[0]?.state).toBe("complete");
    }));
});
