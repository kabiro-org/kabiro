import { afterAll, beforeAll, expect, test } from "bun:test";
import postgres from "postgres";
import { bindAttachmentReferencesIn } from "#db/attachment-binding";
import { drizzleTransaction } from "#db/client";
import { appendTicketAuthoringIn } from "#db/ticket-authoring";
import { attachmentIDs, attachmentMarkdown } from "#domain/conversation";
import type { AgentTurnRecord } from "../../apps/kabiro/src/agents/agent/turn-record";
import {
  assertMessageAttachmentsIn,
  attachmentContextIn,
  createAttachmentStore,
  freezeAttachmentContextIn,
  freezeFeedbackAttachmentsIn,
} from "../../apps/kabiro/src/planning/attachments/store";
import { attachmentDigest } from "../../apps/kabiro/src/planning/attachments/store-context";
import { type BlobRef, readJsonBlob } from "../../apps/kabiro/src/platform/storage/objects";
import { attachmentReferenceCases } from "../fixtures/attachment-files";
import { seedProjectGraph, withOwnedResource } from "../fixtures/integration-helpers";
import { ownedPostgresServer, ownedTestDatabase } from "../fixtures/postgres-server";
import { memoryPrivateObjects } from "../fixtures/private-objects";

const enc = (s: string) => new TextEncoder().encode(s);
async function reservedBytes(sql: postgres.Sql, projectID: string) {
  const [row] = await sql<
    { used: number }[]
  >`SELECT COALESCE(sum(reserved_bytes),0)::float8 AS used FROM kabiro.attachment WHERE project_id=${projectID} AND state<>'deleted'`;
  return row?.used ?? 0;
}

let server: Awaited<ReturnType<typeof ownedPostgresServer>>;
beforeAll(async () => {
  const inherited = process.env["KABIRO_TEST_POSTGRES"];
  server = inherited
    ? { identity: JSON.parse(inherited), dispose: async () => {} }
    : await ownedPostgresServer();
}, 60_000);
afterAll(async () => {
  await server?.dispose();
});

const withStore = <T>(run: (f: Awaited<ReturnType<typeof realPostgres>>) => Promise<T>) =>
  withOwnedResource(realPostgres, run);

async function realPostgres() {
  const owned = await ownedTestDatabase(server.identity, crypto.randomUUID());
  const client = postgres(owned.url, { max: 4 });
  const database = {
    client,
    db: drizzleTransaction(client),
    coordination: () => postgres(owned.url, { max: 1, idle_timeout: 0 }),
  };
  let userID: string;
  let otherID: string;
  let projectID: string;
  let otherProjectID: string;
  let ticketID: string;
  try {
    const first = await seedProjectGraph(client, {
      userName: "Owned attachment contributor",
      projectName: "Attachment proof",
      membership: { role: "developer", manageProject: false },
      ticket: { title: "Attachment proof" },
    });
    userID = first.userId;
    projectID = first.projectId;
    ticketID = first.ticketId ?? "";
    otherProjectID = (
      await seedProjectGraph(client, {
        existingUserId: userID,
        projectName: "Attachment proof",
        membership: { role: "developer", manageProject: false },
      })
    ).projectId;
    otherID = crypto.randomUUID();
    await client`INSERT INTO auth."user"(id,name,email,email_verified) VALUES(${otherID},'Owned attachment contributor',${`${otherID}@attachments.test`},true)`;
    await client`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by) VALUES(${projectID},${otherID},'developer',${userID}),(${otherProjectID},${otherID},'developer',${userID})`;
  } catch (cause) {
    await client.end({ timeout: 2 });
    await owned.dispose();
    throw cause;
  }
  const objects = memoryPrivateObjects();
  const store = createAttachmentStore(database, objects, async (bytes) => ({
    text: new TextDecoder().decode(bytes),
    previews: [],
  }));
  const input = (text = "Owned reference", projectId = projectID) => {
    const bytes = enc(text);
    return {
      bytes,
      file: {
        id: crypto.randomUUID(),
        projectId,
        name: "reference.txt",
        mediaType: "text/plain" as const,
        bytes: bytes.length,
        sha256: attachmentDigest(bytes),
      },
    };
  };
  const upload = async (text = "Owned reference", projectId = projectID) => {
    const item = input(text, projectId);
    await store.begin(userID, item.file);
    await store.upload(userID, item.file.id, item.bytes);
    return item;
  };
  return {
    database,
    sql: client,
    userID,
    otherID,
    projectID,
    otherProjectID,
    ticketID,
    objects,
    store,
    input,
    upload,
    dispose: async () => {
      await client.end({ timeout: 2 });
      await owned.dispose();
    },
  };
}

