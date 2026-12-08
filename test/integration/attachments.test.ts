import { expect, test } from "bun:test";
import { bindAttachmentReferencesIn } from "#db/attachment-binding";
import { drizzleTransaction } from "#db/client";
import { attachmentMarkdown } from "#domain/conversation/attachments";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { createReviewAdmission } from "../../apps/kabiro/src/agents/agent/review-admission";
import type { AgentTurnRecord } from "../../apps/kabiro/src/agents/agent/turn-record";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/agent/turn-store";
import {
  type AttachmentObjects,
  attachmentDigest,
} from "../../apps/kabiro/src/planning/attachments/objects";
import { createAttachmentRoutes } from "../../apps/kabiro/src/planning/attachments/routes";
import {
  attachmentContextIn,
  createAttachmentStore,
  freezeAttachmentContextIn,
} from "../../apps/kabiro/src/planning/attachments/store";
import { createAttachmentTools } from "../../apps/kabiro/src/planning/attachments/tools";
import { createVisualReviewController } from "../../apps/kabiro/src/coding/review/controller";
import type { KabiroServices } from "../../apps/kabiro/src/platform/server-functions/context";
import {
  type ServerResult,
  serverCall,
} from "../../apps/kabiro/src/platform/server-functions/result";
import { ownedBrowserJPEG } from "../fixtures/browser-image";
import { candidateReviewFixture } from "../fixtures/candidate-review";
import { buildModelID, fixture } from "../fixtures/change-agent-turns";
import {
  compiledKabiroEndpoint,
  decodeKabiroResponse as decodeResponse,
  kabiroFunctionRequest,
} from "../fixtures/server-functions";
import { fixtureValue } from "../fixtures/value";

const uid = () => crypto.randomUUID();
const must = <T>(v: T | undefined, label = "fixture") => fixtureValue(v, label);
const enc = (t: string) => new TextEncoder().encode(t);
const decodeText = async (data: Uint8Array) => ({
  text: new TextDecoder().decode(data),
  previews: [],
});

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
  id: extra.id ?? uid(),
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
  const id = uid();
  await db.client`INSERT INTO auth."user"(id,name,email,email_verified) VALUES(${id},${name},${`${id}@owned-attachment.test`},true)`;
  await db.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by) VALUES(${pid},${id},'product-contributor',${owner})`;
  return id;
}

async function claimDispatch(
  turns: ReturnType<typeof createAgentTurnStore>,
  writers: Awaited<ReturnType<typeof fixture>>["writers"],
  changeId: string,
  turnId: string,
  onPrep?: (id: string) => Promise<void>,
) {
  const owner = await turns.claimPending(turnId);
  if (!owner?.ownerToken) throw new Error("Owned turn lease missing");
  await writers.prepareAgent(changeId, owner.id);
  if (onPrep) await onPrep(owner.id);
  await turns.beginDispatch(owner.id, owner.ownerToken);
  return { id: owner.id, ownerToken: owner.ownerToken };
}

test("native Attachment functions preserve private upload identity, publication and current SQL authority", async () => {
  const f = await fixture();
  const store = createAttachmentStore(f.database, memObjs().objects, decodeText);
  const origin = "https://owned-attachments.test";
  try {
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
    const input = makeInput(f.projectID, "native.txt", bytes, "text/plain", { draftId: uid() });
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
    expect(await call("getAttachmentUsage", [f.projectID])).toMatchObject({
      usedBytes: bytes.byteLength * 2,
    });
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
    await expect(call("getAttachmentUsage", [f.projectID], other)).rejects.toMatchObject({
      status: 404,
    });
    expect(await call("getAttachmentMetadata", [input.id])).toMatchObject({
      id: input.id,
      sha256: input.sha256,
    });
  } finally {
    await f.dispose();
  }
});

test("private uploads, publication, exact Build snapshots and retained history use real PostgreSQL", async () => {
  const o = await fixture();
  const bytes = enc("The required confirmation code is 7319.");
  const { objects } = memObjs();
  const store = createAttachmentStore(o.database, objects, decodeText);
  try {
    const other = await addContributor(o.database, o.projectID, o.userID, "Other contributor");
    const input = makeInput(o.projectID, "reference.txt", bytes);
    await store.begin(o.userID, input);
    await o.database.client.begin((tx) =>
      bindAttachmentReferencesIn(drizzleTransaction(tx), {
        projectId: o.projectID,
        actorId: o.userID,
        kind: "ticket",
        referenceId: o.ticketID,
        content: `\`/api/attachments/${input.id}\`\n\n\`\`\`md\n![Example](/api/attachments/${uid()})\n\`\`\``,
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
      commandId: uid(),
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
    const owner = await claimDispatch(turns, o.writers, o.changeID, admitted.turn.id);
    await turns.settle(owner.id, owner.ownerToken, "completed", "Owned reference inspection");
    await o.database
      .client`UPDATE kabiro.change SET session_state='committed' WHERE id=${o.changeID}`;
    const followup = await adm.admit(o.changeID, o.userID, {
      kind: "change-prompt",
      commandId: uid(),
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
    expect((await store.usage(o.projectID, o.userID)).usedBytes).toBe(bytes.byteLength * 4);
    const origLimit = process.env["KABIRO_ATTACHMENT_FILE_BYTES"];
    try {
      process.env["KABIRO_ATTACHMENT_FILE_BYTES"] = "1";
      const reduced = createAttachmentStore(o.database, objects);
      expect(await (await reduced.read(other, input.id)).text()).toContain("7319");
      await expect(reduced.begin(o.userID, { ...input, id: uid() })).rejects.toMatchObject({
        status: 409,
      });
      expect((await reduced.metadata(o.userID, input.id)).state).toBe("ready");
    } finally {
      if (origLimit === undefined) delete process.env["KABIRO_ATTACHMENT_FILE_BYTES"];
      else process.env["KABIRO_ATTACHMENT_FILE_BYTES"] = origLimit;
    }
    await o.database
      .client`DELETE FROM kabiro.project_membership WHERE project_id=${o.projectID} AND user_id=${other}`;
    await expect(store.read(other, input.id)).rejects.toMatchObject({ status: 404 });
  } finally {
    await o.dispose();
  }
});

