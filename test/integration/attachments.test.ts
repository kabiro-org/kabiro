import { expect, test } from "bun:test";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { bindAttachmentReferencesIn } from "#db/attachment-binding";
import { drizzleTransaction } from "#db/client";
import { attachmentMarkdown } from "#domain/conversation";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { createReviewAdmission } from "../../apps/kabiro/src/agents/agent/review-admission";
import type { AgentTurnRecord } from "../../apps/kabiro/src/agents/agent/turn-record";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/agent/turn-store";
import { createVisualReviewController } from "../../apps/kabiro/src/coding/review/controller";
import { createReviewMedia } from "../../apps/kabiro/src/coding/review/media";
import { createAttachmentRoutes } from "../../apps/kabiro/src/planning/attachments/routes";
import {
  attachmentContextIn,
  createAttachmentStore,
  freezeAttachmentContextIn,
} from "../../apps/kabiro/src/planning/attachments/store";
import {
  type AttachmentObjects,
  attachmentDigest,
} from "../../apps/kabiro/src/planning/attachments/store-context";
import { createAttachmentTools } from "../../apps/kabiro/src/planning/attachments/tools";
import type { KabiroServices } from "../../apps/kabiro/src/platform/server-functions/context";
import {
  type ServerResult,
  serverCall,
} from "../../apps/kabiro/src/platform/server-functions/result";
import { collectReferencedBlobKeys } from "../../apps/kabiro/src/platform/storage/blob-gc";
import { requireObjectStorage } from "../../apps/kabiro/src/platform/storage/bootstrap";
import {
  type BlobRef,
  createBlobLruCache,
  isBlobRef,
  objectDigest,
  objectStorageConfigured,
  readJsonBlob,
  readTextBlob,
  storeJsonBlob,
  storeTextBlob,
} from "../../apps/kabiro/src/platform/storage/objects";
import { ownedBrowserJPEG } from "../fixtures/attachment-files";
import { candidateReviewFixture } from "../fixtures/candidate-review";
import { buildModelID, fixture } from "../fixtures/change-agent-turns";
import { withMockHttpServer, withOwnedResource } from "../fixtures/integration-helpers";
import { memoryPrivateObjects } from "../fixtures/private-objects";
import {
  compiledKabiroEndpoint,
  decodeKabiroResponse as decodeResponse,
  kabiroFunctionRequest,
} from "../fixtures/server-functions";
import { fixtureValue } from "../fixtures/value";

const must = <T>(v: T | undefined, label = "fixture") => fixtureValue(v, label);
const enc = (t: string) => new TextEncoder().encode(t);
const emptyExtract = async () => ({ text: "", previews: [] });
const decodeText = async (data: Uint8Array) => ({
  text: new TextDecoder().decode(data),
  previews: [],
});

async function withEnv<T>(overrides: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const prev = new Map<string, string | undefined>();
  for (const [name, value] of Object.entries(overrides)) {
    prev.set(name, process.env[name]);
    process.env[name] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [name, value] of prev)
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  }
}

async function reservedBytes(
  database: Awaited<ReturnType<typeof fixture>>["database"],
  projectID: string,
) {
  const [row] = await database.client<
    { used: number }[]
  >`SELECT COALESCE(sum(reserved_bytes),0)::float8 AS used FROM kabiro.attachment WHERE project_id=${projectID} AND state<>'deleted'`;
  return row?.used ?? 0;
}

function memObjs() {
  const blobs = new Map<string, Uint8Array>();
  const objects: AttachmentObjects = {
    async put(k, b) {
      blobs.set(k, new Uint8Array(b));
    },
    async read(k) {
      const b = blobs.get(k);
      if (!b) throw new Error("Owned object absent");
      return b;
    },
    async remove(k) {
      blobs.delete(k);
    },
  };
  return { blobs, objects };
}

const makeInput = (
  projectId: string,
  name: string,
  bytes: Uint8Array,
  mediaType: "text/plain" | "image/jpeg" = "text/plain",
  extra: { id?: string; draftId?: string } = {},
) => ({
  id: extra.id ?? crypto.randomUUID(),
  projectId,
  name,
  mediaType,
  bytes: bytes.byteLength,
  sha256: attachmentDigest(bytes),
  ...(extra.draftId ? { draftId: extra.draftId } : {}),
});

async function upload(
  store: ReturnType<typeof createAttachmentStore>,
  projectId: string,
  userId: string,
  name: string,
  bytes: Uint8Array,
  mediaType: "text/plain" | "image/jpeg" = "text/plain",
) {
  const input = makeInput(projectId, name, bytes, mediaType);
  await store.begin(userId, input);
  await store.upload(userId, input.id, bytes);
  return input;
}

