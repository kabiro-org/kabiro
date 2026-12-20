import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { bindAttachmentReferencesIn } from "#db/attachment-binding";
import { ticket } from "#db/schema";
import { appendTicketAuthoringIn } from "#db/ticket-authoring";
import { attachmentIDs, attachmentMarkdown } from "#domain/conversation";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { createVisualReviewController } from "../../apps/kabiro/src/coding/review/controller";
import { createReviewMedia } from "../../apps/kabiro/src/coding/review/media";
import { createAttachmentRoutes } from "../../apps/kabiro/src/planning/attachments/routes";
import {
  assertMessageAttachmentsIn,
  createAttachmentStore,
} from "../../apps/kabiro/src/planning/attachments/store";
import { attachmentDigest } from "../../apps/kabiro/src/planning/attachments/store-context";
import { createAttachmentTools } from "../../apps/kabiro/src/planning/attachments/tools";
import type { KabiroServices } from "../../apps/kabiro/src/platform/server-functions/context";
import { requireObjectStorage } from "../../apps/kabiro/src/platform/storage/bootstrap";
import { attachmentReferenceCases, ownedBrowserJPEG } from "../fixtures/attachment-files";
import { candidateReviewFixture } from "../fixtures/candidate-review";
import { buildModelID, fixture } from "../fixtures/change-agent-turns";
import * as h from "../fixtures/integration-helpers";
import { memoryPrivateObjects } from "../fixtures/private-objects";
import { fixtureValue } from "../fixtures/value";

const { uid, sha, withEnv, withOwnedResource, seedMember, seedUser } = h;
const enc = (t: string) => new TextEncoder().encode(t);
const decodeText = async (d: Uint8Array) => ({ text: new TextDecoder().decode(d), previews: [] });
const rejects = (p: Promise<unknown> | (() => unknown), status: number) =>
  expect(typeof p === "function" ? Promise.resolve().then(p) : p).rejects.toMatchObject({ status });