test("independent Review freezes human evidence comments for its exact candidate without inheriting later or stale references", async () => {
  const f = await candidateReviewFixture();
  const store = createAttachmentStore(f.database, memObjs().objects, decodeText);
  const tools = createAttachmentTools(f.database, store);
  const review = createVisualReviewController(f.database);
  const file = (name: string) =>
    upload(store, f.projectID, f.userID, name, enc(`Owned fixture evidence: ${name}`));
  const readTool = (t: { id: string; ownerToken: string }, id: string) =>
    tools.call(t.id, t.ownerToken, { name: "attachment_read", arguments: { id } });
  try {
    const current = await file("current-native-proof.txt");
    const stale = await file("previous-candidate-proof.txt");
    const staleFb = uid();
    await f.database
      .client`INSERT INTO kabiro.review_feedback(id,change_id,author_id,kind,commit_sha) VALUES(${staleFb},${f.changeID},${f.userID},'comment',${"a".repeat(40)})`;
    await f.database
      .client`INSERT INTO kabiro.review_message(id,feedback_id,author_id,body) VALUES(${uid()},${staleFb},${f.userID},${attachmentMarkdown(stale)})`;
    await review.create(f.changeID, f.userID, {
      commandId: uid(),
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
      commandId: uid(),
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
  } finally {
    await f.dispose();
  }
}, 30000);

test("feedback files and their human meaning reach only the selected correction and its independent review", async () => {
  const f = await candidateReviewFixture();
  const jpeg = new Uint8Array(Buffer.from(ownedBrowserJPEG, "base64"));
  const store = createAttachmentStore(f.database, memObjs().objects, async () => ({
    text: "",
    previews: [{ name: "Image", mediaType: "image/jpeg", data: jpeg }],
  }));
  const tools = createAttachmentTools(f.database, store);
  const readTool = (t: { id: string; ownerToken: string }, id: string) =>
    tools.call(t.id, t.ownerToken, { name: "attachment_read", arguments: { id } });
  try {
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
      commandId: uid(),
      kind: "thread",
      body: `Do NOT copy this negative example.\n\n${attachmentMarkdown(input)}`,
    });
    const view = await review.get(f.changeID, f.userID);
    const adm = createChangeAdmission(f.database, buildModelID);
    const corr = await review.dispatch(
      f.changeID,
      f.userID,
      {
        commandId: uid(),
        feedback: [{ id: must(thread.feedbackId), version: must(view.feedback[0]).version }],
      },
      async (sql, text, commandId) =>
        (await adm.admitIn(sql, f.changeID, f.userID, { kind: "change-prompt", commandId, text }))
          .turn.id,
    );
    const owner = await claimDispatch(
      f.turns,
      f.writers,
      f.changeID,
      must(corr.turnId),
      async (id) => {
        await f.database
          .client`UPDATE kabiro.change SET session_active_turn_id=${id},session_state='starting' WHERE id=${f.changeID}`;
      },
    );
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
    await expect(readTool(owner, uid())).rejects.toMatchObject({ status: 404 });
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
      commandId: uid(),
      text: "Finish the same correction without changing the reference.",
    });
    const prod = await claimDispatch(f.turns, f.writers, f.changeID, followup.turn.id);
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

    const commit = "e".repeat(40),
      verID = uid(),
      revID = uid();
    await f.database
      .client`INSERT INTO kabiro.change_commit_operation(id,change_id,runtime_attempt_id,sequence,commit_sha,idempotency_key,state,created_by,completed_at,meta)
      SELECT ${prod.id},id,runtime_attempt_id,2,${commit},${uid()},'succeeded',created_by,now(),
        jsonb_build_object('branchName',branch_name,'expectedParentSha',${f.commit}::text,'observedRemoteSha',${commit}::text,'commitMessage','Owned corrected candidate')
      FROM kabiro.change WHERE id=${f.changeID}`;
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
    const indep = await claimDispatch(f.turns, f.writers, f.changeID, revTurn.turn.id);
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
  } finally {
    await f.dispose();
  }
});

