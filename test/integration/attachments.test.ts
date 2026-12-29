import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { bindAttachmentReferencesIn } from "#db/attachment-binding";
import { ticket } from "#db/schema";
import { insertInitialTicketIn } from "#db/ticket-authoring";
import { attachmentIDs, attachmentMarkdown } from "#domain/conversation";
import { activeRuns } from "../../apps/kabiro/src/agents/active-runs";
import {
  prepareBuildRun,
  prepareBuildRunIn,
  prepareReviewRun,
} from "../../apps/kabiro/src/agents/agent/prepare-run";
import { createModelsController } from "../../apps/kabiro/src/agents/models/api";
import { createVisualReviewController } from "../../apps/kabiro/src/coding/review/controller";
import { createReviewMedia } from "../../apps/kabiro/src/coding/review/media";
import { createAttachmentRoutes } from "../../apps/kabiro/src/planning/attachments/routes";
import {
  assertMessageAttachmentsIn,
  createAttachmentStore,
} from "../../apps/kabiro/src/planning/attachments/store";
import { createAttachmentTools } from "../../apps/kabiro/src/planning/attachments/tools";
import { attachmentReferenceCases, ownedBrowserJPEG } from "../fixtures/attachment-files";
import * as h from "../fixtures/integration-helpers";
import { memoryPrivateObjects } from "../fixtures/private-objects";
import { fixtureValue } from "../fixtures/value";

const { uid, withEnv, withTestDb, seedMember, seedTicketWorkspace, seedUser } = h;
const buildModelID = process.env["KABIRO_AGENT_MODEL_ID"] ?? "kabiro-coding-model";
const enc = (t: string) => new TextEncoder().encode(t);
const decodeText = async (d: Uint8Array) => ({ text: new TextDecoder().decode(d), previews: [] });
const rejects = (p: Promise<unknown> | (() => unknown), status: number) =>
  expect(typeof p === "function" ? Promise.resolve().then(p) : p).rejects.toMatchObject({ status });