test(
  "Attachment functions, publication, pinning, concurrency fencing, and sweep retries",
  () =>
    withOwnedResource(fixture, async (f) => {
      const sql = f.database.client;
      const objects = memoryPrivateObjects();
      let [failDelete, conversions, blockRead] = [false, 0, false];
      const [pStart, pDone, rStart, rDone] = [
        Promise.withResolvers<void>(),
        Promise.withResolvers<void>(),
        Promise.withResolvers<void>(),
        Promise.withResolvers<void>(),
      ];
      let gateUpload = false;
      const store = createAttachmentStore(
        f.database,
        {
          ...objects,
          async open(k, opts) {
            if (blockRead) {
              rStart.resolve();
              await rDone.promise;
            }
            return objects.open(k, opts);
          },
          async read(k) {
            if (blockRead) {
              rStart.resolve();
              await rDone.promise;
            }
            return objects.read(k);
          },
          async remove(k) {
            if (failDelete) throw new Error("Injected uncertain deletion");
            await objects.remove(k);
          },
        },
        async (data) => {
          if (gateUpload) {
            conversions++;
            pStart.resolve();
            await pDone.promise;
          }
          return decodeText(data);
        },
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
      const call = await h.createNativeServerCaller(
        {
          origin,
          services: { attachments: store } as unknown as KabiroServices,
          session: async (req) => {
            const a = req.headers.get("x-owned-actor");
            return a === other || a === f.userID ? { user: { id: a } } : null;
          },
          maintenance: async () => false,
        },
        f.userID,
        "Attachment result",
      );
      const mk = (n: string, b: Uint8Array, ex?: { draftId?: string }) =>
        h.makeAttachmentInput(f.projectID, n, b, "text/plain", ex);
      const up = (n: string, b: Uint8Array, pid = f.projectID) =>
        h.uploadAttachment(store, pid, f.userID, n, b);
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

      // 1. Server functions, PUT upload, reference corpus, cross-project & unpublished rejections.
      const bytes = enc("Native private reference");
      const input = mk("native.txt", bytes, { draftId: uid() });
      expect(await call("beginAttachment", input)).toMatchObject({
        id: input.id,
        state: "uploading",
      });
      expect(await call("beginAttachment", input)).toMatchObject({
        id: input.id,
        sha256: input.sha256,
      });
      for (const diff of [{ name: "changed.txt" }, { draftId: uid() }, { sha256: "f".repeat(64) }])
        await rejects(call("beginAttachment", { ...input, ...diff }), 409);
      await rejects(call("getAttachmentMetadata", input.id, other), 404);
      const putRes = await fixtureValue(
        await createAttachmentRoutes(store)(
          new Request(`${origin}/api/attachments/${input.id}`, { method: "PUT", body: bytes }),
          f.userID,
        ),
        "putRes",
      ).json();
      expect([putRes.state, await h.reservedAttachmentBytes(sql, f.projectID)]).toEqual([
        "ready",
        bytes.byteLength,
      ]);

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
        if (ids.length > 0)
          expect(
            (
              await sql<
                { shared: boolean }[]
              >`SELECT shared FROM kabiro.attachment WHERE id=${input.id}`
            )[0]?.shared,
            content,
          ).toBe(true);
      }
      const unpublished = await up("private.txt", bytes);
      const pending = mk("pending.txt", bytes);
      await store.begin(f.userID, pending);
      const foreign = await up("foreign.txt", bytes, otherProj);
      for (const [actor, item] of [
        [other, unpublished],
        [f.userID, pending],
        [f.userID, foreign],
      ] as const) {
        await expect(
          f.database.db.transaction((tx) =>
            appendTicketAuthoringIn(tx, {
              ticketId: f.ticketID,
              createdBy: actor,
              title: "Proof",
              description: "",
              canonicalContent: attachmentMarkdown(item),
              revision: { id: uid(), kind: "requirement", ordinal: 2 },
            }),
          ),
        ).rejects.toMatchObject({ code: "23514" });
      }
      await f.database.db.transaction((tx) =>
        assertMessageAttachmentsIn(tx, f.projectID, f.userID, attachmentMarkdown(input)),
      );
      await rejects(
        f.database.db.transaction((tx) =>
          assertMessageAttachmentsIn(tx, otherProj, f.userID, attachmentMarkdown(input)),
        ),
        409,
      );
      await bind(attachmentMarkdown(input));
      expect(await call("getAttachmentMetadata", input.id, other)).toMatchObject({
        state: "ready",
      });

      // 2. Private uploads, Build/feedback context pinning, approved requirements & file byte limit.
      const refBytes = enc("The required confirmation code is 7319.");
      const ref = mk("reference.txt", refBytes);
      await store.begin(f.userID, ref);
      await rejects(store.upload(f.userID, ref.id, new Uint8Array([1])), 409);
      expect((await store.upload(f.userID, ref.id, refBytes)).state).toBe("ready");
      expect(
        (
          await sql<
            { n: number | null }[]
          >`SELECT text_characters AS n FROM kabiro.attachment WHERE id=${ref.id}`
        )[0]?.n,
      ).toBe(refBytes.byteLength);
      await rejects(store.read(other, ref.id), 404);
      await bind(attachmentMarkdown(ref), true);
      expect(await (await store.read(other, ref.id)).text()).toContain("7319");

      const chatInput = await up("chat-reference.txt", refBytes);
      const unapprovedMd = attachmentMarkdown(await up("unapproved.txt", enc("Unapproved edit")));
      await sql`INSERT INTO kabiro.ticket_revision(id,ticket_id,kind,ordinal,canonical_content,content_digest,meta,created_by)
      VALUES(${uid()},${f.ticketID},'document',1,${unapprovedMd},${attachmentDigest(enc(unapprovedMd))},${JSON.stringify({ title: "Unapproved", description: "", inputDigest: "b".repeat(64) })}::text::jsonb,${f.userID})`;
      const adm = createChangeAdmission(f.database, buildModelID);
      const [cmdId, pText] = [uid(), `Explain the reference.\n\n${attachmentMarkdown(chatInput)}`];
      const admitted = await adm.admit(f.changeID, f.userID, {
        kind: "change-prompt",
        commandId: cmdId,
        text: pText,
      });
      const intent = await adm.intent(admitted.turn.id);
      await sql`UPDATE kabiro.ticket SET description='' WHERE id=${f.ticketID}`;
      expect(
        (
          await adm.admit(f.changeID, f.userID, {
            kind: "change-prompt",
            commandId: cmdId,
            text: pText,
          })
        ).replayed,
      ).toBe(true);
      expect((await adm.intent(admitted.turn.id)).text).toBe(intent.text);
      const owner = await h.claimAndDispatchTurn(f.database, admitted.turn.id);
      await owner.turns.settle(owner.id, "completed", "Done");
      await sql`UPDATE kabiro.change SET session_state='committed' WHERE id=${f.changeID}`;
      await withEnv({ KABIRO_ATTACHMENT_FILE_BYTES: "1" }, async () => {
        const reduced = createAttachmentStore(f.database, objects);
        expect(await (await reduced.read(other, ref.id)).text()).toContain("7319");
        await rejects(() => reduced.begin(f.userID, { ...ref, id: uid() }), 409);
      });

      await sql`DELETE FROM kabiro.project_membership WHERE project_id=${f.projectID} AND user_id=${other}`;
      await rejects(call("getAttachmentMetadata", input.id, other), 404);
      await rejects(call("beginAttachment", mk("revoked.txt", bytes), other), 404);

      // 3. Upload claim serialization, authority loss fencing, and sweep retries on delete failure.
      const fencedBytes = enc("Fenced human reference");
      const fenced = mk("fenced.txt", fencedBytes);
      const restore = () => seedMember(sql, f.projectID, f.userID);
      try {
        gateUpload = true;
        await store.begin(f.userID, fenced);
        const rejected = store.upload(f.userID, fenced.id, fencedBytes).then(
          () => null,
          (e: unknown) => e,
        );
        await pStart.promise;
        await rejects(store.upload(f.userID, fenced.id, fencedBytes), 409);
        expect(conversions).toBe(1);
        await sql`DELETE FROM kabiro.project_membership WHERE project_id=${f.projectID} AND user_id=${f.userID}`;
        pDone.resolve();
        expect(await rejected).toMatchObject({ status: 404 });
        await restore();
        gateUpload = false;
        expect((await store.upload(f.userID, fenced.id, fencedBytes)).state).toBe("ready");
        blockRead = true;
        const pendingRead = store.read(f.userID, fenced.id);
        await rStart.promise;
        await sql`DELETE FROM kabiro.project_membership WHERE project_id=${f.projectID} AND user_id=${f.userID}`;
        rDone.resolve();
        expect((await pendingRead).status).toBe(200);
        blockRead = false;
        await rejects(store.read(f.userID, fenced.id), 404);
        await restore();

        expect(await store.sweep()).toBe(false);
        await sql`UPDATE kabiro.attachment SET created_at=now()-interval '2 days' WHERE id=${fenced.id}`;
        const beforeSweep = await h.reservedAttachmentBytes(sql, f.projectID);
        failDelete = true;
        await expect(store.sweep()).rejects.toThrow("uncertain deletion");
        expect(await h.reservedAttachmentBytes(sql, f.projectID)).toBe(beforeSweep);
        failDelete = false;
        expect(await store.sweep()).toBe(true);
        expect(await h.reservedAttachmentBytes(sql, f.projectID)).toBe(
          beforeSweep - fencedBytes.byteLength,
        );
      } finally {
        pDone.resolve();
        rDone.resolve();
        await restore();
      }
    }),
  30_000,
);