test.each(["agent", "integration"] as const)(
  "Review context keeps the exact %s producer and PostgreSQL microsecond fallback ordering",
  async (source) => {
    const f = await candidateReviewFixture();
    const store = createAttachmentStore(f.database, memObjs().objects, decodeText);
    const ids = [
      "ffffffff-ffff-4fff-8fff-ffffffffffff",
      "00000000-0000-4000-8000-000000000001",
      "00000000-0000-4000-8000-000000000002",
      "00000000-0000-4000-8000-000000000003",
    ];
    try {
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
          VALUES(${must(ids[i])},${uid()},${f.projectID},${f.ticketID},${f.changeID},${f.userID},${JSON.stringify({ kind: i === 3 ? "change-review" : "change-prompt" })}::jsonb,
            ${JSON.stringify(auth)}::jsonb,'stopped',${JSON.stringify({ inputDigest: "a".repeat(64), attachmentContexts: { admission: content } })}::jsonb,${`2100-01-01T00:00:00.000${us}Z`}::timestamptz)`;
      }
      const prodID = source === "agent" ? must(ids[0]) : uid();
      for (const [seq, id, commit] of [
        [2, prodID, f.commit],
        [3, uid(), "e".repeat(40)],
      ] as const)
        await f.database
          .client`INSERT INTO kabiro.change_commit_operation(id,change_id,runtime_attempt_id,sequence,commit_sha,idempotency_key,state,created_by,completed_at,source,meta)
          SELECT ${id},id,runtime_attempt_id,${seq},${commit},${uid()},'succeeded',created_by,
            ${seq === 2 ? "2100-01-01T00:00:00.000250Z" : "2100-01-01T00:00:00.000350Z"}::timestamptz,${source},
            jsonb_build_object('branchName',branch_name,'expectedParentSha',base_sha,'observedRemoteSha',${commit}::text,'commitMessage','Owned exact context')
          FROM kabiro.change WHERE id=${f.changeID}`;
      const record: AgentTurnRecord = {
        ...f.initial,
        id: uid(),
        commandId: uid(),
        command: {
          kind: "change-review",
          commandId: uid(),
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
    } finally {
      await f.dispose();
    }
  },
  30000,
);

test("cumulative storage does not block concurrent uploads and cleanup retains recent and uncertain bytes", async () => {
  const f = await fixture();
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
    async () => ({ text: "", previews: [] }),
  );
  const make = (n: number) => {
    const bytes = new Uint8Array(n).fill(65);
    return { bytes, input: makeInput(f.projectID, "reference.txt", bytes) };
  };
  try {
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
    expect((await store.usage(f.projectID, f.userID)).usedBytes).toBe(hist + 120);
    await f.database
      .client`UPDATE kabiro.attachment SET created_at=now()-interval '2 days' WHERE id IN ${f.database.client(contenders.map((i) => i.input.id))}`;
    await store.sweep();
    expect((await store.usage(f.projectID, f.userID)).usedBytes).toBe(hist + 60);
    expect((await store.metadata(f.userID, recent.input.id)).state).toBe("ready");
    await f.database
      .client`UPDATE kabiro.attachment SET created_at=now()-interval '2 days' WHERE id=${recent.input.id}`;
    failDelete = true;
    await expect(store.sweep()).rejects.toThrow("uncertain deletion");
    expect((await store.usage(f.projectID, f.userID)).usedBytes).toBe(hist + 60);
    failDelete = false;
    await store.sweep();
    expect((await store.usage(f.projectID, f.userID)).usedBytes).toBe(hist);
  } finally {
    await f.dispose();
  }
});

test("concurrent upload claims serialize and authority loss fences both external writes and completed reads", async () => {
  const f = await fixture();
  const mem = memObjs();
  const processing = Promise.withResolvers<void>(),
    processed = Promise.withResolvers<void>(),
    reading = Promise.withResolvers<void>(),
    read = Promise.withResolvers<void>();
  let conversions = 0,
    blockRead = false;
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
    await f.dispose();
  }
});

test("feedback enforces the per-message attachment limit on the server, not the cumulative Thread", async () => {
  const f = await candidateReviewFixture();
  const prev = process.env["KABIRO_ATTACHMENT_MESSAGE_BYTES"];
  const store = createAttachmentStore(f.database, memObjs().objects, async () => ({
    text: "",
    previews: [],
  }));
  const review = createVisualReviewController(f.database);
  const firstThread = async () => must((await review.get(f.changeID, f.userID)).feedback[0]);
  try {
    const files = [];
    for (const name of ["First.txt", "Second.txt"])
      files.push(attachmentMarkdown(await upload(store, f.projectID, f.userID, name, enc("AB"))));
    process.env["KABIRO_ATTACHMENT_MESSAGE_BYTES"] = "3";
    await expect(
      review.create(f.changeID, f.userID, {
        commandId: uid(),
        kind: "thread",
        body: files.join("\n\n"),
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect((await review.get(f.changeID, f.userID)).feedback).toHaveLength(0);
    const created = await review.create(f.changeID, f.userID, {
      commandId: uid(),
      kind: "thread",
      body: files[0],
    });
    const thread = await firstThread();
    const reply = (body: string | undefined) =>
      review.update(f.changeID, f.userID, {
        commandId: uid(),
        feedbackId: created.feedbackId,
        expectedVersion: thread.version,
        action: "reply",
        body,
      });
    await expect(reply(files.join("\n\n"))).rejects.toMatchObject({ status: 409 });
    expect((await firstThread()).messages).toHaveLength(1);
    await reply(files[1]);
    expect((await firstThread()).messages).toHaveLength(2);
  } finally {
    if (prev === undefined) delete process.env["KABIRO_ATTACHMENT_MESSAGE_BYTES"];
    else process.env["KABIRO_ATTACHMENT_MESSAGE_BYTES"] = prev;
    await f.dispose();
  }
});