async function addContributor(
  db: Awaited<ReturnType<typeof fixture>>["database"],
  pid: string,
  owner: string,
  name: string,
) {
  const id = crypto.randomUUID();
  await db.client`INSERT INTO auth."user"(id,name,email,email_verified) VALUES(${id},${name},${`${id}@owned-attachment.test`},true)`;
  await db.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by) VALUES(${pid},${id},'product-contributor',${owner})`;
  return id;
}

async function claimDispatch(
  turns: ReturnType<typeof createAgentTurnStore>,
  turnId: string,
  onPrep?: (id: string) => Promise<void>,
) {
  const owner = await turns.claimPending(turnId);
  if (!owner?.ownerToken) throw new Error("Owned turn lease missing");
  if (onPrep) await onPrep(owner.id);
  await turns.beginDispatch(owner.id, owner.ownerToken);
  return { id: owner.id, ownerToken: owner.ownerToken };
}

async function seedReviewMedia(f: Awaited<ReturnType<typeof candidateReviewFixture>>) {
  const id = crypto.randomUUID();
  await f.database
    .client`INSERT INTO kabiro.review_media(id,change_id,review_id,kind,commit_sha,state)
    VALUES(${id},${f.changeID},${f.reviewID},'recording',${f.commit},'intended')`;
  return id;
}

test("native Attachment functions preserve private upload identity, publication and current SQL authority", async () => {
  await withOwnedResource(fixture, async (f) => {
    const store = createAttachmentStore(f.database, memObjs().objects, decodeText);
    const origin = "https://owned-attachments.test";
    const other = await addContributor(
      f.database,
      f.projectID,
      f.userID,
      "Other attachment reader",
    );
    const endpoint = await compiledKabiroEndpoint({
      origin,
      services: { attachments: store } as unknown as KabiroServices,
      session: async (req) => {
        const actor = req.headers.get("x-owned-actor");
        return actor === other || actor === f.userID ? { user: { id: actor } } : null;
      },
      maintenance: async () => false,
      requireFresh: async () => {},
    });
    const call = async (name: string, args: unknown[], actor = f.userID) => {
      const res = await endpoint(
        await kabiroFunctionRequest(origin, name, args, { "x-owned-actor": actor }),
      );
      const result = await decodeResponse<ServerResult<unknown>>(res);
      if (!result) throw new Error("Owned Attachment function returned no result");
      return serverCall(Promise.resolve(result));
    };
    const bytes = enc("Native private reference");
    const input = makeInput(f.projectID, "native.txt", bytes, "text/plain", {
      draftId: crypto.randomUUID(),
    });
    expect(await call("beginAttachment", [input])).toMatchObject({
      id: input.id,
      state: "uploading",
    });
    expect(await call("beginAttachment", [input])).toMatchObject({
      id: input.id,
      sha256: input.sha256,
    });
    await expect(
      call("beginAttachment", [{ ...input, name: "changed.txt" }]),
    ).rejects.toMatchObject({ status: 409 });
    await expect(call("getAttachmentMetadata", [input.id], other)).rejects.toMatchObject({
      status: 404,
    });
    const put = await createAttachmentRoutes(store)(
      new Request(`${origin}/api/attachments/${input.id}`, { method: "PUT", body: bytes }),
      f.userID,
    );
    expect(await must(put).json()).toMatchObject({ id: input.id, state: "ready" });
    expect(await reservedBytes(f.database, f.projectID)).toBe(bytes.byteLength * 2);
    await f.database.client.begin((tx) =>
      bindAttachmentReferencesIn(drizzleTransaction(tx), {
        projectId: f.projectID,
        actorId: f.userID,
        kind: "ticket",
        referenceId: f.ticketID,
        content: attachmentMarkdown(input),
        shared: true,
      }),
    );
    expect(await call("getAttachmentMetadata", [input.id], other)).toMatchObject({
      id: input.id,
      state: "ready",
    });
    await f.database
      .client`DELETE FROM kabiro.project_membership WHERE project_id=${f.projectID} AND user_id=${other}`;
    await expect(call("getAttachmentMetadata", [input.id], other)).rejects.toMatchObject({
      status: 404,
    });
    await expect(
      call("beginAttachment", [makeInput(f.projectID, "revoked.txt", bytes)], other),
    ).rejects.toMatchObject({ status: 404 });
    expect(await call("getAttachmentMetadata", [input.id])).toMatchObject({
      id: input.id,
      sha256: input.sha256,
    });
  });
});

test("private uploads, publication, exact Build snapshots and retained history use real PostgreSQL", async () => {
  await withOwnedResource(fixture, async (o) => {
    const bytes = enc("The required confirmation code is 7319.");
    const { objects } = memObjs();
    const store = createAttachmentStore(o.database, objects, decodeText);
    const other = await addContributor(o.database, o.projectID, o.userID, "Other contributor");
    const input = makeInput(o.projectID, "reference.txt", bytes);
    await store.begin(o.userID, input);
    await o.database.client.begin((tx) =>
      bindAttachmentReferencesIn(drizzleTransaction(tx), {
        projectId: o.projectID,
        actorId: o.userID,
        kind: "ticket",
        referenceId: o.ticketID,
        content: `\`/api/attachments/${input.id}\`\n\n\`\`\`md\n![Example](/api/attachments/${crypto.randomUUID()})\n\`\`\``,
        shared: true,
      }),
    );
    await expect(store.metadata(other, input.id)).rejects.toMatchObject({ status: 404 });
    await expect(store.begin(o.userID, { ...input, sha256: "f".repeat(64) })).rejects.toMatchObject(
      { status: 409 },
    );
    await expect(store.upload(o.userID, input.id, new Uint8Array([1]))).rejects.toMatchObject({
      status: 409,
    });
    expect((await store.upload(o.userID, input.id, bytes)).state).toBe("ready");
    expect((await store.upload(o.userID, input.id, bytes)).sha256).toBe(input.sha256);
    await expect(store.read(other, input.id)).rejects.toMatchObject({ status: 404 });
    const url = attachmentMarkdown(input);
    await o.database.client.begin(async (sql) => {
      await bindAttachmentReferencesIn(drizzleTransaction(sql), {
        projectId: o.projectID,
        actorId: o.userID,
        kind: "ticket",
        referenceId: o.ticketID,
        content: url,
        shared: true,
      });
      await sql`UPDATE kabiro.ticket SET description=${url} WHERE id=${o.ticketID}`;
    });
    expect(await (await store.read(other, input.id)).text()).toContain("7319");
    const chatInput = await upload(store, o.projectID, o.userID, "chat-reference.txt", bytes);
    await expect(store.read(other, chatInput.id)).rejects.toMatchObject({ status: 404 });

    const adm = createChangeAdmission(o.database, buildModelID);
    const cmd = {
      kind: "change-prompt" as const,
      commandId: crypto.randomUUID(),
      text: `Explain the reference without changing source.\n\n${attachmentMarkdown(chatInput)}`,
    };
    const admitted = await adm.admit(o.changeID, o.userID, cmd);
    expect(await (await store.read(other, chatInput.id)).text()).toContain("7319");
    const ctx = await o.database.client.begin((sql) => attachmentContextIn(sql, admitted.turn.id));
    expect(ctx).toContain(input.sha256);
    expect(ctx).toContain(input.id);
    expect(ctx).toContain(chatInput.id);
    const intent = await adm.intent(admitted.turn.id);
    expect(intent.text).toContain("attachment_read");
    await o.database.client`UPDATE kabiro.ticket SET description='' WHERE id=${o.ticketID}`;
    expect((await adm.admit(o.changeID, o.userID, cmd)).replayed).toBe(true);
    expect((await adm.intent(admitted.turn.id)).text).toBe(intent.text);

    const turns = createAgentTurnStore(o.database);
    const owner = await claimDispatch(turns, admitted.turn.id);
    await turns.settle(owner.id, owner.ownerToken, "completed", "Owned reference inspection");
    await o.database
      .client`UPDATE kabiro.change SET session_state='committed' WHERE id=${o.changeID}`;
    const followup = await adm.admit(o.changeID, o.userID, {
      kind: "change-prompt",
      commandId: crypto.randomUUID(),
      text: "Continue with the same reference.",
    });
    const cont = await o.database.client.begin((sql) => attachmentContextIn(sql, followup.turn.id));
    expect(cont).toContain(input.id);
    expect(cont).toContain(chatInput.id);
    expect(cont).toContain("Explain the reference without changing source.");
    expect(await (await store.read(other, input.id)).text()).toContain("7319");

    await o.database
      .client`UPDATE kabiro.attachment SET created_at=now()-interval '2 days' WHERE id=${input.id}`;
    await store.sweep();
    expect((await store.metadata(o.userID, input.id)).state).toBe("ready");
    expect(await reservedBytes(o.database, o.projectID)).toBe(bytes.byteLength * 4);
    await withEnv({ KABIRO_ATTACHMENT_FILE_BYTES: "1" }, async () => {
      const reduced = createAttachmentStore(o.database, objects);
      expect(await (await reduced.read(other, input.id)).text()).toContain("7319");
      await expect(
        reduced.begin(o.userID, { ...input, id: crypto.randomUUID() }),
      ).rejects.toMatchObject({ status: 409 });
      expect((await reduced.metadata(o.userID, input.id)).state).toBe("ready");
    });
    await o.database
      .client`DELETE FROM kabiro.project_membership WHERE project_id=${o.projectID} AND user_id=${other}`;
    await expect(store.read(other, input.id)).rejects.toMatchObject({ status: 404 });
  });
});