test("native publication parses the feature corpus and rejects private, unpublished and cross-Project files", async () => {
  await withStore(async (f) => {
    const { sql } = f;
    const { file } = await f.upload();
    for (const { content, ids } of attachmentReferenceCases(file.id)) {
      const target = crypto.randomUUID();
      expect(attachmentIDs(content)).toEqual(ids);
      await sql.begin((tx) =>
        bindAttachmentReferencesIn(drizzleTransaction(tx), {
          projectId: f.projectID,
          actorId: f.userID,
          kind: "ticket",
          referenceId: target,
          content,
          shared: false,
        }),
      );
      const rows = await sql<
        { id: string }[]
      >`SELECT attachment_id AS id FROM kabiro.attachment_reference WHERE reference_id=${target}`;
      expect(
        rows.map((r) => r.id),
        content,
      ).toEqual(ids);
    }
    const pending = f.input();
    await f.store.begin(f.userID, pending.file);
    const foreign = await f.upload("Foreign reference", f.otherProjectID);
    for (const [actor, item] of [
      [f.otherID, file],
      [f.userID, pending.file],
      [f.userID, foreign.file],
    ] as const) {
      const md = attachmentMarkdown(item);
      await expect(
        sql.begin((tx) =>
          appendTicketAuthoringIn(drizzleTransaction(tx), {
            ticketId: f.ticketID,
            createdBy: actor,
            title: "Attachment proof",
            description: "",
            canonicalContent: md,
            requirement: { id: crypto.randomUUID(), ordinal: 1 },
          }),
        ),
      ).rejects.toMatchObject({ code: "23514" });
    }
    await expect(f.store.metadata(f.otherID, file.id)).rejects.toMatchObject({ status: 404 });
    const revision = crypto.randomUUID(),
      content = attachmentMarkdown(file);
    await sql.begin((tx) =>
      appendTicketAuthoringIn(drizzleTransaction(tx), {
        ticketId: f.ticketID,
        createdBy: f.userID,
        title: "Attachment proof",
        description: "",
        canonicalContent: content,
        requirement: { id: revision, ordinal: 1 },
      }),
    );
    expect(await f.store.metadata(f.otherID, file.id)).toMatchObject({
      id: file.id,
      state: "ready",
    });
    expect(
      await sql`SELECT attachment_id FROM kabiro.attachment_reference WHERE kind='requirement' AND reference_id=${revision}`,
    ).toHaveLength(1);
    await sql`DELETE FROM kabiro.project_membership WHERE project_id=${f.projectID} AND user_id=${f.otherID}`;
    await expect(f.store.metadata(f.otherID, file.id)).rejects.toMatchObject({ status: 404 });
  });
});

test("store intent retains exact identity and Project binding", async () => {
  await withStore(async (f) => {
    const item = f.input();
    const results = await Promise.all([
      f.store.begin(f.userID, item.file),
      f.store.begin(f.userID, item.file),
    ]);
    expect(results).toEqual([results[0], results[0]]);
    expect(await f.sql`SELECT id FROM kabiro.attachment WHERE id=${item.file.id}`).toHaveLength(1);
    for (const change of [
      { name: "changed.txt" },
      { draftId: crypto.randomUUID() },
      { sha256: "f".repeat(64) },
    ])
      await expect(f.store.begin(f.userID, { ...item.file, ...change })).rejects.toMatchObject({
        status: 409,
      });
    await f.store.upload(f.userID, item.file.id, item.bytes);
    await f.sql.begin((tx) =>
      assertMessageAttachmentsIn(tx, f.projectID, f.userID, attachmentMarkdown(item.file)),
    );
    await expect(
      f.sql.begin((tx) =>
        assertMessageAttachmentsIn(tx, f.otherProjectID, f.userID, attachmentMarkdown(item.file)),
      ),
    ).rejects.toMatchObject({ status: 409 });
    expect(await reservedBytes(f.sql, f.projectID)).toBe(item.bytes.length * 2);
  });
});

