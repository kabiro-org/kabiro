import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { bindAttachmentReferencesIn } from "#db/attachment-binding";
import { ticket } from "#db/schema";
import { appendTicketAuthoringIn } from "#db/ticket-authoring";
import { attachmentIDs, attachmentMarkdown } from "#domain/conversation";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import type { AgentTurnRecord } from "../../apps/kabiro/src/agents/agent/turn-record";
import type { createAgentTurnStore } from "../../apps/kabiro/src/agents/turn-authority/api";
import { createVisualReviewController } from "../../apps/kabiro/src/coding/review/controller";
import { createReviewMedia } from "../../apps/kabiro/src/coding/review/media";
import { createAttachmentRoutes } from "../../apps/kabiro/src/planning/attachments/routes";
import {
  assertMessageAttachmentsIn,
  attachmentContextIn,
  createAttachmentStore,
  freezeAttachmentContextIn,
  freezeFeedbackAttachmentsIn,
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
type Fixture = Awaited<ReturnType<typeof fixture>>;
type ReviewFixture = Awaited<ReturnType<typeof candidateReviewFixture>>;
type TurnRef = { id: string };
type Store = ReturnType<typeof createAttachmentStore>;
type Tools = ReturnType<typeof createAttachmentTools>;
type Turns = ReturnType<typeof createAgentTurnStore>;

const must = <T>(v: T | undefined, label = "fixture") => fixtureValue(v, label);
const enc = (t: string) => new TextEncoder().encode(t);
const J = JSON.stringify;
const emptyExt = async () => ({ text: "", previews: [] });
const decodeText = async (d: Uint8Array) => ({ text: new TextDecoder().decode(d), previews: [] });
const rejects = (p: Promise<unknown>, status: number) =>
  expect(p).rejects.toMatchObject({ status });
const readTxt = async (s: Store, u: string, id: string) => (await s.read(u, id)).text();
const mkStore = (db: Fixture["database"], ext = decodeText) =>
  createAttachmentStore(db, memoryPrivateObjects(), ext);
const tool = (tools: Tools, t: TurnRef, name: "attachment_read" | "attachment_list", id?: string) =>
  tools.call(t.id, { name, arguments: id ? { id } : {} });

function makeCtx<F extends Fixture>(f: F) {
  const sql = f.database.client;
  const review = createVisualReviewController(f.database);
  const adm = createChangeAdmission(f.database, buildModelID);
  const [projectId, actorId] = [f.projectID, f.userID];
  return {
    sql,
    review,
    adm,
    mk: (n: string, b: Uint8Array, t?: "text/plain" | "image/jpeg", ex?: { draftId?: string }) =>
      h.makeAttachmentInput(projectId, n, b, t, ex),
    up: (s: Store, n: string, b: Uint8Array, t?: "text/plain" | "image/jpeg") =>
      h.uploadAttachment(s, projectId, actorId, n, b, t),
    used: () => h.reservedAttachmentBytes(sql, projectId),
    revoke: (u: string) =>
      sql`DELETE FROM kabiro.project_membership WHERE project_id=${projectId} AND user_id=${u}`,
    age: (ids: string[]) =>
      sql`UPDATE kabiro.attachment SET created_at=now()-interval '2 days' WHERE id IN ${sql(ids)}`,
    bind: (content: string, updateDesc = false) =>
      f.database.db.transaction(async (tx) => {
        await bindAttachmentReferencesIn(tx, {
          projectId,
          actorId,
          kind: "ticket",
          referenceId: f.ticketID,
          content,
          shared: true,
        });
        if (updateDesc)
          await tx.update(ticket).set({ description: content }).where(eq(ticket.id, f.ticketID));
      }),
    addContributor: async (name: string) => {
      const id = await seedUser(sql, { name, email: `${uid()}@owned-attachment.test` });
      await seedMember(sql, projectId, id, { role: "product-contributor", updatedBy: actorId });
      return id;
    },
    prompt: (text: string, commandId = uid()) =>
      adm.admit(f.changeID, actorId, { kind: "change-prompt", commandId, text }),
    comment: (kind: "comment" | "thread", body?: string) =>
      review.create(f.changeID, actorId, { commandId: uid(), kind, body }),
    claim: (turnId: string, onPrep?: (id: string) => Promise<void>) =>
      h.claimAndDispatchTurn(f.database, turnId, { onPrep }),
    settle: async (turns: Turns, t: TurnRef, msg: string, commit = false) => {
      await turns.settle(t.id, "completed", msg);
      if (commit)
        await sql`UPDATE kabiro.change SET session_state='committed' WHERE id=${f.changeID}`;
    },
  };
}

const seedMedia = async (f: ReviewFixture) => {
  const id = uid();
  await f.database
    .client`INSERT INTO kabiro.review_media(id,change_id,review_id,kind,commit_sha,state) VALUES(${id},${f.changeID},${f.reviewID},'recording',${f.commit},'intended')`;
  return id;
};

type Ctx<F extends Fixture> = ReturnType<typeof makeCtx<F>>;
const fTest = (name: string, fn: (f: Fixture, x: Ctx<Fixture>) => Promise<void>) =>
  test(name, () => withOwnedResource(fixture, (f) => fn(f, makeCtx(f))), 30_000);
const rTest = (name: string, fn: (f: ReviewFixture, x: Ctx<ReviewFixture>) => Promise<void>) =>
  test(name, () => withOwnedResource(candidateReviewFixture, (f) => fn(f, makeCtx(f))), 30_000);

fTest(
  "Attachment functions, reference parsing, publication & cross-Project authority",
  async (f, x) => {
    const [store, origin] = [mkStore(f.database), "https://owned-attachments.test"];
    const other = await x.addContributor("Other attachment reader");
    const otherProj = (
      await h.seedProjectGraph(x.sql, {
        existingUserId: f.userID,
        projectName: "Other attachment project",
        membership: { role: "developer", manageProject: false },
      })
    ).projectId;
    const session = async (req: Request) => {
      const a = req.headers.get("x-owned-actor");
      return a === other || a === f.userID ? { user: { id: a } } : null;
    };
    const call = await h.createNativeServerCaller(
      {
        origin,
        services: { attachments: store } as unknown as KabiroServices,
        session,
        maintenance: async () => false,
      },
      f.userID,
      "Owned Attachment function result",
    );
    const bytes = enc("Native private reference");
    const input = x.mk("native.txt", bytes, "text/plain", { draftId: uid() });
    expect(await call("beginAttachment", [input])).toMatchObject({
      id: input.id,
      state: "uploading",
    });
    expect(await call("beginAttachment", [input])).toMatchObject({
      id: input.id,
      sha256: input.sha256,
    });
    for (const diff of [{ name: "changed.txt" }, { draftId: uid() }, { sha256: "f".repeat(64) }])
      await rejects(call("beginAttachment", [{ ...input, ...diff }]), 409);
    await rejects(call("getAttachmentMetadata", [input.id], other), 404);
    const putRes = await must(
      await createAttachmentRoutes(store)(
        new Request(`${origin}/api/attachments/${input.id}`, { method: "PUT", body: bytes }),
        f.userID,
      ),
    ).json();
    expect(putRes).toMatchObject({ id: input.id, state: "ready" });
    expect(await x.used()).toBe(bytes.byteLength * 2);

    // Reference parser corpus & cross-project / unauthorized / unpublished rejections
    for (const { content, ids } of attachmentReferenceCases(input.id)) {
      const target = uid();
      expect(attachmentIDs(content)).toEqual(ids);
      await f.database.db.transaction((tx) =>
        bindAttachmentReferencesIn(tx, {
          projectId: f.projectID,
          actorId: f.userID,
          kind: "ticket",
          referenceId: target,
          content,
          shared: ids.length > 0,
        }),
      );
      if (ids.length > 0) {
        const rows = await x.sql<{ shared: boolean }[]>`
          SELECT shared FROM kabiro.attachment WHERE id=${input.id}`;
        expect(rows[0]?.shared, content).toBe(true);
      }
    }
    const unpublished = await h.uploadAttachment(
      store,
      f.projectID,
      f.userID,
      "private.txt",
      bytes,
    );
    const pending = x.mk("pending.txt", bytes);
    await store.begin(f.userID, pending);
    const foreign = await h.uploadAttachment(store, otherProj, f.userID, "foreign.txt", bytes);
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
            title: "Attachment proof",
            description: "",
            canonicalContent: attachmentMarkdown(item),
            requirement: { id: uid(), ordinal: 2 },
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
    await x.bind(attachmentMarkdown(input));
    expect(await call("getAttachmentMetadata", [input.id], other)).toMatchObject({
      state: "ready",
    });
    await x.revoke(other);
    await rejects(call("getAttachmentMetadata", [input.id], other), 404);
    await rejects(call("beginAttachment", [x.mk("revoked.txt", bytes)], other), 404);
  },
);

fTest(
  "private uploads, Build/feedback context pinning, approved requirements & limits",
  async (o, x) => {
    const [bytes, objects] = [
      enc("The required confirmation code is 7319."),
      memoryPrivateObjects(),
    ];
    const store = createAttachmentStore(o.database, objects, decodeText);
    const other = await x.addContributor("Other contributor");
    const input = x.mk("reference.txt", bytes);
    await store.begin(o.userID, input);
    await rejects(store.upload(o.userID, input.id, new Uint8Array([1])), 409);
    expect((await store.upload(o.userID, input.id, bytes)).state).toBe("ready");
    const [persisted] = await x.sql<{ textCharacters: number | null }[]>`
    SELECT text_characters AS "textCharacters" FROM kabiro.attachment WHERE id=${input.id}`;
    expect(persisted?.textCharacters).toBe(bytes.byteLength);

    await rejects(store.read(other, input.id), 404);
    await x.bind(attachmentMarkdown(input), true);
    expect(await readTxt(store, other, input.id)).toContain("7319");
    const chatInput = await x.up(store, "chat-reference.txt", bytes);
    const unapproved = await x.up(store, "unapproved.txt", enc("Unapproved edit"));
    const unapprovedMd = attachmentMarkdown(unapproved);
    await x.sql`INSERT INTO kabiro.ticket_revision(id,ticket_id,kind,ordinal,canonical_content,content_digest,meta,created_by)
    VALUES(${uid()},${o.ticketID},'document',1,${unapprovedMd},${attachmentDigest(enc(unapprovedMd))},${J({ title: "Unapproved", description: "", inputDigest: "b".repeat(64) })}::text::jsonb,${o.userID})`;

    const [cmdId, pText] = [uid(), `Explain the reference.\n\n${attachmentMarkdown(chatInput)}`];
    const admitted = await x.prompt(pText, cmdId);
    const ctx = await o.database.db.transaction((tx) => attachmentContextIn(tx, admitted.turn.id));
    for (const s of [input.sha256, input.id, chatInput.id]) expect(ctx).toContain(s);
    expect(ctx).not.toContain(unapproved.id);
    const intent = await x.adm.intent(admitted.turn.id);
    expect(intent.text).toContain("attachment_read");
    await x.sql`UPDATE kabiro.ticket SET description='' WHERE id=${o.ticketID}`;
    expect((await x.prompt(pText, cmdId)).replayed).toBe(true);
    expect((await x.adm.intent(admitted.turn.id)).text).toBe(intent.text);

    // Feedback context pinning is write-once per turn
    await o.database.db.transaction(async (tx) => {
      await freezeFeedbackAttachmentsIn(tx, admitted.turn.id, o.projectID, o.userID, [
        { body: attachmentMarkdown(chatInput) },
      ]);
      await freezeFeedbackAttachmentsIn(tx, admitted.turn.id, o.projectID, o.userID, [
        { body: attachmentMarkdown(unapproved) },
      ]);
    });
    const [fbRow] = await x.sql<{ fb: string }[]>`
    SELECT meta->'attachmentContexts'->>'feedback' AS fb FROM kabiro.agent_turn WHERE id=${admitted.turn.id}`;
    expect(fbRow?.fb).toContain(chatInput.id);
    expect(fbRow?.fb).not.toContain(unapproved.id);

    const owner = await x.claim(admitted.turn.id);
    await x.settle(owner.turns, owner, "Owned reference inspection", true);
    const followup = await x.prompt("Continue with the same reference.");
    expect(
      await o.database.db.transaction((tx) => attachmentContextIn(tx, followup.turn.id)),
    ).toContain(chatInput.id);
    await withEnv({ KABIRO_ATTACHMENT_FILE_BYTES: "1" }, async () => {
      const reduced = createAttachmentStore(o.database, objects);
      expect(await readTxt(reduced, other, input.id)).toContain("7319");
      await rejects(reduced.begin(o.userID, { ...input, id: uid() }), 409);
    });
  },
);

fTest(
  "upload claims serialize, authority loss fences writes/reads & sweep retries uncertain deletes",
  async (f, x) => {
    const objects = memoryPrivateObjects();
    let failDelete = false;
    let conversions = 0;
    let blockRead = false;
    const [pStart, pDone, rStart, rDone] = [
      Promise.withResolvers<void>(),
      Promise.withResolvers<void>(),
      Promise.withResolvers<void>(),
      Promise.withResolvers<void>(),
    ];
    const store = createAttachmentStore(
      f.database,
      {
        ...objects,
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
        conversions++;
        pStart.resolve();
        await pDone.promise;
        return decodeText(data);
      },
    );
    const bytes = enc("Fenced human reference");
    const input = x.mk("reference.txt", bytes);
    const restore = () => seedMember(x.sql, f.projectID, f.userID);
    try {
      await store.begin(f.userID, input);
      const rejected = store.upload(f.userID, input.id, bytes).then(
        () => null,
        (e: unknown) => e,
      );
      await pStart.promise;
      await rejects(store.upload(f.userID, input.id, bytes), 409);
      expect(conversions).toBe(1);
      await x.revoke(f.userID);
      pDone.resolve();
      expect(await rejected).toMatchObject({ status: 404 });
      expect(objects.blobs.size).toBe(0);
      await restore();
      expect((await store.upload(f.userID, input.id, bytes)).state).toBe("ready");
      blockRead = true;
      const pendingRead = store.read(f.userID, input.id);
      await rStart.promise;
      await x.revoke(f.userID);
      rDone.resolve();
      expect((await pendingRead).status).toBe(200);
      blockRead = false;
      await rejects(store.read(f.userID, input.id), 404);
      await restore();

      // Sweep returns false when nothing is eligible, retains on delete failure, and cleans up on retry
      expect(await store.sweep()).toBe(false);
      await x.age([input.id]);
      failDelete = true;
      await expect(store.sweep()).rejects.toThrow("uncertain deletion");
      expect(await x.used()).toBe(bytes.byteLength * 2);
      failDelete = false;
      expect(await store.sweep()).toBe(true);
      expect(await x.used()).toBe(0);
    } finally {
      pDone.resolve();
      rDone.resolve();
      await restore();
    }
  },
);

rTest(
  "Review evidence isolation, feedback image previews, message byte limit & storage verification",
  async (f, x) => {
    const jpeg = new Uint8Array(Buffer.from(ownedBrowserJPEG, "base64"));
    const neg = "Do NOT copy this negative example.";
    const orig = memoryPrivateObjects();
    const store = createAttachmentStore(f.database, orig, async (d) =>
      d[0] === 0xff
        ? { text: "", previews: [{ name: "Image", mediaType: "image/jpeg", data: jpeg }] }
        : decodeText(d),
    );
    const tools = createAttachmentTools(f.database, f.turns, store);
    const current = await x.up(store, "current.txt", enc("Owned exact evidence"));
    const stale = await x.up(store, "stale.txt", enc("Stale evidence"));
    const staleFeedbackId = uid();
    await x.sql`INSERT INTO kabiro.review_feedback(id,change_id,author_id,kind,commit_sha)
    VALUES(${staleFeedbackId},${f.changeID},${f.userID},'comment',${sha("a")})`;
    await x.sql`INSERT INTO kabiro.review_feedback_message(id,feedback_id,author_id,body)
    VALUES(${uid()},${staleFeedbackId},${f.userID},${attachmentMarkdown(stale)})`;
    await x.comment("comment", `Evidence for ${f.commit}.\n${attachmentMarkdown(current)}`);
    const active = await f.activeReview();
    const intent = (await x.adm.intent(active.id)).text;
    expect(intent).toContain(current.id);
    expect(intent).not.toContain(stale.id);
    expect(J(await tool(tools, active, "attachment_read", current.id))).toContain(
      "Owned exact evidence",
    );
    await rejects(tool(tools, active, "attachment_read", stale.id), 404);
    await x.settle(f.turns, active, "Evidence checked", true);

    // Feedback image reaches correction turn and per-message attachment limit is enforced
    const img = await x.up(store, "negative.jpg", jpeg, "image/jpeg");
    const thread = await x.comment("thread", `${neg}\n\n${attachmentMarkdown(img)}`);
    const view = await x.review.get(f.changeID, f.userID);
    const fb = [
      {
        id: must(thread.feedbackId),
        version: must(view.feedback.find((item) => item.id === thread.feedbackId)).version,
      },
    ];
    const corr = await x.review.dispatch(
      f.changeID,
      f.userID,
      { commandId: uid(), feedback: fb },
      async (tx, text, commandId) =>
        (await x.adm.admitIn(tx, f.changeID, f.userID, { kind: "change-prompt", commandId, text }))
          .turn.id,
    );
    const owner = await x.claim(must(corr.turnId), async (id) => {
      await x.sql`UPDATE kabiro.change SET session_active_turn_id=${id},session_state='starting' WHERE id=${f.changeID}`;
    });
    expect(
      (await tool(tools, owner, "attachment_read", img.id)).content.some(
        (p) => p.type === "image" && p.data === ownedBrowserJPEG,
      ),
    ).toBe(true);
    await x.settle(f.turns, owner, "Correction done", true);

    const [f1, f2] = await Promise.all(
      ["a.txt", "b.txt"].map(async (n) => attachmentMarkdown(await x.up(store, n, enc("AB")))),
    );
    await withEnv({ KABIRO_ATTACHMENT_MESSAGE_BYTES: "3" }, async () => {
      await rejects(x.comment("thread", `${f1}\n\n${f2}`), 409);
    });

    // Replacement object storage verification & recording staging immutability
    const recID = await seedMedia(f);
    const data = enc("Retained video bytes");
    await createReviewMedia(f.database, orig).publish(recID, data, 500);
    const repl = memoryPrivateObjects();
    await expect(requireObjectStorage(f.database, repl)).rejects.toThrow("missing or changed");
    for (const [k, b] of orig.blobs) await repl.put(k, b, "text/plain");
    await requireObjectStorage(f.database, repl);
    expect(await createReviewMedia(f.database, repl).bytes(recID)).toEqual(data);

    const stageID = await seedMedia(f);
    const media = createReviewMedia(f.database, repl);
    await media.stage(stageID, new Uint8Array([1, 2, 3]));
    await expect(media.stage(stageID, new Uint8Array([3, 2, 1]))).rejects.toThrow(
      "original content",
    );
  },
);

test.each(["agent", "integration"] as const)(
  "Review context keeps exact %s producer and PG microsecond fallback ordering",
  (source) =>
    withOwnedResource(candidateReviewFixture, async (f) => {
      const [x, store] = [makeCtx(f), mkStore(f.database, emptyExt)];
      const ids = [
        "ffffffff-ffff-4fff-8fff-ffffffffffff",
        ...[1, 2, 3].map((n) => `00000000-0000-4000-8000-00000000000${n}`),
      ];
      if (f.initial.authority.mode !== "build") throw Error("Owned Build authority missing");
      const files = await Promise.all(
        ["earlier", "later", "after-commit"].map((n) => x.up(store, `${n}.txt`, enc(n))),
      );
      const review = {
        reviewId: f.reviewID,
        verificationId: f.verificationID,
        commitSha: f.commit,
        baseSha: sha("a"),
      };
      for (const [i, us] of [101, 201, 301, 249].entries()) {
        const file = must(files[i === 3 ? 2 : i]);
        const auth = { ...f.initial.authority, ...(i === 3 ? { review } : {}) };
        const admission = J({
          sources: [{ label: `Implementation reference ${i}`, content: attachmentMarkdown(file) }],
        });
        await x.sql`INSERT INTO kabiro.agent_turn(id,command_id,project_id,ticket_id,change_id,created_by,input,authority,state,meta,created_at)
          VALUES(${must(ids[i])},${uid()},${f.projectID},${f.ticketID},${f.changeID},${f.userID},${J({ kind: i === 3 ? "change-review" : "change-prompt" })}::text::jsonb,${J(auth)}::text::jsonb,'stopped',${J({ inputDigest: "a".repeat(64), attachmentContexts: { admission } })}::text::jsonb,${`2100-01-01T00:00:00.000${us}Z`}::timestamptz)`;
      }
      if (source === "agent")
        await x.sql`UPDATE kabiro.agent_turn SET meta=meta || jsonb_build_object('committedSha', ${f.commit}::text, 'committedAt', '2100-01-01T00:00:00.000250Z') WHERE id=${must(ids[0])}`;
      else {
        await x.sql`UPDATE kabiro.agent_turn SET meta=meta - 'committedSha' WHERE id=${f.initial.id}`;
        await x.sql`UPDATE kabiro.change SET head_sha=${f.commit}, meta=meta || jsonb_build_object('committedAt', '2100-01-01T00:00:00.000250Z', 'commitSource', 'integration') WHERE id=${f.changeID}`;
      }
      const command = {
        kind: "change-review" as const,
        commandId: uid(),
        reviewId: f.reviewID,
        changeId: f.changeID,
        ticketId: f.ticketID,
        projectId: f.projectID,
        conversationId: null,
        createdBy: f.userID,
      };
      const record: AgentTurnRecord = {
        ...f.initial,
        id: uid(),
        commandId: uid(),
        command,
        authority: { ...f.initial.authority, review },
      };
      await x.sql`INSERT INTO kabiro.agent_turn(id,command_id,project_id,ticket_id,change_id,created_by,input,authority,meta)
        VALUES(${record.id},${record.commandId},${f.projectID},${f.ticketID},${f.changeID},${f.userID},${J(command)}::text::jsonb,${J(record.authority)}::text::jsonb,${J({ inputDigest: "b".repeat(64) })}::text::jsonb)`;
      await f.database.db.transaction((tx) => freezeAttachmentContextIn(tx, record));
      const frozen = await f.database.db.transaction((tx) => attachmentContextIn(tx, record.id));
      const sel = must(files[source === "agent" ? 0 : 1]);
      expect(frozen).toContain(sel.id);
      for (const file of files) if (file.id !== sel.id) expect(frozen).not.toContain(file.id);
    }),
  30_000,
);