test("independent Review freezes human evidence comments for its exact candidate without inheriting later or stale references", async () => {
  await withOwnedResource(candidateReviewFixture, async (f) => {
    const store = createAttachmentStore(f.database, memObjs().objects, decodeText);
    const tools = createAttachmentTools(f.database, store);
    const review = createVisualReviewController(f.database);
    const file = (name: string) =>
      upload(store, f.projectID, f.userID, name, enc(`Owned fixture evidence: ${name}`));
    const readTool = (t: { id: string; ownerToken: string }, id: string) =>
      tools.call(t.id, t.ownerToken, { name: "attachment_read", arguments: { id } });

    const current = await file("current-native-proof.txt");
    const stale = await file("previous-candidate-proof.txt");
    const staleMessages = [
      {
        id: crypto.randomUUID(),
        authorId: f.userID,
        body: attachmentMarkdown(stale),
        createdAt: new Date().toISOString(),
      },
    ];
    await f.database
      .client`INSERT INTO kabiro.review_feedback(id,change_id,author_id,kind,commit_sha,messages) VALUES(${crypto.randomUUID()},${f.changeID},${f.userID},'comment',${"a".repeat(40)},${JSON.stringify(staleMessages)}::jsonb)`;
    await review.create(f.changeID, f.userID, {
      commandId: crypto.randomUUID(),
      kind: "comment",
      body: `Independent native evidence for ${f.commit}. Inspect its provenance, not an implementer verdict.\n${attachmentMarkdown(current)}`,
    });
    const active = await f.activeReview();
    const adm = createChangeAdmission(f.database, buildModelID);
    const intent = await adm.intent(active.id);
    expect(intent.text).toContain("Independent native evidence");
    expect(intent.text).toContain(current.id);
    expect(intent.text).not.toContain(stale.id);
    expect(JSON.stringify(await readTool(active, current.id))).toContain(
      "Owned fixture evidence: current-native-proof.txt",
    );

    const later = await file("later-uncommissioned-proof.txt");
    await review.create(f.changeID, f.userID, {
      commandId: crypto.randomUUID(),
      kind: "comment",
      body: attachmentMarkdown(later),
    });
    expect(
      (await createReviewAdmission(f.database)(f.changeID, f.reviewID, f.userID)).turn.id,
    ).toBe(active.id);
    expect((await adm.intent(active.id)).text).not.toContain(later.id);
    for (const ref of [stale, later])
      await expect(readTool(active, ref.id)).rejects.toMatchObject({ status: 404 });
    await f.turns.settle(
      active.id,
      active.ownerToken,
      "completed",
      "Owned exact-candidate evidence isolation checked",
    );
  });
}, 30_000);