test("upload claims, recorded manifests and revocation fence conversion and storage publication", async () => {
  await withStore(async (f) => {
    const { sql } = f;
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    let conversions = 0,
      rejectWrite = true;
    const item = f.input("Fenced reference");
    const store = createAttachmentStore(
      f.database,
      {
        ...f.objects,
        async put(key, bytes, mediaType) {
          const [intent] = await sql<
            { objects: Array<{ key: string }> }[]
          >`SELECT objects FROM kabiro.attachment WHERE id=${item.file.id}`;
          expect(intent?.objects.some((p) => p.key === key)).toBe(true);
          if (rejectWrite) throw new Error("Owned storage outage");
          await f.objects.put(key, bytes, mediaType);
        },
      },
      async (bytes) => {
        conversions++;
        entered.resolve();
        await release.promise;
        return {
          text: new TextDecoder().decode(bytes),
          previews: [
            { name: "Owned preview", mediaType: "image/jpeg", data: new Uint8Array([42]) },
          ],
        };
      },
    );
    try {
      await store.begin(f.userID, item.file);
      const pending = store.upload(f.userID, item.file.id, item.bytes).then(
        () => null,
        (c: unknown) => c,
      );
      await entered.promise;
      await expect(store.upload(f.userID, item.file.id, item.bytes)).rejects.toMatchObject({
        status: 409,
      });
      expect(conversions).toBe(1);
      await sql`DELETE FROM kabiro.project_membership WHERE project_id=${f.projectID} AND user_id=${f.userID}`;
      release.resolve();
      expect(await pending).toMatchObject({ status: 404 });
      expect(f.objects.blobs.size).toBe(0);
      await sql`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by) VALUES(${f.projectID},${f.userID},'developer',${f.userID})`;
      await expect(store.upload(f.userID, item.file.id, item.bytes)).rejects.toMatchObject({
        status: 409,
      });
      const [failed] = await sql<
        { objects: unknown[]; text_content: string; upload_token: string | null }[]
      >`
        SELECT objects,text_content,upload_token FROM kabiro.attachment WHERE id=${item.file.id}`;
      expect(failed?.objects).toHaveLength(2);
      expect(failed?.upload_token).toBeNull();
      const changed = createAttachmentStore(f.database, f.objects, async () => ({
        text: "Changed conversion",
        previews: [],
      }));
      await expect(changed.upload(f.userID, item.file.id, item.bytes)).rejects.toThrow(
        "different recorded processing result",
      );
      rejectWrite = false;
      expect(await store.upload(f.userID, item.file.id, item.bytes)).toMatchObject({
        state: "ready",
        pages: 1,
      });
      expect(f.objects.blobs.size).toBe(2);
      expect(await (await store.read(f.userID, item.file.id)).text()).toBe("Fenced reference");
    } finally {
      release.resolve();
    }
  });
});

test("publication rejects expired or reclaimed upload leases without clearing another publisher's token", async () => {
  await withStore(async (f) => {
    const { sql } = f;
    for (const mode of ["expired", "reclaimed"] as const) {
      const item = f.input(mode),
        replacement = crypto.randomUUID();
      const store = createAttachmentStore(
        f.database,
        {
          ...f.objects,
          async put(key, bytes, mediaType) {
            await f.objects.put(key, bytes, mediaType);
            if (mode === "expired")
              await sql`UPDATE kabiro.attachment SET upload_expires_at=clock_timestamp()-interval '1 second' WHERE id=${item.file.id}`;
            else
              await sql`UPDATE kabiro.attachment SET upload_token=${replacement},upload_expires_at=clock_timestamp()+interval '90 seconds' WHERE id=${item.file.id}`;
          },
        },
        async () => ({ text: "", previews: [] }),
      );
      await store.begin(f.userID, item.file);
      await expect(store.upload(f.userID, item.file.id, item.bytes)).rejects.toThrow(
        "publication is no longer current",
      );
      const [row] =
        await sql`SELECT state,upload_token,completed_at FROM kabiro.attachment WHERE id=${item.file.id}`;
      expect(row).toMatchObject({
        state: mode === "expired" ? "failed" : "uploading",
        upload_token: mode === "expired" ? null : replacement,
        completed_at: null,
      });
    }
  });
});

