import { expect, test } from "bun:test";
import { bindAttachmentReferencesIn } from "#db/attachment-binding";
import { drizzleTransaction } from "#db/client";
import { attachmentMarkdown } from "#domain/conversation";
import {
  createChangeAdmission,
  createReviewAdmission,
} from "../../apps/kabiro/src/agents/agent/change-admission";
import type { AgentTurnRecord } from "../../apps/kabiro/src/agents/agent/turn-record";
import type { createAgentTurnStore } from "../../apps/kabiro/src/agents/turn-authority/api";
import { createVisualReviewController } from "../../apps/kabiro/src/coding/review/controller";
import { createReviewMedia } from "../../apps/kabiro/src/coding/review/media";
import { createAttachmentRoutes } from "../../apps/kabiro/src/planning/attachments/routes";
import {
  attachmentContextIn,
  createAttachmentStore,
  freezeAttachmentContextIn,
} from "../../apps/kabiro/src/planning/attachments/store";
import { createAttachmentTools } from "../../apps/kabiro/src/planning/attachments/tools";
import type { KabiroServices } from "../../apps/kabiro/src/platform/server-functions/context";
import { collectReferencedBlobKeys } from "../../apps/kabiro/src/platform/storage/blob-gc";
import { requireObjectStorage } from "../../apps/kabiro/src/platform/storage/bootstrap";
import * as obj from "../../apps/kabiro/src/platform/storage/objects";
import { ownedBrowserJPEG } from "../fixtures/attachment-files";
import { candidateReviewFixture } from "../fixtures/candidate-review";
import { buildModelID, fixture } from "../fixtures/change-agent-turns";
import * as h from "../fixtures/integration-helpers";
import { memoryPrivateObjects } from "../fixtures/private-objects";
import { fixtureValue } from "../fixtures/value";

const { uid, sha, withEnv, withOwnedResource, withMockHttpServer } = h;
const { seedMember, seedUser, seedVerification, createMemoryAttachmentObjects: memObjs } = h;

type Fixture = Awaited<ReturnType<typeof fixture>>;
type ReviewFixture = Awaited<ReturnType<typeof candidateReviewFixture>>;
type Lease = { id: string; ownerToken: string };
type Store = ReturnType<typeof createAttachmentStore>;
type Tools = ReturnType<typeof createAttachmentTools>;

const must = <T>(v: T | undefined, label = "fixture") => fixtureValue(v, label);
const enc = (t: string) => new TextEncoder().encode(t);
const J = JSON.stringify;
const emptyExt = async () => ({ text: "", previews: [] });
const decodeText = async (d: Uint8Array) => ({ text: new TextDecoder().decode(d), previews: [] });
const parseRef = (s: string) => JSON.parse(s.slice("s3blob:v1:".length)) as obj.BlobRef;
const rejects = (p: Promise<unknown>, status: number) =>
  expect(p).rejects.toMatchObject({ status });
const readTxt = async (s: Store, u: string, id: string) => (await s.read(u, id)).text();
const mkStore = (db: Fixture["database"], ext = decodeText) =>
  createAttachmentStore(db, memObjs().objects, ext);
const tool = (tools: Tools, t: Lease, name: "attachment_read" | "attachment_list", id?: string) =>
  tools.call(t.id, t.ownerToken, { name, arguments: id ? { id } : {} });

type Turns = ReturnType<typeof createAgentTurnStore>;