test("feedback files and their human meaning reach only the selected correction and its independent review", async () => {
  await withOwnedResource(candidateReviewFixture, async (f) => {
    const jpeg = new Uint8Array(Buffer.from(ownedBrowserJPEG, "base64"));
    const store = createAttachmentStore(f.database, memObjs().objects, async () => ({
      text: "",
      previews: [{ name: "Image", mediaType: "image/jpeg", data: jpeg }],
    }));
    const tools = createAttachmentTools(f.database, store);
    const readTool = (t: { id: string; ownerToken: string }, id: string) =>
      tools.call(t.id, t.ownerToken, { name: "attachment_read", arguments: { id } });

    const input = await upload(
      store,
      f.projectID,
      f.userID,
      "negative-example.jpg",
      jpeg,
      "image/jpeg",
    );
    const review = createVisualReviewController(f.database);
    const thread = await review.create(f.changeID, f.userID, {
      commandId: crypto.randomUUID(),
      kind: "thread",
      body: `Do NOT copy this negative example.\n\n${attachmentMarkdown(input)}`,
    });
    const view = await review.get(f.changeID, f.userID);
    const adm = createChangeAdmission(f.database, buildModelID);
    const corr = await review.dispatch(
      f.changeID,
      f.userID,
      {
        commandId: crypto.randomUUID(),
        feedback: [{ id: must(thread.feedbackId), version: must(view.feedback[0]).version }],
      },
      async (sql, text, commandId) =>
        (await adm.admitIn(sql, f.changeID, f.userID, { kind: "change-prompt", commandId, text }))
          .turn.id,
    );
    const owner = await claimDispatch(f.turns, must(corr.turnId), async (id) => {
      await f.database
        .client`UPDATE kabiro.change SET session_active_turn_id=${id},session_state='starting' WHERE id=${f.changeID}`;
    });
    const listed = await tools.call(owner.id, owner.ownerToken, {
      name: "attachment_list",
      arguments: {},
    });
    expect(
      listed.content[0]?.type === "text" ? JSON.parse(listed.content[0].text).context : "",
    ).toContain("Do NOT copy this negative example.");
    expect(
      (await readTool(owner, input.id)).content.some(
        (p) => p.type === "image" && p.data === ownedBrowserJPEG,
      ),
    ).toBe(true);
    expect((await adm.intent(owner.id)).text).toContain("Do NOT copy this negative example.");
    await expect(readTool(owner, crypto.randomUUID())).rejects.toMatchObject({ status: 404 });
    await f.turns.settle(
      owner.id,
      owner.ownerToken,
      "completed",
      "Owned correction reference inspection",
    );
    await f.database
      .client`UPDATE kabiro.change SET session_state='committed' WHERE id=${f.changeID}`;

    const followup = await adm.admit(f.changeID, f.userID, {
      kind: "change-prompt",
      commandId: crypto.randomUUID(),
      text: "Finish the same correction without changing the reference.",
    });
    const prod = await claimDispatch(f.turns, followup.turn.id);
    expect((await adm.intent(prod.id)).text).toContain("Do NOT copy this negative example.");
    expect((await readTool(prod, input.id)).content.some((p) => p.type === "image")).toBe(true);
    await f.turns.settle(
      prod.id,
      prod.ownerToken,
      "completed",
      "Owned correction follow-up completed",
    );
    await f.database
      .client`UPDATE kabiro.change SET session_state='committed' WHERE id=${f.changeID}`;

    const [commit, verID, revID] = ["e".repeat(40), crypto.randomUUID(), crypto.randomUUID()];
    await f.database
      .client`UPDATE kabiro.agent_turn SET meta=meta || jsonb_build_object('committedSha', ${commit}::text, 'parentSha', ${f.commit}::text, 'committedAt', now()::text) WHERE id=${prod.id}`;
    await f.database
      .client`UPDATE kabiro.change SET head_sha=${commit}, meta=meta || jsonb_build_object('committedAt', now()::text, 'commitSource', 'agent') WHERE id=${f.changeID}`;
    await f.database
      .client`INSERT INTO kabiro.verification(id,change_id,commit_sha,pull_request_number,action_run_id,created_by,state,summary,completed_at)
      VALUES(${verID},${f.changeID},${commit},2,2,${f.userID},'succeeded','Owned exact CI',now())`;
    await f.database
      .client`INSERT INTO kabiro.candidate_review(id,verification_id,change_id,commit_sha,base_sha,created_by)
      VALUES(${revID},${verID},${f.changeID},${commit},${"a".repeat(40)},${f.userID})`;
    const later = await upload(
      store,
      f.projectID,
      f.userID,
      "later-uncommissioned-reference.jpg",
      jpeg,
      "image/jpeg",
    );
    const laterBody = attachmentMarkdown(later);
    await f.database.client.begin(async (sql) => {
      await bindAttachmentReferencesIn(drizzleTransaction(sql), {
        projectId: f.projectID,
        actorId: f.userID,
        kind: "ticket",
        referenceId: f.ticketID,
        content: laterBody,
        shared: true,
      });
      await sql`UPDATE kabiro.ticket SET description=${laterBody} WHERE id=${f.ticketID}`;
    });
    const revTurn = await createReviewAdmission(f.database)(f.changeID, revID, f.userID);
    const indep = await claimDispatch(f.turns, revTurn.turn.id);
    expect((await adm.intent(indep.id)).text).toContain("Do NOT copy this negative example.");
    expect((await readTool(indep, input.id)).content.some((p) => p.type === "image")).toBe(true);
    expect((await adm.intent(indep.id)).text).not.toContain(later.id);
    await expect(readTool(indep, later.id)).rejects.toMatchObject({ status: 404 });
    await f.turns.settle(
      indep.id,
      indep.ownerToken,
      "completed",
      "Owned read-only attachment inspection",
    );
    await expect(
      tools.call(indep.id, indep.ownerToken, { name: "attachment_list", arguments: {} }),
    ).rejects.toMatchObject({ status: 403 });
  });
});