test("a protected read rechecks SQL authority after object I/O without holding a revocation lock", async () => {
  await withStore(async (f) => {
    const { file } = await f.upload("Recheck after object I/O");
    const store = createAttachmentStore(f.database, {
      ...f.objects,
      async read(key) {
        const bytes = await f.objects.read(key);
        await f.sql`DELETE FROM kabiro.project_membership WHERE project_id=${f.projectID} AND user_id=${f.userID}`;
        return bytes;
      },
    });
    await expect(store.read(f.userID, file.id)).rejects.toMatchObject({ status: 404 });
  });
});

test("sweep retains native references, recent uploads and active leases and accounts uncertain deletion until retry", async () => {
  await withStore(async (f) => {
    const { sql } = f;
    let rejectDelete = true;
    const recent = await f.upload("Recent"),
      published = await f.upload("Published"),
      deleted = await f.upload("Delete");
    const leased = f.input("Lease");
    await f.store.begin(f.userID, leased.file);
    await sql.begin((tx) =>
      bindAttachmentReferencesIn(drizzleTransaction(tx), {
        projectId: f.projectID,
        actorId: f.userID,
        kind: "ticket",
        referenceId: f.ticketID,
        content: attachmentMarkdown(published.file),
        shared: true,
      }),
    );
    await sql`UPDATE kabiro.attachment SET created_at=now()-interval '2 days' WHERE id<>${recent.file.id}`;
    await sql`UPDATE kabiro.attachment SET upload_token=${crypto.randomUUID()},upload_expires_at=now()+interval '1 day' WHERE id=${leased.file.id}`;
    const store = createAttachmentStore(f.database, {
      ...f.objects,
      async remove(key) {
        if (rejectDelete) throw new Error("Owned uncertain deletion");
        await f.objects.remove(key);
      },
    });
    const before = await reservedBytes(sql, f.projectID);
    await expect(store.sweep()).rejects.toThrow("Owned uncertain deletion");
    expect(await reservedBytes(sql, f.projectID)).toBe(before);
    expect(
      await sql`SELECT id FROM kabiro.attachment WHERE id=${deleted.file.id} AND state='deleting'`,
    ).toHaveLength(1);
    rejectDelete = false;
    await store.sweep();
    expect(await reservedBytes(sql, f.projectID)).toBe(before - deleted.bytes.length * 2);
    expect(await store.metadata(f.userID, recent.file.id)).toMatchObject({ state: "ready" });
    expect(await store.metadata(f.userID, published.file.id)).toMatchObject({ state: "ready" });
    expect(await store.metadata(f.userID, leased.file.id)).toMatchObject({ state: "uploading" });
    await expect(store.metadata(f.userID, deleted.file.id)).rejects.toMatchObject({ status: 404 });
    expect(f.objects.blobs.size).toBe(2);
  });
});

