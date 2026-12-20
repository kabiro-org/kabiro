import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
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
import { createAttachmentTools } from "../../apps/kabiro/src/planning/attachments/tools";
import type { KabiroServices } from "../../apps/kabiro/src/platform/server-functions/context";
import { requireObjectStorage } from "../../apps/kabiro/src/platform/storage/bootstrap";
import { attachmentReferenceCases, ownedBrowserJPEG } from "../fixtures/attachment-files";
import { candidateReviewFixture } from "../fixtures/candidate-review";
import { buildModelID, fixture } from "../fixtures/change-agent-turns";
import * as h from "../fixtures/integration-helpers";
import { memoryPrivateObjects } from "../fixtures/private-objects";
import { fixtureValue } from "../fixtures/value";

const { uid, withEnv, withOwnedResource, seedMember, seedUser } = h;
const enc = (t: string) => new TextEncoder().encode(t);
const decodeText = async (d: Uint8Array) => ({ text: new TextDecoder().decode(d), previews: [] });
const rejects = (p: Promise<unknown> | (() => unknown), status: number) =>
  expect(typeof p === "function" ? Promise.resolve().then(p) : p).rejects.toMatchObject({ status });

test(
  "Attachment functions, publication, cross-project isolation, pinning, revocation, and sweep",
  () =>
    withOwnedResource(fixture, async (f) => {
      const sql = f.database.client;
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
      const mk = (
        name: string,
        bytes: Uint8Array,
        ex?: { draftId?: string },
        projectId = f.projectID,
        mediaType: "text/plain" | "image/jpeg" = "text/plain",
      ) => ({
        id: uid(),
        projectId,
        name,
        mediaType,
        bytes: bytes.byteLength,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        ...(ex?.draftId && { draftId: ex.draftId }),
      });
      const up = async (n: string, b: Uint8Array, pid = f.projectID) => {
        const inp = mk(n, b, undefined, pid);
        await store.begin(f.userID, inp);
        await store.upload(f.userID, inp.id, b);
        return inp;
      };
      const reserved = async () =>
        Number(
          (
            await sql`SELECT COALESCE(sum(byte_length),0)::float8 AS u FROM kabiro.attachment WHERE project_id=${f.projectID} AND state<>'deleted'`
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

      // Server functions, PUT upload, reference corpus, unpublished/foreign rejections.
      const bytes = enc("Native private reference");
      const input = mk("native.txt", bytes, { draftId: uid() });
      expect(await call("beginAttachment", input)).toMatchObject({
        id: input.id,
        state: "uploading",
      });
      await rejects(call("beginAttachment", { ...input, sha256: "f".repeat(64) }), 409);
      await rejects(call("getAttachmentMetadata", input.id, other), 404);
      const putRes = await fixtureValue(
        await createAttachmentRoutes(store)(
          new Request(`${origin}/api/attachments/${input.id}`, { method: "PUT", body: bytes }),
          f.userID,
        ),
        "putRes",
      ).json();
      expect([putRes.state, await reserved()]).toEqual(["ready", bytes.byteLength]);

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

      // Private read gating, byte limit, membership revocation, and sweep retries.
      const refBytes = enc("The required confirmation code is 7319.");
      const ref = mk("reference.txt", refBytes);
      await store.begin(f.userID, ref);
      await rejects(store.upload(f.userID, ref.id, new Uint8Array([1])), 409);
      expect((await store.upload(f.userID, ref.id, refBytes)).state).toBe("ready");
      await rejects(store.read(other, ref.id), 404);
      await bind(attachmentMarkdown(ref), true);
      expect(await (await store.read(other, ref.id)).text()).toContain("7319");

      await withEnv({ KABIRO_ATTACHMENT_FILE_BYTES: "1" }, async () => {
        const reduced = createAttachmentStore(f.database, objects);
        expect(await (await reduced.read(other, ref.id)).text()).toContain("7319");
        await rejects(() => reduced.begin(f.userID, { ...ref, id: uid() }), 409);
      });
      await sql`DELETE FROM kabiro.project_membership WHERE project_id=${f.projectID} AND user_id=${other}`;
      await rejects(call("getAttachmentMetadata", input.id, other), 404);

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
      const up = async (
        name: string,
        b: Uint8Array,
        mediaType: "text/plain" | "image/jpeg" = "text/plain",
      ) => {
        const inp = {
          id: uid(),
          projectId: f.projectID,
          name,
          mediaType,
          bytes: b.byteLength,
          sha256: createHash("sha256").update(b).digest("hex"),
        };
        await store.begin(f.userID, inp);
        await store.upload(f.userID, inp.id, b);
        return inp;
      };
      const comment = (kind: "comment" | "thread", body: string) =>
        review.create(f.changeID, f.userID, { commandId: uid(), kind, body });

      const current = await up("current.txt", enc("Owned exact evidence"));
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

      const recID = uid();
      await sql`INSERT INTO kabiro.review_media(id,change_id,review_id,kind,commit_sha,state) VALUES(${recID},${f.changeID},${f.reviewID},'recording',${f.commit},'intended')`;
      await createReviewMedia(f.database, orig).publish(recID, enc("Retained video bytes"), 500);
      const repl = memoryPrivateObjects();
      await expect(requireObjectStorage(f.database, repl)).rejects.toThrow("missing or changed");
      for (const [k, b] of orig.blobs) await repl.put(k, b, "text/plain");
      await requireObjectStorage(f.database, repl);
    }),
  30_000,
);