test.each(["agent", "integration"] as const)(
  "Review context keeps the exact %s producer and PostgreSQL microsecond fallback ordering",
  async (source) => {
    await withOwnedResource(candidateReviewFixture, async (f) => {
      const store = createAttachmentStore(f.database, memObjs().objects, decodeText);
      const ids = [
        "ffffffff-ffff-4fff-8fff-ffffffffffff",
        "00000000-0000-4000-8000-000000000001",
        "00000000-0000-4000-8000-000000000002",
        "00000000-0000-4000-8000-000000000003",
      ];
      if (f.initial.authority.mode !== "build") throw Error("Owned Build authority missing");
      const files = [];
      for (const name of ["earlier", "later", "after-commit"])
        files.push(await upload(store, f.projectID, f.userID, `${name}.txt`, enc(name)));
      const review = {
        reviewId: f.reviewID,
        verificationId: f.verificationID,
        commitSha: f.commit,
        baseSha: "a".repeat(40),
      };
      for (const [i, us] of [101, 201, 301, 249].entries()) {
        const file = must(files[i === 3 ? 2 : i]);
        const auth = { ...f.initial.authority, ...(i === 3 ? { review } : {}) };
        const content = JSON.stringify({
          sources: [{ label: `Implementation reference ${i}`, content: attachmentMarkdown(file) }],
        });
        await f.database
          .client`INSERT INTO kabiro.agent_turn(id,command_id,project_id,ticket_id,change_id,created_by,input,authority,state,meta,created_at)
          VALUES(${must(ids[i])},${crypto.randomUUID()},${f.projectID},${f.ticketID},${f.changeID},${f.userID},${JSON.stringify({ kind: i === 3 ? "change-review" : "change-prompt" })}::jsonb,
            ${JSON.stringify(auth)}::jsonb,'stopped',${JSON.stringify({ inputDigest: "a".repeat(64), attachmentContexts: { admission: content } })}::jsonb,${`2100-01-01T00:00:00.000${us}Z`}::timestamptz)`;
      }
      if (source === "agent") {
        await f.database
          .client`UPDATE kabiro.agent_turn SET meta=meta || jsonb_build_object('committedSha', ${f.commit}::text, 'committedAt', '2100-01-01T00:00:00.000250Z') WHERE id=${must(ids[0])}`;
      } else {
        await f.database
          .client`UPDATE kabiro.agent_turn SET meta=meta - 'committedSha' WHERE id=${f.initial.id}`;
        await f.database
          .client`UPDATE kabiro.change SET head_sha=${f.commit}, meta=meta || jsonb_build_object('committedAt', '2100-01-01T00:00:00.000250Z', 'commitSource', 'integration') WHERE id=${f.changeID}`;
      }
      const record: AgentTurnRecord = {
        ...f.initial,
        id: crypto.randomUUID(),
        commandId: crypto.randomUUID(),
        command: {
          kind: "change-review",
          commandId: crypto.randomUUID(),
          reviewId: f.reviewID,
          changeId: f.changeID,
          ticketId: f.ticketID,
          projectId: f.projectID,
          conversationId: null,
          createdBy: f.userID,
        },
        authority: { ...f.initial.authority, review },
      };
      await f.database
        .client`INSERT INTO kabiro.agent_turn(id,command_id,project_id,ticket_id,change_id,created_by,input,authority,meta)
        VALUES(${record.id},${record.commandId},${f.projectID},${f.ticketID},${f.changeID},${f.userID},${JSON.stringify(record.command)}::jsonb,${JSON.stringify(record.authority)}::jsonb,${JSON.stringify({ inputDigest: "b".repeat(64) })}::jsonb)`;
      const turnsBefore = await f.database.client`SELECT id FROM kabiro.agent_turn ORDER BY id`;
      await f.database.client.begin((sql) => freezeAttachmentContextIn(sql, record));
      const frozen = await f.database.client.begin((sql) => attachmentContextIn(sql, record.id));
      const sel = must(files[source === "agent" ? 0 : 1]);
      expect(frozen).toContain(sel.id);
      for (const file of files) if (file.id !== sel.id) expect(frozen).not.toContain(file.id);
      expect([
        ...(await f.database.client<
          { id: string }[]
        >`SELECT attachment_id AS id FROM kabiro.attachment_reference WHERE reference_id=${record.id}`),
      ]).toEqual([{ id: sel.id }]);
      expect(await f.database.client`SELECT id FROM kabiro.agent_turn ORDER BY id`).toEqual(
        turnsBefore,
      );
    });
  },
  30_000,
);

test("cumulative storage does not block concurrent uploads and cleanup retains recent and uncertain bytes", async () => {
  await withOwnedResource(fixture, async (f) => {
    const mem = memObjs();
    let failDelete = false;
    const store = createAttachmentStore(
      f.database,
      {
        ...mem.objects,
        async remove(k) {
          if (failDelete) throw new Error("Injected uncertain deletion");
          await mem.objects.remove(k);
        },
      },
      emptyExtract,
    );
    const make = (n: number) => {
      const bytes = new Uint8Array(n).fill(65);
      return { bytes, input: makeInput(f.projectID, "reference.txt", bytes) };
    };
    const hist = 256 * store.limits.fileBytes;
    await f.database
      .client`INSERT INTO kabiro.attachment(id,project_id,owner_id,name,media_type,sha256,byte_length,reserved_bytes,state)
      SELECT gen_random_uuid(),${f.projectID},${f.userID},'existing-upload.txt','text/plain',${"a".repeat(64)},${store.limits.fileBytes},${store.limits.fileBytes},'uploading' FROM generate_series(1,256)`;
    const recent = make(60);
    await store.begin(f.userID, recent.input);
    await store.upload(f.userID, recent.input.id, recent.bytes);
    const contenders = [make(30), make(30)];
    expect(
      (await Promise.allSettled(contenders.map((i) => store.begin(f.userID, i.input)))).filter(
        (r) => r.status === "fulfilled",
      ),
    ).toHaveLength(2);
    expect(await reservedBytes(f.database, f.projectID)).toBe(hist + 120);
    await f.database
      .client`UPDATE kabiro.attachment SET created_at=now()-interval '2 days' WHERE id IN ${f.database.client(contenders.map((i) => i.input.id))}`;
    await store.sweep();
    expect(await reservedBytes(f.database, f.projectID)).toBe(hist + 60);
    expect((await store.metadata(f.userID, recent.input.id)).state).toBe("ready");
    await f.database
      .client`UPDATE kabiro.attachment SET created_at=now()-interval '2 days' WHERE id=${recent.input.id}`;
    failDelete = true;
    await expect(store.sweep()).rejects.toThrow("uncertain deletion");
    expect(await reservedBytes(f.database, f.projectID)).toBe(hist + 60);
    failDelete = false;
    await store.sweep();
    expect(await reservedBytes(f.database, f.projectID)).toBe(hist);
  });
});