test("attachment context pins authored sources to the exact turn and feedback source without sharing private conversation files", async () => {
  await withStore(async (f) => {
    const { sql } = f;
    const first = await f.upload("First reference"),
      later = await f.upload("Later reference"),
      isolated = await f.upload("Another private context"),
      assistant = await f.upload("Assistant reference");
    const conversationID = crypto.randomUUID(),
      contextID = crypto.randomUUID();
    await sql`INSERT INTO kabiro.ticket_conversation(id,project_id,created_by) VALUES(${conversationID},${f.projectID},${f.userID})`;
    const insertTurn = (r: AgentTurnRecord, digest: string) =>
      sql`INSERT INTO kabiro.agent_turn(id,command_id,project_id,conversation_id,created_by,input,authority,meta)
        VALUES(${r.id},${r.commandId},${f.projectID},${conversationID},${f.userID},${JSON.stringify(r.command)}::jsonb,${JSON.stringify(r.authority)}::jsonb,${JSON.stringify({ inputDigest: digest })}::jsonb)`;
    const record: AgentTurnRecord = {
      id: crypto.randomUUID(),
      commandId: crypto.randomUUID(),
      state: "pending",
      ownerToken: null,
      ownerExpiresAt: null,
      outcomeSummary: null,
      command: {
        kind: "project-message",
        commandId: crypto.randomUUID(),
        projectId: f.projectID,
        createdBy: f.userID,
        ticketId: null,
        conversationId: conversationID,
        contextId: contextID,
        text: `Read the first reference.\n${attachmentMarkdown(first.file)}`,
      },
      authority: {
        mode: "plan",
        conversationVersion: 1,
        modelId: "no-model-call",
        skillRevisionIds: [],
        requiredSkillRevisionIds: [],
      },
    };
    await insertTurn(record, "a".repeat(64));
    await expect(
      sql.begin(async (tx) => {
        await freezeAttachmentContextIn(tx, record);
        throw new Error("Owned admission rollback");
      }),
    ).rejects.toThrow("Owned admission rollback");
    expect(
      await sql`SELECT id FROM kabiro.agent_turn WHERE id=${record.id} AND COALESCE(meta->'attachmentContexts', '{}'::jsonb) <> '{}'::jsonb`,
    ).toHaveLength(0);
    expect(
      await sql`SELECT attachment_id FROM kabiro.attachment_reference WHERE reference_id=${record.id}`,
    ).toHaveLength(0);
    await sql.begin((tx) => freezeAttachmentContextIn(tx, record));
    const before = await sql.begin((tx) => attachmentContextIn(tx, record.id));
    for (const [ordinal, actor, file, context] of [
      [1, "user", later.file, contextID],
      [2, "user", isolated.file, crypto.randomUUID()],
      [3, "project-agent", assistant.file, contextID],
      [4, "user", isolated.file, null],
    ] as const)
      await sql`INSERT INTO kabiro.conversation_entry(id,conversation_id,ordinal,kind,actor,mode,body,payload,created_by)
        VALUES(${crypto.randomUUID()},${conversationID},${ordinal},'user-message',${actor},'plan',${attachmentMarkdown(file)},${JSON.stringify({ contextId: context })}::jsonb,${f.userID})`;
    expect(await sql.begin((tx) => attachmentContextIn(tx, record.id))).toBe(before);
    expect(before).toContain(first.file.id);
    expect(before).not.toContain(later.file.id);
    if (record.command.kind !== "project-message")
      throw Error("Owned conversation request missing");
    const next: AgentTurnRecord = {
      ...record,
      id: crypto.randomUUID(),
      commandId: crypto.randomUUID(),
      command: { ...record.command, text: "Read the selected private context." },
    };
    await sql`UPDATE kabiro.agent_turn SET state='stopped' WHERE id=${record.id}`;
    await insertTurn(next, "b".repeat(64));
    await sql.begin((tx) => freezeAttachmentContextIn(tx, next));
    const selected = await sql.begin((tx) => attachmentContextIn(tx, next.id));
    expect(selected).toContain(later.file.id);
    for (const absent of [first.file.id, isolated.file.id, assistant.file.id])
      expect(selected).not.toContain(absent);
    expect(await sql`SELECT id FROM kabiro.agent_turn`).toHaveLength(2);
    expect(
      await sql`SELECT attachment_id FROM kabiro.attachment_reference WHERE reference_id=${next.id} AND shared`,
    ).toHaveLength(0);
    await expect(f.store.metadata(f.otherID, first.file.id)).rejects.toMatchObject({ status: 404 });
    await expect(f.store.metadata(f.otherID, later.file.id)).rejects.toMatchObject({ status: 404 });
    await sql.begin(async (tx) => {
      await freezeFeedbackAttachmentsIn(tx, record.id, f.projectID, f.userID, [
        { body: attachmentMarkdown(later.file) },
      ]);
      await freezeFeedbackAttachmentsIn(tx, record.id, f.projectID, f.userID, [
        { body: attachmentMarkdown(first.file) },
      ]);
    });
    const [feedbackRow] = await sql<
      { attachmentContexts: Record<string, string> | BlobRef }[]
    >`SELECT meta->'attachmentContexts' AS "attachmentContexts" FROM kabiro.agent_turn WHERE id=${record.id}`;
    const contexts = feedbackRow
      ? await readJsonBlob<Record<string, string>>(feedbackRow.attachmentContexts)
      : {};
    expect(contexts["feedback"]).toContain(later.file.id);
    expect(contexts["feedback"]).not.toContain(first.file.id);
  });
});