test(
  "Review evidence isolation, feedback image previews, message byte limit & storage verification",
  () =>
    withOwnedResource(candidateReviewFixture, async (f) => {
      const sql = f.database.client;
      const review = createVisualReviewController(f.database);
      const adm = createChangeAdmission(f.database, buildModelID);
      const jpeg = new Uint8Array(Buffer.from(ownedBrowserJPEG, "base64"));
      const orig = memoryPrivateObjects();
      const store = createAttachmentStore(f.database, orig, async (d) =>
        d[0] === 0xff
          ? { text: "", previews: [{ name: "Image", mediaType: "image/jpeg", data: jpeg }] }
          : decodeText(d),
      );
      const tools = createAttachmentTools(f.database, f.turns, store);
      const up = (n: string, b: Uint8Array, t?: "text/plain" | "image/jpeg") =>
        h.uploadAttachment(store, f.projectID, f.userID, n, b, t);
      const comment = (kind: "comment" | "thread", body: string) =>
        review.create(f.changeID, f.userID, { commandId: uid(), kind, body });

      const [current, stale] = [
        await up("current.txt", enc("Owned exact evidence")),
        await up("stale.txt", enc("Stale")),
      ];
      const staleFb = uid();
      const staleMessages = JSON.stringify([
        {
          id: uid(),
          authorId: f.userID,
          author: "User",
          body: attachmentMarkdown(stale),
          createdAt: new Date().toISOString(),
        },
      ]);
      await sql`INSERT INTO kabiro.review_feedback(id,change_id,author_id,kind,commit_sha,messages) VALUES(${staleFb},${f.changeID},${f.userID},'comment',${sha("a")},${staleMessages}::jsonb)`;
      await comment("comment", `Evidence for ${f.commit}.\n${attachmentMarkdown(current)}`);
      const active = await f.activeReview();
      expect(
        JSON.stringify(
          await tools.call(active.id, { name: "attachment_read", arguments: { id: current.id } }),
        ),
      ).toContain("Owned exact evidence");
      await f.turns.settle(active.id, "completed", "Checked");
      await sql`UPDATE kabiro.change SET session_state='committed' WHERE id=${f.changeID}`;

      const img = await up("negative.jpg", jpeg, "image/jpeg");
      const thread = await comment("thread", `Do NOT copy.\n\n${attachmentMarkdown(img)}`);
      const view = await review.get(f.changeID, f.userID);
      const fb = [
        {
          id: fixtureValue(thread.feedbackId, "fb"),
          version: fixtureValue(
            view.feedback.find((i) => i.id === thread.feedbackId),
            "fb",
          ).version,
        },
      ];
      const corr = await review.dispatch(
        f.changeID,
        f.userID,
        { commandId: uid(), feedback: fb },
        async (tx, text, commandId) =>
          (await adm.admitIn(tx, f.changeID, f.userID, { kind: "change-prompt", commandId, text }))
            .turn.id,
      );
      const owner = await h.claimAndDispatchTurn(f.database, fixtureValue(corr.turnId, "turnId"), {
        onPrep: async (id) => {
          await sql`UPDATE kabiro.change SET session_active_turn_id=${id},session_state='starting' WHERE id=${f.changeID}`;
        },
      });
      expect(
        (
          await tools.call(owner.id, { name: "attachment_read", arguments: { id: img.id } })
        ).content.some((p) => p.type === "image" && p.data === ownedBrowserJPEG),
      ).toBe(true);
      await f.turns.settle(owner.id, "completed", "Done");
      await sql`UPDATE kabiro.change SET session_state='committed' WHERE id=${f.changeID}`;

      const [f1, f2] = await Promise.all(
        ["a.txt", "b.txt"].map(async (n) => attachmentMarkdown(await up(n, enc("AB")))),
      );
      await withEnv({ KABIRO_ATTACHMENT_MESSAGE_BYTES: "3" }, () =>
        rejects(comment("thread", `${f1}\n\n${f2}`), 409),
      );

      const seedMedia = async () => {
        const id = uid();
        await sql`INSERT INTO kabiro.review_media(id,change_id,review_id,kind,commit_sha,state) VALUES(${id},${f.changeID},${f.reviewID},'recording',${f.commit},'intended')`;
        return id;
      };
      const [recID, data] = [await seedMedia(), enc("Retained video bytes")];
      await createReviewMedia(f.database, orig).publish(recID, data, 500);
      const repl = memoryPrivateObjects();
      await expect(requireObjectStorage(f.database, repl)).rejects.toThrow("missing or changed");
      for (const [k, b] of orig.blobs) await repl.put(k, b, "text/plain");
      await requireObjectStorage(f.database, repl);
      expect(await createReviewMedia(f.database, repl).bytes(recID)).toEqual(data);

      const media = createReviewMedia(f.database, repl);
      const stageID = await seedMedia();
      await media.stage(stageID, new Uint8Array([1, 2, 3]));
      await expect(media.stage(stageID, new Uint8Array([3, 2, 1]))).rejects.toThrow(
        "immutable content",
      );
    }),
  30_000,
);