test(
  "Attachment functions, publication, cross-project isolation, pinning, revocation, and sweep",
  () =>
    withTestDb(async (database) => {
      const f = await seedTicketWorkspace(database);
      const sql = database.client;
      const objects = memoryPrivateObjects();
      let failDelete = false;
      const store = createAttachmentStore(
        f.database,
        {
          ...objects,
          async remove(k) {
            if (failDelete) throw new Error("Injected uncertain deletion");
            await objects.remove(k);
          },
        },
        decodeText,
      );
      const other = await seedUser(sql, { name: "Other reader", email: `${uid()}@att.test` });
      await seedMember(sql, f.projectID, other, {
        role: "product-contributor",
        updatedBy: f.userID,
      });
      const otherProj = (
        await h.seedProjectGraph(sql, {
          existingUserId: f.userID,
          projectName: "Other project",
          membership: { role: "developer", manageProject: false },
        })
      ).projectId;
      const origin = "https://owned-attachments.test";
      const up = (
        name: string,
        b: Uint8Array,
        projectId = f.projectID,
        mediaType: "text/plain" | "image/jpeg" = "text/plain",
      ) => store.create(f.userID, { projectId, name, mediaType }, b);
      const reserved = async () =>
        Number(
          (
            await sql`SELECT COALESCE(sum(byte_length),0)::float8 AS u FROM kabiro.attachment WHERE project_id=${f.projectID}`
          )[0]?.["u"] ?? 0,
        );
      const bind = (content: string, updateDesc = false) =>
        f.database.db.transaction(async (tx) => {
          await bindAttachmentReferencesIn(tx, {
            projectId: f.projectID,
            actorId: f.userID,
            content,
            shared: true,
          });
          if (updateDesc)
            await tx.update(ticket).set({ description: content }).where(eq(ticket.id, f.ticketID));
        });

      // Single-step POST upload, reference corpus, unpublished/foreign rejections.
      const bytes = enc("Native private reference");
      const postRes = await fixtureValue(
        await createAttachmentRoutes(store)(
          new Request(`${origin}/api/attachments`, {
            method: "POST",
            headers: {
              "content-type": "text/plain",
              "x-kabiro-project-id": f.projectID,
              "x-kabiro-file-name": encodeURIComponent("native.txt"),
            },
            body: bytes,
          }),
          f.userID,
        ),
        "postRes",
      );
      expect(postRes.status).toBe(201);
      const input = (await postRes.json()) as Awaited<ReturnType<typeof up>>;
      expect([input.bytes, await reserved()]).toEqual([bytes.byteLength, bytes.byteLength]);
      await rejects(store.read(other, input.id), 404);

      for (const { content, ids } of attachmentReferenceCases(input.id)) {
        expect(attachmentIDs(content)).toEqual(ids);
        await f.database.db.transaction((tx) =>
          bindAttachmentReferencesIn(tx, {
            projectId: f.projectID,
            actorId: f.userID,
            content,
            shared: ids.length > 0,
          }),
        );
      }
      const unpublished = await up("private.txt", bytes);
      const foreign = await up("foreign.txt", bytes, otherProj);
      for (const [actor, item] of [
        [other, unpublished],
        [f.userID, foreign],
      ] as const) {
        await expect(
          f.database.db.transaction((tx) =>
            insertInitialTicketIn(tx, {
              id: uid(),
              projectId: f.projectID,
              title: "Proof",
              description: "",
              currentContent: attachmentMarkdown(item),
              state: "ready",
              createdBy: actor,
            }),
          ),
        ).rejects.toMatchObject({ code: "conflict", status: 409 });
      }
      await rejects(
        f.database.db.transaction((tx) =>
          assertMessageAttachmentsIn(tx, otherProj, f.userID, attachmentMarkdown(input)),
        ),
        409,
      );
      await bind(attachmentMarkdown(input));
      expect(await (await store.read(other, input.id)).text()).toContain(
        "Native private reference",
      );

      // Private read gating, byte limit, membership revocation, and sweep retries.
      const refBytes = enc("The required confirmation code is 7319.");
      const ref = await up("reference.txt", refBytes);
      await rejects(store.read(other, ref.id), 404);
      await bind(attachmentMarkdown(ref), true);
      expect(await (await store.read(other, ref.id)).text()).toContain("7319");

      await withEnv({ KABIRO_ATTACHMENT_FILE_BYTES: "1" }, async () => {
        const reduced = createAttachmentStore(f.database, objects);
        expect(await (await reduced.read(other, ref.id)).text()).toContain("7319");
        await rejects(
          () =>
            reduced.create(
              f.userID,
              { projectId: f.projectID, name: "big.txt", mediaType: "text/plain" },
              refBytes,
            ),
          409,
        );
      });
      await sql`DELETE FROM kabiro.project_membership WHERE project_id=${f.projectID} AND user_id=${other}`;
      await rejects(store.read(other, input.id), 404);

      await sql`UPDATE kabiro.attachment SET created_at=now()-interval '2 days' WHERE id=${unpublished.id}`;
      const beforeSweep = await reserved();
      failDelete = true;
      await expect(store.sweep()).rejects.toThrow("uncertain deletion");
      expect(await reserved()).toBe(beforeSweep);
      failDelete = false;
      expect(await store.sweep()).toBe(true);
      expect(await reserved()).toBe(beforeSweep - bytes.byteLength);
    }),
  30_000,
);