test("Build context reads the approved requirement revision rather than the latest document", async () => {
  await withStore(async (f) => {
    const { sql } = f;
    const approved = await f.upload("Approved requirement"),
      newer = await f.upload("Unapproved edit");
    const requirementID = crypto.randomUUID(),
      newerRequirementID = crypto.randomUUID(),
      changeID = crypto.randomUUID();
    for (const [ordinal, id, file] of [
      [1, requirementID, approved.file],
      [2, newerRequirementID, newer.file],
    ] as const) {
      const content = attachmentMarkdown(file);
      await sql`INSERT INTO kabiro.ticket_revision(id,ticket_id,kind,ordinal,canonical_content,content_digest,created_by)
        VALUES(${id},${f.ticketID},'requirement',${ordinal},${content},${attachmentDigest(enc(content))},${f.userID})`;
    }
    await sql`UPDATE kabiro.ticket SET approved_requirement_revision_id=${requirementID},requirement_approved_by=${f.userID},requirement_approved_at=now() WHERE id=${f.ticketID}`;
    await sql`INSERT INTO kabiro.change(id,project_id,ticket_id,approved_requirement_revision_id,branch_name,base_sha,state,created_by)
      VALUES(${changeID},${f.projectID},${f.ticketID},${requirementID},'kabiro/change-0123456789ab',${"a".repeat(40)},'starting',${f.userID})`;
    const latest = attachmentMarkdown(newer.file);
    await sql`INSERT INTO kabiro.ticket_revision(id,ticket_id,kind,ordinal,canonical_content,content_digest,meta,created_by)
      VALUES(${crypto.randomUUID()},${f.ticketID},'document',1,${latest},${attachmentDigest(enc(latest))},${JSON.stringify({ title: "Unapproved edit", description: "", inputDigest: "b".repeat(64) })}::jsonb,${f.userID})`;
    const conversationID = crypto.randomUUID();
    await sql`INSERT INTO kabiro.ticket_conversation(id,project_id,ticket_id,created_by) VALUES(${conversationID},${f.projectID},${f.ticketID},${f.userID})`;
    for (const [ordinal, actor, file, payload] of [
      [1, "user", approved.file, {}],
      [2, "user", newer.file, { contextId: crypto.randomUUID() }],
      [3, "project-agent", newer.file, {}],
    ] as const)
      await sql`INSERT INTO kabiro.conversation_entry(id,conversation_id,ordinal,kind,actor,mode,body,payload,created_by)
        VALUES(${crypto.randomUUID()},${conversationID},${ordinal},'user-message',${actor},'build',${attachmentMarkdown(file)},${JSON.stringify(payload)}::jsonb,${f.userID})`;
    const insertBuildTurn = (r: AgentTurnRecord, digest: string) =>
      sql`INSERT INTO kabiro.agent_turn(id,command_id,project_id,ticket_id,change_id,created_by,input,authority,meta)
        VALUES(${r.id},${r.commandId},${f.projectID},${f.ticketID},${changeID},${f.userID},${JSON.stringify(r.command)}::jsonb,${JSON.stringify(r.authority)}::jsonb,${JSON.stringify({ inputDigest: digest })}::jsonb)`;
    const record: AgentTurnRecord = {
      id: crypto.randomUUID(),
      commandId: crypto.randomUUID(),
      state: "pending",
      ownerToken: null,
      ownerExpiresAt: null,
      outcomeSummary: null,
      command: {
        kind: "change-prompt",
        commandId: crypto.randomUUID(),
        projectId: f.projectID,
        createdBy: f.userID,
        ticketId: f.ticketID,
        conversationId: null,
        changeId: changeID,
        text: "Inspect the pinned requirement and the selected human Ticket chat.",
      },
      authority: {
        mode: "build",
        conversationVersion: null,
        requirementRevisionId: requirementID,
        modelId: "no-model-call",
        skillRevisionIds: [],
        requiredSkillRevisionIds: [],
      },
    };
    await insertBuildTurn(record, "a".repeat(64));
    await sql.begin((tx) => freezeAttachmentContextIn(tx, record));
    const frozen = await sql.begin((tx) => attachmentContextIn(tx, record.id));
    expect(frozen).toContain(approved.file.id);
    expect(frozen).toContain("Human Ticket chat, preserve its meaning");
    expect(frozen).not.toContain(newer.file.id);
    await sql`UPDATE kabiro.agent_turn SET state='stopped' WHERE id=${record.id}`;
    if (record.command.kind !== "change-prompt") throw new Error("Expected change-prompt");
    const followup: AgentTurnRecord = {
      ...record,
      id: crypto.randomUUID(),
      commandId: crypto.randomUUID(),
      command: {
        ...record.command,
        commandId: crypto.randomUUID(),
        text: `Compare the new reference.\n${attachmentMarkdown(newer.file)}`,
      },
    };
    await insertBuildTurn(followup, "b".repeat(64));
    await sql.begin((tx) => freezeAttachmentContextIn(tx, followup));
    const continued = await sql.begin((tx) => attachmentContextIn(tx, followup.id));
    expect(continued).toContain(approved.file.id);
    expect(continued).toContain(newer.file.id);
    expect(await sql.begin((tx) => attachmentContextIn(tx, record.id))).toBe(frozen);
  });
});