function makeCtx<F extends Fixture>(f: F) {
  const sql = f.database.client;
  const review = createVisualReviewController(f.database);
  const adm = createChangeAdmission(f.database, buildModelID);
  const projectId = f.projectID;
  const actorId = f.userID;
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
      sql.begin(async (tx) => {
        const ref = {
          projectId,
          actorId,
          kind: "ticket" as const,
          referenceId: f.ticketID,
          content,
          shared: true,
        };
        await bindAttachmentReferencesIn(drizzleTransaction(tx), ref);
        if (updateDesc)
          await tx`UPDATE kabiro.ticket SET description=${content} WHERE id=${f.ticketID}`;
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
    settle: async (turns: Turns, t: Lease, msg: string, commit = false) => {
      await turns.settle(t.id, t.ownerToken, "completed", msg);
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
  test(name, () => withOwnedResource(fixture, (f) => fn(f, makeCtx(f))));
const rTest = (name: string, fn: (f: ReviewFixture, x: Ctx<ReviewFixture>) => Promise<void>) =>
  test(name, () => withOwnedResource(candidateReviewFixture, (f) => fn(f, makeCtx(f))), 30_000);

fTest("native Attachment functions: identity, publication & SQL authority", async (f, x) => {
  const [store, origin] = [mkStore(f.database), "https://owned-attachments.test"];
  const other = await x.addContributor("Other attachment reader");
  const session = async (req: Request) => {
    const a = req.headers.get("x-owned-actor");
    return a === other || a === f.userID ? { user: { id: a } } : null;
  };
  const services = { attachments: store } as unknown as KabiroServices;
  const noop = async () => {};
  const call = await h.createNativeServerCaller(
    { origin, services, session, maintenance: async () => false, requireFresh: noop },
    f.userID,
    "Owned Attachment function result",
  );
  const bytes = enc("Native private reference");
  const input = x.mk("native.txt", bytes, "text/plain", { draftId: uid() });
  const r1 = await call("beginAttachment", [input]);
  expect(r1).toMatchObject({ id: input.id, state: "uploading" });
  const r2 = await call("beginAttachment", [input]);
  expect(r2).toMatchObject({ id: input.id, sha256: input.sha256 });
  await rejects(call("beginAttachment", [{ ...input, name: "changed.txt" }]), 409);
  await rejects(call("getAttachmentMetadata", [input.id], other), 404);
  const req = new Request(`${origin}/api/attachments/${input.id}`, { method: "PUT", body: bytes });
  const putRes = await must(await createAttachmentRoutes(store)(req, f.userID)).json();
  expect(putRes).toMatchObject({ id: input.id, state: "ready" });
  expect(await x.used()).toBe(bytes.byteLength * 2);
  await x.bind(attachmentMarkdown(input));
  const mOther = await call("getAttachmentMetadata", [input.id], other);
  expect(mOther).toMatchObject({ id: input.id, state: "ready" });
  await x.revoke(other);
  await rejects(call("getAttachmentMetadata", [input.id], other), 404);
  await rejects(call("beginAttachment", [x.mk("revoked.txt", bytes)], other), 404);
  const mOwner = await call("getAttachmentMetadata", [input.id]);
  expect(mOwner).toMatchObject({ id: input.id, sha256: input.sha256 });
});

fTest("private uploads, publication, Build snapshots & retained history use PG", async (o, x) => {
  const [bytes, { objects }] = [enc("The required confirmation code is 7319."), memObjs()];
  const store = createAttachmentStore(o.database, objects, decodeText);
  const other = await x.addContributor("Other contributor");
  const input = x.mk("reference.txt", bytes);
  await store.begin(o.userID, input);
  await x.bind(
    `\`/api/attachments/${input.id}\`\n\n\`\`\`md\n![Example](/api/attachments/${uid()})\n\`\`\``,
  );
  await rejects(store.metadata(other, input.id), 404);
  await rejects(store.begin(o.userID, { ...input, sha256: "f".repeat(64) }), 409);
  await rejects(store.upload(o.userID, input.id, new Uint8Array([1])), 409);
  expect((await store.upload(o.userID, input.id, bytes)).state).toBe("ready");
  expect((await store.upload(o.userID, input.id, bytes)).sha256).toBe(input.sha256);
  await rejects(store.read(other, input.id), 404);
  await x.bind(attachmentMarkdown(input), true);
  expect(await readTxt(store, other, input.id)).toContain("7319");
  const chatInput = await x.up(store, "chat-reference.txt", bytes);
  await rejects(store.read(other, chatInput.id), 404);

  const [cmdId, pText] = [
    uid(),
    `Explain the reference without changing source.\n\n${attachmentMarkdown(chatInput)}`,
  ];
  const admitted = await x.prompt(pText, cmdId);
  expect(await readTxt(store, other, chatInput.id)).toContain("7319");
  const ctx = await x.sql.begin((tx) => attachmentContextIn(tx, admitted.turn.id));
  for (const s of [input.sha256, input.id, chatInput.id]) expect(ctx).toContain(s);
  const intent = await x.adm.intent(admitted.turn.id);
  expect(intent.text).toContain("attachment_read");
  await x.sql`UPDATE kabiro.ticket SET description='' WHERE id=${o.ticketID}`;
  expect((await x.prompt(pText, cmdId)).replayed).toBe(true);
  expect((await x.adm.intent(admitted.turn.id)).text).toBe(intent.text);

  const owner = await x.claim(admitted.turn.id);
  await x.settle(owner.turns, owner, "Owned reference inspection", true);
  const followup = await x.prompt("Continue with the same reference.");
  const cont = await x.sql.begin((tx) => attachmentContextIn(tx, followup.turn.id));
  for (const s of [input.id, chatInput.id, "Explain the reference without changing source."])
    expect(cont).toContain(s);
  expect(await readTxt(store, other, input.id)).toContain("7319");

  await x.age([input.id]);
  await store.sweep();
  expect((await store.metadata(o.userID, input.id)).state).toBe("ready");
  expect(await x.used()).toBe(bytes.byteLength * 4);
  await withEnv({ KABIRO_ATTACHMENT_FILE_BYTES: "1" }, async () => {
    const reduced = createAttachmentStore(o.database, objects);
    expect(await readTxt(reduced, other, input.id)).toContain("7319");
    await rejects(reduced.begin(o.userID, { ...input, id: uid() }), 409);
    expect((await reduced.metadata(o.userID, input.id)).state).toBe("ready");
  });
  await x.revoke(other);
  await rejects(store.read(other, input.id), 404);
});

fTest("cumulative storage allows concurrent uploads & retains recent/uncertain", async (f, x) => {
  const mem = memObjs();
  let failDelete = false;
  const remove = async (k: string) => {
    if (failDelete) throw new Error("Injected uncertain deletion");
    await mem.objects.remove(k);
  };
  const store = createAttachmentStore(f.database, { ...mem.objects, remove }, emptyExt);
  const make = (n: number) => {
    const bytes = new Uint8Array(n).fill(65);
    return { bytes, input: x.mk("reference.txt", bytes) };
  };
  const hist = 256 * store.limits.fileBytes;
  await x.sql`INSERT INTO kabiro.attachment(id,project_id,owner_id,name,media_type,sha256,byte_length,reserved_bytes,state)
    SELECT gen_random_uuid(),${f.projectID},${f.userID},'existing-upload.txt','text/plain',${"a".repeat(64)},${store.limits.fileBytes},${store.limits.fileBytes},'uploading' FROM generate_series(1,256)`;
  const recent = make(60);
  await store.begin(f.userID, recent.input);
  await store.upload(f.userID, recent.input.id, recent.bytes);
  const contenders = [make(30), make(30)];
  const settled = await Promise.allSettled(contenders.map((i) => store.begin(f.userID, i.input)));
  expect(settled.filter((r) => r.status === "fulfilled")).toHaveLength(2);
  expect(await x.used()).toBe(hist + 120);
  await x.age(contenders.map((i) => i.input.id));
  await store.sweep();
  expect(await x.used()).toBe(hist + 60);
  expect((await store.metadata(f.userID, recent.input.id)).state).toBe("ready");
  await x.age([recent.input.id]);
  failDelete = true;
  await expect(store.sweep()).rejects.toThrow("uncertain deletion");
  expect(await x.used()).toBe(hist + 60);
  failDelete = false;
  await store.sweep();
  expect(await x.used()).toBe(hist);
});

fTest("concurrent upload claims serialize and authority loss fences writes/reads", async (f, x) => {
  const mem = memObjs();
  const gate = () => Promise.withResolvers<void>();
  const [pStart, pDone, rStart, rDone] = [gate(), gate(), gate(), gate()];
  let [conversions, blockRead] = [0, false];
  const [bytes, restore] = [
    enc("Fenced human reference"),
    () => seedMember(x.sql, f.projectID, f.userID),
  ];
  const input = x.mk("reference.txt", bytes);
  const read = async (k: string) => {
    if (blockRead) {
      rStart.resolve();
      await rDone.promise;
    }
    return mem.objects.read(k);
  };
  const store = createAttachmentStore(f.database, { ...mem.objects, read }, async (data) => {
    conversions++;
    pStart.resolve();
    await pDone.promise;
    return decodeText(data);
  });
  const catchErr = (p: Promise<unknown>) =>
    p.then(
      () => null,
      (e: unknown) => e,
    );
  try {
    await store.begin(f.userID, input);
    const rejected = catchErr(store.upload(f.userID, input.id, bytes));
    await pStart.promise;
    await rejects(store.upload(f.userID, input.id, bytes), 409);
    expect(conversions).toBe(1);
    await x.revoke(f.userID);
    pDone.resolve();
    expect(await rejected).toMatchObject({ status: 404 });
    expect(mem.blobs.size).toBe(0);
    await restore();
    expect((await store.upload(f.userID, input.id, bytes)).state).toBe("ready");
    expect(mem.blobs.size).toBe(1);
    blockRead = true;
    const pendingRead = catchErr(store.read(f.userID, input.id));
    await rStart.promise;
    await x.revoke(f.userID);
    rDone.resolve();
    expect(await pendingRead).toMatchObject({ status: 404 });
  } finally {
    pDone.resolve();
    rDone.resolve();
    await restore();
  }
});

rTest("independent Review freezes evidence comments for exact candidate only", async (f, x) => {
  const store = mkStore(f.database);
  const tools = createAttachmentTools(f.database, f.turns, store);
  const file = (n: string) => x.up(store, n, enc(`Owned fixture evidence: ${n}`));
  const current = await file("current-native-proof.txt");
  const stale = await file("previous-candidate-proof.txt");
  const staleMsgs = [
    {
      id: uid(),
      authorId: f.userID,
      body: attachmentMarkdown(stale),
      createdAt: new Date().toISOString(),
    },
  ];
  await x.sql`INSERT INTO kabiro.review_feedback(id,change_id,author_id,kind,commit_sha,messages) VALUES(${uid()},${f.changeID},${f.userID},'comment',${sha("a")},${J(staleMsgs)}::jsonb)`;
  const body = `Independent native evidence for ${f.commit}. Inspect its provenance, not an implementer verdict.\n${attachmentMarkdown(current)}`;
  await x.comment("comment", body);
  const active = await f.activeReview();
  const intent = (await x.adm.intent(active.id)).text;
  expect(intent).toContain("Independent native evidence");
  expect(intent).toContain(current.id);
  expect(intent).not.toContain(stale.id);
  const curRead = J(await tool(tools, active, "attachment_read", current.id));
  expect(curRead).toContain("Owned fixture evidence: current-native-proof.txt");

  const later = await file("later-uncommissioned-proof.txt");
  await x.comment("comment", attachmentMarkdown(later));
  const revAdm = await createReviewAdmission(f.database)(f.changeID, f.reviewID, f.userID);
  expect(revAdm.turn.id).toBe(active.id);
  expect((await x.adm.intent(active.id)).text).not.toContain(later.id);
  for (const ref of [stale, later])
    await rejects(tool(tools, active, "attachment_read", ref.id), 404);
  await x.settle(f.turns, active, "Owned exact-candidate evidence isolation checked");
});

rTest("feedback files reach only selected correction and its independent review", async (f, x) => {
  const jpeg = new Uint8Array(Buffer.from(ownedBrowserJPEG, "base64"));
  const neg = "Do NOT copy this negative example.";
  const preview = async () => ({
    text: "",
    previews: [{ name: "Image", mediaType: "image/jpeg" as const, data: jpeg }],
  });
  const store = createAttachmentStore(f.database, memObjs().objects, preview);
  const tools = createAttachmentTools(f.database, f.turns, store);
  const hasImg = async (t: Lease, id: string, exact = false) =>
    (await tool(tools, t, "attachment_read", id)).content.some(
      (p) => p.type === "image" && (!exact || p.data === ownedBrowserJPEG),
    );

  const input = await x.up(store, "negative-example.jpg", jpeg, "image/jpeg");
  const thread = await x.comment("thread", `${neg}\n\n${attachmentMarkdown(input)}`);
  const view = await x.review.get(f.changeID, f.userID);
  const fb = [{ id: must(thread.feedbackId), version: must(view.feedback[0]).version }];
  const admitIn = async (
    tx: Parameters<typeof x.adm.admitIn>[0],
    text: string,
    commandId: string,
  ) =>
    (await x.adm.admitIn(tx, f.changeID, f.userID, { kind: "change-prompt", commandId, text })).turn
      .id;
  const corr = await x.review.dispatch(
    f.changeID,
    f.userID,
    { commandId: uid(), feedback: fb },
    admitIn,
  );
  const owner = await x.claim(must(corr.turnId), async (id) => {
    await x.sql`UPDATE kabiro.change SET session_active_turn_id=${id},session_state='starting' WHERE id=${f.changeID}`;
  });
  const listed = await tool(tools, owner, "attachment_list");
  const c0 = listed.content[0];
  expect(c0?.type === "text" ? JSON.parse(c0.text).context : "").toContain(neg);
  expect(await hasImg(owner, input.id, true)).toBe(true);
  expect((await x.adm.intent(owner.id)).text).toContain(neg);
  await rejects(tool(tools, owner, "attachment_read", uid()), 404);
  await x.settle(f.turns, owner, "Owned correction reference inspection", true);

  const followup = await x.prompt("Finish the same correction without changing the reference.");
  const prod = await x.claim(followup.turn.id);
  expect((await x.adm.intent(prod.id)).text).toContain(neg);
  expect(await hasImg(prod, input.id)).toBe(true);
  await x.settle(f.turns, prod, "Owned correction follow-up completed", true);

  const [commit, revID] = [sha("e"), uid()];
  await x.sql`UPDATE kabiro.agent_turn SET meta=meta || jsonb_build_object('committedSha', ${commit}::text, 'parentSha', ${f.commit}::text, 'committedAt', now()::text) WHERE id=${prod.id}`;
  await x.sql`UPDATE kabiro.change SET head_sha=${commit}, meta=meta || jsonb_build_object('committedAt', now()::text, 'commitSource', 'agent') WHERE id=${f.changeID}`;
  const verOpts = { pullRequestNumber: 2, actionRunId: 2, summary: "Owned exact CI" };
  const verID = await seedVerification(x.sql, f.changeID, commit, f.userID, verOpts);
  await x.sql`INSERT INTO kabiro.candidate_review(id,verification_id,change_id,commit_sha,base_sha,created_by) VALUES(${revID},${verID},${f.changeID},${commit},${sha("a")},${f.userID})`;
  const later = await x.up(store, "later-uncommissioned-reference.jpg", jpeg, "image/jpeg");
  await x.bind(attachmentMarkdown(later), true);
  const revTurn = await createReviewAdmission(f.database)(f.changeID, revID, f.userID);
  const indep = await x.claim(revTurn.turn.id);
  const indepText = (await x.adm.intent(indep.id)).text;
  expect(indepText).toContain(neg);
  expect(indepText).not.toContain(later.id);
  expect(await hasImg(indep, input.id)).toBe(true);
  await rejects(tool(tools, indep, "attachment_read", later.id), 404);
  await x.settle(f.turns, indep, "Owned read-only attachment inspection");
  await rejects(tool(tools, indep, "attachment_list"), 403);
});

rTest("feedback enforces per-message attachment limit, not cumulative Thread", async (f, x) => {
  const store = mkStore(f.database, emptyExt);
  const firstThread = async () => must((await x.review.get(f.changeID, f.userID)).feedback[0]);
  const mkFile = async (n: string) => attachmentMarkdown(await x.up(store, n, enc("AB")));
  const files = await Promise.all(["First.txt", "Second.txt"].map(mkFile));
  await withEnv({ KABIRO_ATTACHMENT_MESSAGE_BYTES: "3" }, async () => {
    await rejects(x.comment("thread", files.join("\n\n")), 409);
    expect((await x.review.get(f.changeID, f.userID)).feedback).toHaveLength(0);
    const created = await x.comment("thread", files[0]);
    const thread = await firstThread();
    const reply = (body?: string) => {
      const arg = {
        commandId: uid(),
        feedbackId: created.feedbackId,
        expectedVersion: thread.version,
        action: "reply" as const,
        body,
      };
      return x.review.update(f.changeID, f.userID, arg);
    };
    await rejects(reply(files.join("\n\n")), 409);
    expect((await firstThread()).messages).toHaveLength(1);
    await reply(files[1]);
    expect((await firstThread()).messages).toHaveLength(2);
  });
});

rTest("startup refuses empty replacement store and verifies explicit transfer", async (f, x) => {
  const [orig, repl, data] = [
    memoryPrivateObjects(),
    memoryPrivateObjects(),
    enc("Retained original content."),
  ];
  const att = createAttachmentStore(f.database, orig, emptyExt);
  const { id } = await x.up(att, "original.txt", data);
  const recID = await seedMedia(f);
  await createReviewMedia(f.database, orig).publish(recID, data, 500);
  const before = await att.metadata(f.userID, id);
  const miss = "Retained files are missing or changed";
  const expectMissing = () => expect(requireObjectStorage(f.database, repl)).rejects.toThrow(miss);
  await expectMissing();
  expect(repl.blobs.size).toBe(0);
  for (const [k, b] of orig.blobs) await repl.put(k, b, "text/plain");
  const vidMatch = [...repl.blobs.keys()].find((k) => k.endsWith(`/${recID}`));
  const videoKey = must(vidMatch, "videoKey");
  repl.blobs.set(videoKey, new Uint8Array(data.length));
  await expectMissing();
  repl.blobs.set(videoKey, data);

  const longTxt = "Large extracted attachment text offloaded to S3.\n".repeat(40);
  const blobText = await obj.storeTextBlob("attachment-text", longTxt, { objects: orig });
  const blobRef = parseRef(blobText);
  await x.sql`UPDATE kabiro.attachment SET text_content = ${blobText} WHERE id = ${id}`;
  await expectMissing();
  repl.blobs.set(blobRef.key, must(orig.blobs.get(blobRef.key), "Missing original offloaded blob"));

  await requireObjectStorage(f.database, repl);
  const count = repl.blobs.size;
  await requireObjectStorage(f.database, repl);
  expect(repl.blobs.size).toBe(count);
  expect(await att.metadata(f.userID, id)).toEqual(before);
  expect(await createReviewMedia(f.database, repl).bytes(recID)).toEqual(data);
});

rTest("recording claims content before writes and rejects different staged retry", async (f) => {
  const objects = memoryPrivateObjects();
  const [writing, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const media = createReviewMedia(f.database, objects);
  const origPut = objects.put;
  objects.put = async (...args) => {
    writing.resolve();
    await release.promise;
    await origPut(...args);
  };
  let first: Promise<unknown> | undefined;
  try {
    const id = await seedMedia(f);
    first = media.stage(id, new Uint8Array([1, 2, 3]));
    await writing.promise;
    await expect(media.stage(id, new Uint8Array([3, 2, 1]))).rejects.toThrow("original content");
    release.resolve();
    await first;
  } finally {
    release.resolve();
    await first?.catch(() => {});
  }
});

rTest("collectReferencedBlobKeys finds JSONB, envelope, text & nested blob refs", async (f, x) => {
  const objects = memoryPrivateObjects();
  try {
    const big = { padding: "x".repeat(800) };
    const jRef = async (p: string, v: unknown) => {
      const r = await obj.storeJsonBlob(p, v, { objects });
      if (!obj.isBlobRef(r)) throw new Error(`Expected BlobRef for ${p}`);
      return r;
    };
    const [ev, kase, rev, sess, tx, meta] = await Promise.all([
      jRef("review-evidence", [big]),
      jRef("learning-cases", big),
      jRef("learning-review-inputs", [big]),
      jRef("conversation-sessions", big),
      jRef("conversation-transcripts", big),
      jRef("turn-attachments", big),
    ]);
    const [pageGen, attText] = await Promise.all([
      obj.storeTextBlob("wiki-generated", "Generated wiki content.\n".repeat(40), { objects }),
      obj.storeTextBlob("attachment-text", "Attachment body.\n".repeat(40), { objects }),
    ]);
    await x.sql`UPDATE kabiro.candidate_review SET evidence = ${J(ev)}::jsonb WHERE id = ${f.reviewID}`;
    await x.sql`INSERT INTO kabiro.knowledge_page(id,project_id,slug,title,current_body,generated_body,source_commit_sha,created_by) VALUES(${uid()},${f.projectID},'gc-test','GC Test','inline',${pageGen},${sha("a")},${f.userID})`;
    await x.sql`INSERT INTO kabiro.attachment(id,project_id,owner_id,name,media_type,sha256,byte_length,reserved_bytes,state,text_content) VALUES(${uid()},${f.projectID},${f.userID},'gc.txt','text/plain',${"a".repeat(64)},10,10,'ready',${attText})`;
    await x.sql`INSERT INTO kabiro.learning_case(id,project_id,reviewer_id,developer_only,activity,outcome,settled_at,snapshot,selected) VALUES(${`case:${uid()}`},${f.projectID},${f.userID},false,'coding','failed',now(),${J({ targets: [], data: kase })}::jsonb,true)`;
    await x.sql`INSERT INTO kabiro.learning_review(id,project_id,developer_only,reviewer_id,rubric,model_id,state,input,owner_token,owner_expires_at) VALUES(${uid()},${f.projectID},false,${f.userID},'r','m','completed',${J([{ id: "c1", activity: "coding", $cases: rev }])}::jsonb,${uid()},now())`;
    await x.sql`UPDATE kabiro.ticket_conversation SET contexts = ${J([{ id: uid(), archivedSession: sess, transcript: tx }])}::jsonb WHERE ticket_id = ${f.ticketID}`;
    await x.sql`UPDATE kabiro.agent_turn SET meta = meta || jsonb_build_object('attachmentContexts', ${J(meta)}::jsonb) WHERE id = ${f.initial.id}`;

    const referenced = await collectReferencedBlobKeys(f.database);
    const all = [ev, kase, rev, sess, tx, meta, parseRef(pageGen), parseRef(attText)];
    for (const r of all) expect(referenced.has(r.key)).toBe(true);
  } finally {
    await x.sql`DELETE FROM kabiro.attachment WHERE project_id = ${f.projectID}`;
    await x.sql`DELETE FROM kabiro.knowledge_page WHERE project_id = ${f.projectID}`;
  }
});

test.each(["agent", "integration"] as const)(
  "Review context keeps exact %s producer and PG microsecond fallback ordering",
  (source) =>
    withOwnedResource(candidateReviewFixture, async (f) => {
      const [x, store] = [makeCtx(f), mkStore(f.database)];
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
        const meta = J({ inputDigest: "a".repeat(64), attachmentContexts: { admission } });
        const inp = J({ kind: i === 3 ? "change-review" : "change-prompt" });
        await x.sql`INSERT INTO kabiro.agent_turn(id,command_id,project_id,ticket_id,change_id,created_by,input,authority,state,meta,created_at) VALUES(${must(ids[i])},${uid()},${f.projectID},${f.ticketID},${f.changeID},${f.userID},${inp}::jsonb,${J(auth)}::jsonb,'stopped',${meta}::jsonb,${`2100-01-01T00:00:00.000${us}Z`}::timestamptz)`;
      }
      if (source === "agent") {
        await x.sql`UPDATE kabiro.agent_turn SET meta=meta || jsonb_build_object('committedSha', ${f.commit}::text, 'committedAt', '2100-01-01T00:00:00.000250Z') WHERE id=${must(ids[0])}`;
      } else {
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
      await x.sql`INSERT INTO kabiro.agent_turn(id,command_id,project_id,ticket_id,change_id,created_by,input,authority,meta) VALUES(${record.id},${record.commandId},${f.projectID},${f.ticketID},${f.changeID},${f.userID},${J(command)}::jsonb,${J(record.authority)}::jsonb,${J({ inputDigest: "b".repeat(64) })}::jsonb)`;
      const turnsBefore = await x.sql`SELECT id FROM kabiro.agent_turn ORDER BY id`;
      await x.sql.begin((tx) => freezeAttachmentContextIn(tx, record));
      const frozen = await x.sql.begin((tx) => attachmentContextIn(tx, record.id));
      const sel = must(files[source === "agent" ? 0 : 1]);
      expect(frozen).toContain(sel.id);
      for (const file of files) if (file.id !== sel.id) expect(frozen).not.toContain(file.id);
      const refs =
        await x.sql`SELECT attachment_id AS id FROM kabiro.attachment_reference WHERE reference_id=${record.id}`;
      expect([...refs]).toEqual([{ id: sel.id }]);
      expect(await x.sql`SELECT id FROM kabiro.agent_turn ORDER BY id`).toEqual(turnsBefore);
    }),
  30_000,
);

test("storeTextBlob and storeJsonBlob round-trip gzipped unique-key blobs against S3", async () => {
  const bucket = "kabiro-blob-test";
  const objects = new Map<string, { data: Uint8Array; contentType: string }>();
  const requests: Array<{ method: string; key: string }> = [];
  const s3 = async (req: Request) => {
    const { pathname } = new URL(req.url);
    if (!pathname.startsWith(`/${bucket}/`)) return new Response("Not Found", { status: 404 });
    const key = decodeURIComponent(pathname.slice(bucket.length + 2));
    requests.push({ method: req.method, key });
    if (req.method === "GET") {
      const e = objects.get(key);
      if (!e) return new Response("Not Found", { status: 404 });
      const hdrs = { "content-type": e.contentType, "content-length": String(e.data.byteLength) };
      return new Response(new Uint8Array(e.data).buffer, { status: 200, headers: hdrs });
    }
    if (req.method === "PUT") {
      if (req.headers.get("if-none-match") === "*" && objects.has(key))
        return new Response("Precondition Failed", { status: 412 });
      const contentType = req.headers.get("content-type") ?? "application/octet-stream";
      objects.set(key, { data: new Uint8Array(await req.arrayBuffer()), contentType });
      return new Response(null, { status: 200 });
    }
    if (req.method === "DELETE") {
      objects.delete(key);
      return new Response(null, { status: 204 });
    }
    return new Response("Method Not Allowed", { status: 405 });
  };
  const s3Env = (url: string) => ({
    KABIRO_OBJECT_S3_ENDPOINT: url,
    KABIRO_OBJECT_S3_BUCKET: bucket,
    KABIRO_OBJECT_S3_REGION: "garage",
    KABIRO_OBJECT_S3_ACCESS_KEY_ID: "GKtestaccesskey00000000000000000000",
    KABIRO_OBJECT_S3_SECRET_ACCESS_KEY: "0".repeat(64),
  });
  await withMockHttpServer(s3, ({ url }) =>
    withEnv(s3Env(url), async () => {
      expect(obj.objectStorageConfigured()).toBe(true);
      const keyRe = (p: string) =>
        new RegExp(`^kabiro-blobs/v1/${p}/[0-9a-f-]{36}-[a-f0-9]{16}\\.gz$`);
      const txt = "Retained S3 text blob content for real HTTP presigned round-trip.\n".repeat(40);
      const [s1, s2] = [
        await obj.storeTextBlob("integration-text", txt),
        await obj.storeTextBlob("integration-text", txt),
      ];
      const tRef = parseRef(s1);
      expect(
        s1.startsWith("s3blob:v1:") && obj.isBlobRef(tRef) && parseRef(s2).key !== tRef.key,
      ).toBe(true);
      expect(tRef.key).toMatch(keyRe("integration-text"));
      expect(requests.filter((r) => r.key === tRef.key)).toEqual([
        { method: "PUT", key: tRef.key },
      ]);
      expect(objects.get(tRef.key)?.contentType).toBe("application/gzip");
      expect([await obj.readTextBlob(s1), await obj.readTextBlob(s2)]).toEqual([txt, txt]);

      const litSmall = 's3blob:v1:{"$blob":"s3","key":"kabiro-blobs/v1/forged"}';
      const storedSmall = await obj.storeTextBlob("integration-text", litSmall);
      expect(storedSmall).toBe(`s3esc:v1:${litSmall}`);
      expect(await obj.readTextBlob(storedSmall)).toBe(litSmall);

      const litLarge = `s3blob:v1:${"literal-user-text-".repeat(40)}`;
      const storedLarge = await obj.storeTextBlob("integration-text", litLarge);
      expect(storedLarge.startsWith("s3blob:v1:")).toBe(true);
      expect(await obj.readTextBlob(storedLarge)).toBe(litLarge);

      const schema = { type: "object", properties: { id: { type: "string" } }, required: ["id"] };
      const toolSpec = (_: unknown, i: number) => ({
        name: `mcp_tool_${i}`,
        description: "MCP tool schema verified over presigned HTTP S3.",
        inputSchema: schema,
        digest: "a".repeat(64),
        readOnlyHint: true,
      });
      const jsonPayload = { tools: Array.from({ length: 15 }, toolSpec) };
      const asRef = (v: unknown) => {
        if (!obj.isBlobRef(v)) throw new Error("Expected BlobRef");
        return v;
      };
      const j1 = asRef(await obj.storeJsonBlob("integration-json", jsonPayload));
      const j2 = asRef(await obj.storeJsonBlob("integration-json", jsonPayload));
      expect(j1.key).toMatch(keyRe("integration-json"));
      expect(objects.get(j1.key)?.contentType).toBe("application/gzip");
      expect([j2.key !== j1.key, objects.size]).toEqual([true, 5]);
      expect(await obj.readJsonBlob<typeof jsonPayload>(j1)).toEqual(jsonPayload);

      const tamper = (key: string) => {
        const e = must(objects.get(key), "Missing stored JSON object");
        const data = e.data.slice();
        data[0] = (data[0] ?? 0) ^ 0xff;
        objects.set(key, { ...e, data });
      };
      for (const [ref, opts] of [
        [j2, undefined],
        [j1, { cache: obj.createBlobLruCache() }],
      ] as const) {
        tamper(ref.key);
        await expect(obj.readJsonBlob(ref, opts)).rejects.toThrow("integrity verification");
      }
    }),
  );
});