test(
  "Review evidence isolation, feedback image previews, message byte limit & storage verification",
  () =>
    withTestDb(async (database) => {
      const f = await seedTicketWorkspace(database, {
        repositoryUrl: "https://owned-build.kabiro.invalid/owned/review.git",
      });
      const sql = database.client;
      await prepareBuildRun(
        database,
        f.changeID,
        f.userID,
        { kind: "change-start" },
        { model: (tx, ctx) => createModelsController(database).resolveRole("build", tx, ctx) },
      );
      const [commit, reviewID] = [h.sha("d"), uid()];
      await sql`UPDATE kabiro.ticket SET head_sha=${commit}, delivery_state='verifying', coding_admission=NULL, updated_at=now() WHERE id=${f.changeID}`;
      await sql`INSERT INTO kabiro.verification(id,ticket_id,commit_sha,action_run_id,created_by,completed_at,review_id,review_state) VALUES(${uid()},${f.changeID},${commit},1,${f.userID},now(),${reviewID},'pending')`;
      const review = createVisualReviewController(database);
      const jpeg = new Uint8Array(Buffer.from(ownedBrowserJPEG, "base64"));
      const orig = memoryPrivateObjects();
      const store = createAttachmentStore(database, orig, async (d) =>
        d[0] === 0xff
          ? { text: "", previews: [{ name: "Image", mediaType: "image/jpeg", data: jpeg }] }
          : decodeText(d),
      );
      const tools = createAttachmentTools(database, store);
      const up = (
        name: string,
        b: Uint8Array,
        mediaType: "text/plain" | "image/jpeg" = "text/plain",
      ) => store.create(f.userID, { projectId: f.projectID, name, mediaType }, b);
      const postFeedback = (body: string) => review.create(f.changeID, f.userID, { body });

      try {
        const current = await up("current.txt", enc("Owned exact evidence"));
        await postFeedback(`Evidence for ${commit}.\n${attachmentMarkdown(current)}`);
        const preparedReview = await prepareReviewRun(
          database,
          f.changeID,
          reviewID,
          f.userID,
          async () => ({ modelId: buildModelID }),
        );
        preparedReview.run.attemptId = f.attemptID;
        activeRuns.start(preparedReview.run);
        await sql`UPDATE kabiro.ticket SET opencode_session_id=${preparedReview.intent.sessionID}, delivery_state='reviewing', updated_at=now() WHERE id=${f.changeID}`;
        await sql`UPDATE kabiro.verification SET review_state='running', updated_at=now() WHERE review_id=${reviewID}`;
        try {
          expect(
            JSON.stringify(
              await tools.call(preparedReview.run.id, {
                name: "attachment_read",
                arguments: { id: current.id },
              }),
            ),
          ).toContain("Owned exact evidence");
        } finally {
          activeRuns.finish(preparedReview.run.id);
        }
        await sql`UPDATE kabiro.ticket SET delivery_state='ready', coding_admission=NULL WHERE id=${f.ticketID}`;

        const img = await up("negative.jpg", jpeg, "image/jpeg");
        const thread = await postFeedback(`Do NOT copy.\n\n${attachmentMarkdown(img)}`);
        const fb = [{ id: fixtureValue(thread.feedbackId, "fb") }];
        const corr = await review.dispatch(
          f.changeID,
          f.userID,
          { feedback: fb },
          async (tx, text, commandId) => {
            const prepared = await prepareBuildRunIn(
              database,
              tx,
              f.changeID,
              f.userID,
              { kind: "change-prompt", commandId, text },
              {
                model: (tx, ctx) => createModelsController(database).resolveRole("build", tx, ctx),
              },
            );
            activeRuns.start(prepared.run);
            return prepared.run.id;
          },
        );
        const turnId = fixtureValue(corr.turnId, "turnId");
        try {
          expect(
            (
              await tools.call(turnId, { name: "attachment_read", arguments: { id: img.id } })
            ).content.some((p) => p.type === "image" && p.data === ownedBrowserJPEG),
          ).toBe(true);
        } finally {
          activeRuns.finish(turnId);
        }

        const [f1, f2] = await Promise.all(
          ["a.txt", "b.txt"].map(async (n) => attachmentMarkdown(await up(n, enc("AB")))),
        );
        await withEnv({ KABIRO_ATTACHMENT_MESSAGE_BYTES: "3" }, () =>
          rejects(postFeedback(`${f1}\n\n${f2}`), 409),
        );

        const recID = uid();
        await sql`INSERT INTO kabiro.review_media(id,ticket_id,review_id,kind,commit_sha,state) VALUES(${recID},${f.ticketID},${reviewID},'recording',${commit},'intended')`;
        const reviewMedia = createReviewMedia(database, orig);
        const proof = await reviewMedia.stage(recID, enc("Retained video bytes"));
        await database.db.transaction((tx) => reviewMedia.complete(proof, 500, tx));
      } finally {
        activeRuns.clearProject(f.projectID);
      }
    }),
  30_000,
);