test("attachment store persists textCharacters, memoizes storage setting, parallelizes uploads/sweeps, and returns sweep boolean", async () => {
  await withStore(async (f) => {
    let storageQueries = 0;
    const origUnsafe = f.sql.unsafe.bind(f.sql);
    const trackedClient = new Proxy(f.sql, {
      get(target, prop, receiver) {
        if (prop === "unsafe") {
          return (
            query: string,
            ...rest: Parameters<typeof target.unsafe> extends [string, ...infer R] ? R : never
          ) => {
            if (query.includes("installation_setting")) storageQueries++;
            return origUnsafe(query, ...rest);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const trackedDatabase = {
      ...f.database,
      client: trackedClient,
      db: drizzleTransaction(trackedClient),
    };

    let inFlightPuts = 0;
    let maxInFlightPuts = 0;
    let inFlightDeletes = 0;
    let maxInFlightDeletes = 0;
    const store = createAttachmentStore(
      trackedDatabase,
      {
        async put(key, data, mediaType) {
          inFlightPuts++;
          maxInFlightPuts = Math.max(maxInFlightPuts, inFlightPuts);
          await Bun.sleep(15);
          await f.objects.put(key, data, mediaType);
          inFlightPuts--;
        },
        read: (key) => f.objects.read(key),
        async remove(key) {
          inFlightDeletes++;
          maxInFlightDeletes = Math.max(maxInFlightDeletes, inFlightDeletes);
          await Bun.sleep(15);
          await f.objects.remove(key);
          inFlightDeletes--;
        },
      },
      async () => ({
        text: "Hello attachment text",
        previews: Array.from({ length: 6 }, (_, i) => ({
          name: `page-${i}.jpg`,
          mediaType: "image/jpeg",
          data: new Uint8Array([i + 1]),
        })),
      }),
    );

    const first = f.input("Hello attachment text");
    await store.begin(f.userID, first.file);
    const uploaded = await store.upload(f.userID, first.file.id, first.bytes);
    expect(uploaded.state).toBe("ready");
    const [persisted] = await f.sql<
      { textCharacters: number | null }[]
    >`SELECT text_characters AS "textCharacters" FROM kabiro.attachment WHERE id=${first.file.id}`;
    expect(persisted?.textCharacters).toBe("Hello attachment text".length);
    expect(maxInFlightPuts).toBeGreaterThan(1);
    expect(maxInFlightPuts).toBeLessThanOrEqual(5);

    const second = f.input("Hello attachment text");
    await store.begin(f.userID, second.file);
    await store.upload(f.userID, second.file.id, second.bytes);
    expect(storageQueries).toBe(1);

    expect(await store.sweep()).toBe(false);
    await f.sql`UPDATE kabiro.attachment SET created_at=now()-interval '2 days' WHERE id=${first.file.id}`;
    expect(await store.sweep()).toBe(true);
    expect(maxInFlightDeletes).toBeGreaterThan(1);
  });
});