test("concurrent upload claims serialize and authority loss fences both external writes and completed reads", async () => {
  await withOwnedResource(fixture, async (f) => {
    const mem = memObjs();
    const [processing, processed, reading, read] = [
      Promise.withResolvers<void>(),
      Promise.withResolvers<void>(),
      Promise.withResolvers<void>(),
      Promise.withResolvers<void>(),
    ];
    let conversions = 0;
    let blockRead = false;
    const bytes = enc("Fenced human reference");
    const input = makeInput(f.projectID, "reference.txt", bytes);
    const store = createAttachmentStore(
      f.database,
      {
        ...mem.objects,
        async read(k) {
          if (blockRead) {
            reading.resolve();
            await read.promise;
          }
          return mem.objects.read(k);
        },
      },
      async (data) => {
        conversions++;
        processing.resolve();
        await processed.promise;
        return decodeText(data);
      },
    );
    const revoke = () =>
      f.database
        .client`DELETE FROM kabiro.project_membership WHERE project_id=${f.projectID} AND user_id=${f.userID}`;
    const restore = () =>
      f.database
        .client`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by) VALUES(${f.projectID},${f.userID},'developer',${f.userID}) ON CONFLICT DO NOTHING`;
    try {
      await store.begin(f.userID, input);
      const rejected = store.upload(f.userID, input.id, bytes).then(
        () => null,
        (e: unknown) => e,
      );
      await processing.promise;
      await expect(store.upload(f.userID, input.id, bytes)).rejects.toMatchObject({ status: 409 });
      expect(conversions).toBe(1);
      await revoke();
      processed.resolve();
      expect(await rejected).toMatchObject({ status: 404 });
      expect(mem.blobs.size).toBe(0);
      await restore();
      expect((await store.upload(f.userID, input.id, bytes)).state).toBe("ready");
      expect(mem.blobs.size).toBe(1);
      blockRead = true;
      const pendingRead = store.read(f.userID, input.id).then(
        () => null,
        (e: unknown) => e,
      );
      await reading.promise;
      await revoke();
      read.resolve();
      expect(await pendingRead).toMatchObject({ status: 404 });
    } finally {
      processed.resolve();
      read.resolve();
      await restore();
    }
  });
});

test("feedback enforces the per-message attachment limit on the server, not the cumulative Thread", async () => {
  await withOwnedResource(candidateReviewFixture, async (f) => {
    const store = createAttachmentStore(f.database, memObjs().objects, emptyExtract);
    const review = createVisualReviewController(f.database);
    const firstThread = async () => must((await review.get(f.changeID, f.userID)).feedback[0]);
    const files: string[] = [];
    for (const name of ["First.txt", "Second.txt"])
      files.push(attachmentMarkdown(await upload(store, f.projectID, f.userID, name, enc("AB"))));
    await withEnv({ KABIRO_ATTACHMENT_MESSAGE_BYTES: "3" }, async () => {
      await expect(
        review.create(f.changeID, f.userID, {
          commandId: crypto.randomUUID(),
          kind: "thread",
          body: files.join("\n\n"),
        }),
      ).rejects.toMatchObject({ status: 409 });
      expect((await review.get(f.changeID, f.userID)).feedback).toHaveLength(0);
      const created = await review.create(f.changeID, f.userID, {
        commandId: crypto.randomUUID(),
        kind: "thread",
        body: files[0],
      });
      const thread = await firstThread();
      const reply = (body: string | undefined) =>
        review.update(f.changeID, f.userID, {
          commandId: crypto.randomUUID(),
          feedbackId: created.feedbackId,
          expectedVersion: thread.version,
          action: "reply",
          body,
        });
      await expect(reply(files.join("\n\n"))).rejects.toMatchObject({ status: 409 });
      expect((await firstThread()).messages).toHaveLength(1);
      await reply(files[1]);
      expect((await firstThread()).messages).toHaveLength(2);
    });
  });
});

test("startup refuses an empty replacement store and verifies an explicit transfer without rewriting file identities", async () => {
  await withOwnedResource(candidateReviewFixture, async (f) => {
    const directory = resolve(
      ".kabiro/test-results/object-storage-controllers",
      crypto.randomUUID(),
    );
    const original = memoryPrivateObjects();
    const replacement = memoryPrivateObjects();
    const attachments = createAttachmentStore(f.database, original, emptyExtract);
    const media = createReviewMedia(f.database, original);

    const data = enc("Retained original content.");
    const id = crypto.randomUUID();
    await attachments.begin(f.userID, {
      id,
      projectId: f.projectID,
      name: "original.txt",
      mediaType: "text/plain",
      bytes: data.length,
      sha256: objectDigest(data),
    });
    await attachments.upload(f.userID, id, data);
    const recordingID = await seedReviewMedia(f);
    await media.publish(recordingID, data, 500);
    const before = await attachments.metadata(f.userID, id);
    await expect(requireObjectStorage(f.database, directory, replacement)).rejects.toThrow(
      "Retained files are missing or changed",
    );
    expect(replacement.blobs.size).toBe(0);
    for (const [key, bytes] of original.blobs) await replacement.put(key, bytes, "text/plain");
    const videoKey = must(
      [...replacement.blobs.keys()].find((key) => key.endsWith(`/${recordingID}`)),
      "videoKey",
    );
    replacement.blobs.set(videoKey, new Uint8Array(data.length));
    await expect(requireObjectStorage(f.database, directory, replacement)).rejects.toThrow(
      "Retained files are missing or changed",
    );
    replacement.blobs.set(videoKey, data);

    const storedBlobText = await storeTextBlob(
      "attachment-text",
      "Large extracted attachment text offloaded to S3.\n".repeat(40),
      { objects: original },
    );
    const blobRef = JSON.parse(storedBlobText.slice("s3blob:v1:".length)) as BlobRef;
    await f.database
      .client`UPDATE kabiro.attachment SET text_content = ${storedBlobText} WHERE id = ${id}`;
    await expect(requireObjectStorage(f.database, directory, replacement)).rejects.toThrow(
      "Retained files are missing or changed",
    );
    const blobBytes = must(original.blobs.get(blobRef.key), "Missing original offloaded blob");
    replacement.blobs.set(blobRef.key, blobBytes);

    await requireObjectStorage(f.database, directory, replacement);
    const count = replacement.blobs.size;
    await requireObjectStorage(f.database, directory, replacement);
    expect(replacement.blobs.size).toBe(count);
    expect(await attachments.metadata(f.userID, id)).toEqual(before);
    expect(await createReviewMedia(f.database, replacement).bytes(recordingID)).toEqual(data);
  });
});

test("legacy QA files block startup without changing retained bytes or writing storage", async () => {
  await withOwnedResource(candidateReviewFixture, async (f) => {
    const directory = resolve(
      ".kabiro/test-results/object-storage-controllers",
      crypto.randomUUID(),
    );
    const legacy = resolve(directory, "review-media", crypto.randomUUID());
    const objects = memoryPrivateObjects();
    try {
      await mkdir(resolve(directory, "review-media"), { recursive: true });
      await writeFile(legacy, "Retained local QA content");
      await expect(requireObjectStorage(f.database, directory, objects)).rejects.toThrow(
        "Retained QA media still uses the old state volume",
      );
      expect(await readFile(legacy, "utf8")).toBe("Retained local QA content");
      expect(objects.blobs.size).toBe(0);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

test("review streaming rechecks access after object I/O and cancels a revoked response", async () => {
  await withOwnedResource(candidateReviewFixture, async (f) => {
    const objects = memoryPrivateObjects();
    const media = createReviewMedia(f.database, objects);
    const id = await seedReviewMedia(f);
    await media.publish(id, new Uint8Array([1, 2, 3]), 1000);
    let cancelled = false;
    objects.open = async () => {
      await f.database.client`DELETE FROM kabiro.project_membership
        WHERE project_id=${f.projectID} AND user_id=${f.userID}`;
      return new Response(
        new ReadableStream({
          cancel() {
            cancelled = true;
          },
        }),
        { headers: { "content-length": "3" } },
      );
    };
    await expect(media.read(f.changeID, f.userID, id, null)).rejects.toThrow();
    expect(cancelled).toBe(true);
  });
});

test("a recording claims its content before external writes and rejects a different staged retry", async () => {
  await withOwnedResource(candidateReviewFixture, async (f) => {
    const objects = memoryPrivateObjects();
    const media = createReviewMedia(f.database, objects);
    const writing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const original = objects.put;
    objects.put = async (...args) => {
      writing.resolve();
      await release.promise;
      await original(...args);
    };
    let first: Promise<unknown> | undefined;
    try {
      const id = await seedReviewMedia(f);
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
});

test("storeTextBlob and storeJsonBlob round-trip gzipped unique-key blobs against an S3 server", async () => {
  const bucket = "kabiro-blob-test";
  const objects = new Map<string, { data: Uint8Array; contentType: string }>();
  const requests: Array<{ method: string; key: string }> = [];
  await withMockHttpServer(
    async (request) => {
      const url = new URL(request.url);
      const prefix = `/${bucket}/`;
      if (!url.pathname.startsWith(prefix)) return new Response("Not Found", { status: 404 });
      const key = decodeURIComponent(url.pathname.slice(prefix.length));
      requests.push({ method: request.method, key });
      if (request.method === "GET") {
        const entry = objects.get(key);
        if (!entry) return new Response("Not Found", { status: 404 });
        return new Response(new Uint8Array(entry.data).buffer, {
          status: 200,
          headers: {
            "content-type": entry.contentType,
            "content-length": String(entry.data.byteLength),
          },
        });
      }
      if (request.method === "PUT") {
        if (request.headers.get("if-none-match") === "*" && objects.has(key))
          return new Response("Precondition Failed", { status: 412 });
        objects.set(key, {
          data: new Uint8Array(await request.arrayBuffer()),
          contentType: request.headers.get("content-type") ?? "application/octet-stream",
        });
        return new Response(null, { status: 200 });
      }
      if (request.method === "DELETE") {
        objects.delete(key);
        return new Response(null, { status: 204 });
      }
      return new Response("Method Not Allowed", { status: 405 });
    },
    async ({ url }) => {
      await withEnv(
        {
          KABIRO_OBJECT_S3_ENDPOINT: url,
          KABIRO_OBJECT_S3_BUCKET: bucket,
          KABIRO_OBJECT_S3_REGION: "garage",
          KABIRO_OBJECT_S3_ACCESS_KEY_ID: "GKtestaccesskey00000000000000000000",
          KABIRO_OBJECT_S3_SECRET_ACCESS_KEY: "0".repeat(64),
        },
        async () => {
          expect(objectStorageConfigured()).toBe(true);
          const textPayload =
            "Retained S3 text blob content for real HTTP presigned round-trip.\n".repeat(40);
          const storedText = await storeTextBlob("integration-text", textPayload);
          expect(storedText.startsWith("s3blob:v1:")).toBe(true);
          const textRef = JSON.parse(storedText.slice("s3blob:v1:".length)) as BlobRef;
          expect(isBlobRef(textRef)).toBe(true);
          expect(textRef.key).toMatch(
            /^kabiro-blobs\/v1\/integration-text\/[0-9a-f-]{36}-[a-f0-9]{16}\.gz$/,
          );
          expect(requests.filter((r) => r.key === textRef.key)).toEqual([
            { method: "PUT", key: textRef.key },
          ]);
          expect(objects.get(textRef.key)?.contentType).toBe("application/gzip");
          expect(await readTextBlob(storedText)).toBe(textPayload);

          const storedTextAgain = await storeTextBlob("integration-text", textPayload);
          const textRefAgain = JSON.parse(storedTextAgain.slice("s3blob:v1:".length)) as BlobRef;
          expect(textRefAgain.key).not.toBe(textRef.key);
          expect(await readTextBlob(storedTextAgain)).toBe(textPayload);

          const literalSmall = 's3blob:v1:{"$blob":"s3","key":"kabiro-blobs/v1/forged"}';
          const storedLiteralSmall = await storeTextBlob("integration-text", literalSmall);
          expect(storedLiteralSmall).toBe(`s3esc:v1:${literalSmall}`);
          expect(await readTextBlob(storedLiteralSmall)).toBe(literalSmall);

          const literalLarge = `s3blob:v1:${"literal-user-text-".repeat(40)}`;
          const storedLiteralLarge = await storeTextBlob("integration-text", literalLarge);
          expect(storedLiteralLarge.startsWith("s3blob:v1:")).toBe(true);
          expect(await readTextBlob(storedLiteralLarge)).toBe(literalLarge);

          const jsonPayload = {
            tools: Array.from({ length: 15 }, (_, index) => ({
              name: `mcp_tool_${index}`,
              description: "MCP tool schema verified over presigned HTTP S3.",
              inputSchema: {
                type: "object",
                properties: { id: { type: "string" } },
                required: ["id"],
              },
              digest: "a".repeat(64),
              readOnlyHint: true,
            })),
          };
          const storedJson = await storeJsonBlob("integration-json", jsonPayload);
          expect(isBlobRef(storedJson)).toBe(true);
          if (!isBlobRef(storedJson)) throw new Error("Expected BlobRef");
          expect(storedJson.key).toMatch(
            /^kabiro-blobs\/v1\/integration-json\/[0-9a-f-]{36}-[a-f0-9]{16}\.gz$/,
          );
          expect(objects.get(storedJson.key)?.contentType).toBe("application/gzip");
          expect(await readJsonBlob<typeof jsonPayload>(storedJson)).toEqual(jsonPayload);
          const storedJsonAgain = await storeJsonBlob("integration-json", jsonPayload);
          if (!isBlobRef(storedJsonAgain)) throw new Error("Expected BlobRef");
          expect(storedJsonAgain.key).not.toBe(storedJson.key);
          expect(objects.size).toBe(5);

          const tamper = (key: string) => {
            const existing = must(objects.get(key), "Missing stored JSON object");
            const data = existing.data.slice();
            data[0] = (data[0] ?? 0) ^ 0xff;
            objects.set(key, { ...existing, data });
          };
          tamper(storedJsonAgain.key);
          await expect(readJsonBlob(storedJsonAgain)).rejects.toThrow("integrity verification");
          tamper(storedJson.key);
          await expect(readJsonBlob(storedJson, { cache: createBlobLruCache() })).rejects.toThrow(
            "integrity verification",
          );
        },
      );
    },
  );
});

test("collectReferencedBlobKeys finds top-level JSONB, structured envelope, text prefix, and nested blob references in PostgreSQL", async () => {
  await withOwnedResource(candidateReviewFixture, async (f) => {
    const objects = memoryPrivateObjects();
    try {
      const bigPayload = { padding: "x".repeat(800) };
      const storeRef = async (prefix: string, value: unknown) => {
        const ref = await storeJsonBlob(prefix, value, { objects });
        if (!isBlobRef(ref)) throw new Error(`Expected BlobRef for ${prefix}`);
        return ref;
      };
      const [
        evidenceRef,
        pageRevsRef,
        caseSnapRef,
        reviewInputRef,
        sessionRef,
        transcriptRef,
        turnMetaRef,
      ] = await Promise.all([
        storeRef("review-evidence", [bigPayload]),
        storeRef("wiki-revisions", [bigPayload]),
        storeRef("learning-cases", bigPayload),
        storeRef("learning-review-inputs", [bigPayload]),
        storeRef("conversation-sessions", bigPayload),
        storeRef("conversation-transcripts", bigPayload),
        storeRef("turn-attachments", bigPayload),
      ]);
      const pageGenText = await storeTextBlob(
        "wiki-generated",
        "Generated wiki content.\n".repeat(40),
        { objects },
      );
      const attachmentText = await storeTextBlob(
        "attachment-text",
        "Attachment body.\n".repeat(40),
        { objects },
      );
      const pageGenRef = JSON.parse(pageGenText.slice("s3blob:v1:".length)) as BlobRef;
      const attachmentRef = JSON.parse(attachmentText.slice("s3blob:v1:".length)) as BlobRef;

      await f.database
        .client`UPDATE kabiro.candidate_review SET evidence = ${JSON.stringify(evidenceRef)}::jsonb WHERE id = ${f.reviewID}`;
      await f.database
        .client`INSERT INTO kabiro.knowledge_page(id,project_id,slug,title,current_body,generated_body,source_commit_sha,revisions,created_by)
        VALUES(${crypto.randomUUID()},${f.projectID},'gc-test','GC Test','inline',${pageGenText},${"a".repeat(40)},${JSON.stringify(pageRevsRef)}::jsonb,${f.userID})`;
      await f.database
        .client`INSERT INTO kabiro.attachment(id,project_id,owner_id,name,media_type,sha256,byte_length,reserved_bytes,state,text_content)
        VALUES(${crypto.randomUUID()},${f.projectID},${f.userID},'gc.txt','text/plain',${"a".repeat(64)},10,10,'ready',${attachmentText})`;
      await f.database
        .client`INSERT INTO kabiro.learning_case(id,project_id,reviewer_id,developer_only,activity,outcome,settled_at,snapshot,selected)
        VALUES(${`case:${crypto.randomUUID()}`},${f.projectID},${f.userID},false,'coding','failed',now(),${JSON.stringify({ targets: [], data: caseSnapRef })}::jsonb,true)`;
      await f.database
        .client`INSERT INTO kabiro.learning_review(id,project_id,developer_only,reviewer_id,rubric,model_id,state,input,owner_token,owner_expires_at)
        VALUES(${crypto.randomUUID()},${f.projectID},false,${f.userID},'r','m','completed',${JSON.stringify([{ id: "c1", activity: "coding", $cases: reviewInputRef }])}::jsonb,${crypto.randomUUID()},now())`;
      await f.database
        .client`UPDATE kabiro.ticket_conversation SET contexts = ${JSON.stringify([{ id: crypto.randomUUID(), archivedSession: sessionRef, transcript: transcriptRef }])}::jsonb WHERE ticket_id = ${f.ticketID}`;
      await f.database
        .client`UPDATE kabiro.agent_turn SET meta = meta || jsonb_build_object('attachmentContexts', ${JSON.stringify(turnMetaRef)}::jsonb) WHERE id = ${f.initial.id}`;

      const referenced = await collectReferencedBlobKeys(f.database);
      for (const expectedKey of [
        evidenceRef.key,
        pageRevsRef.key,
        pageGenRef.key,
        attachmentRef.key,
        caseSnapRef.key,
        reviewInputRef.key,
        sessionRef.key,
        transcriptRef.key,
        turnMetaRef.key,
      ])
        expect(referenced.has(expectedKey)).toBe(true);
    } finally {
      await f.database.client`DELETE FROM kabiro.attachment WHERE project_id = ${f.projectID}`;
      await f.database.client`DELETE FROM kabiro.knowledge_page WHERE project_id = ${f.projectID}`;
    }
  });
});
