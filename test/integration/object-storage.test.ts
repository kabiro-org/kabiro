import { expect, test } from "bun:test";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createReviewMedia } from "../../apps/kabiro/src/coding/review/media";
import { createAttachmentStore } from "../../apps/kabiro/src/planning/attachments/store";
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
import { candidateReviewFixture } from "../fixtures/candidate-review";
import { memoryPrivateObjects } from "../fixtures/private-objects";
import { fixtureValue } from "../fixtures/value";

test("startup refuses an empty replacement store and verifies an explicit transfer without rewriting file identities", async () => {
  const f = await candidateReviewFixture();
  const directory = resolve(".kabiro/test-results/object-storage-controllers", crypto.randomUUID());
  const original = memoryPrivateObjects();
  const replacement = memoryPrivateObjects();
  const attachments = createAttachmentStore(f.database, original, async () => ({
    text: "",
    previews: [],
  }));
  const media = createReviewMedia(f.database, original);
  try {
    const data = new TextEncoder().encode("Retained original content.");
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
    const recordingID = crypto.randomUUID();
    await f.database
      .client`INSERT INTO kabiro.review_media(id,change_id,review_id,kind,commit_sha,state)
      VALUES(${recordingID},${f.changeID},${f.reviewID},'recording',${f.commit},'intended')`;
    await media.publish(recordingID, data, 500);
    const before = await attachments.metadata(f.userID, id);
    await expect(requireObjectStorage(f.database, directory, replacement)).rejects.toThrow(
      "Retained files are missing or changed",
    );
    expect(replacement.blobs.size).toBe(0);
    for (const [key, bytes] of original.blobs) await replacement.put(key, bytes, "text/plain");
    const videoKey = fixtureValue(
      [...replacement.blobs.keys()].find((key) => key.endsWith(`/${recordingID}`)),
      `[...replacement.blobs.keys()].find((key) => key.endsWith(\`/\${recordingID}\`))`,
    );
    // Same-size corruption must not initialize a replacement store either.
    replacement.blobs.set(videoKey, new Uint8Array(data.length));
    await expect(requireObjectStorage(f.database, directory, replacement)).rejects.toThrow(
      "Retained files are missing or changed",
    );
    replacement.blobs.set(videoKey, data);

    // Missing referenced kabiro-blobs/v1/ object must also block cold bucket migration.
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
    const blobBytes = original.blobs.get(blobRef.key);
    if (!blobBytes) throw new Error("Missing original offloaded blob");
    replacement.blobs.set(blobRef.key, blobBytes);

    await requireObjectStorage(f.database, directory, replacement);
    const count = replacement.blobs.size;
    await requireObjectStorage(f.database, directory, replacement);
    expect(replacement.blobs.size).toBe(count);
    expect(await attachments.metadata(f.userID, id)).toEqual(before);
    expect(await createReviewMedia(f.database, replacement).bytes(recordingID)).toEqual(data);
  } finally {
    await f.dispose();
  }
});

test("legacy QA files block startup without changing retained bytes or writing storage", async () => {
  const f = await candidateReviewFixture();
  const directory = resolve(".kabiro/test-results/object-storage-controllers", crypto.randomUUID());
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
    await f.dispose();
  }
});

test("review streaming rechecks access after object I/O and cancels a revoked response", async () => {
  const f = await candidateReviewFixture();
  const objects = memoryPrivateObjects();
  const media = createReviewMedia(f.database, objects);
  try {
    const id = crypto.randomUUID();
    await f.database
      .client`INSERT INTO kabiro.review_media(id,change_id,review_id,kind,commit_sha,state)
      VALUES(${id},${f.changeID},${f.reviewID},'recording',${f.commit},'intended')`;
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
  } finally {
    await f.dispose();
  }
});

test("a recording claims its content before external writes and rejects a different staged retry", async () => {
  const f = await candidateReviewFixture();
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
    const id = crypto.randomUUID();
    await f.database
      .client`INSERT INTO kabiro.review_media(id,change_id,review_id,kind,commit_sha,state)
      VALUES(${id},${f.changeID},${f.reviewID},'recording',${f.commit},'intended')`;
    first = media.stage(id, new Uint8Array([1, 2, 3]));
    await writing.promise;
    await expect(media.stage(id, new Uint8Array([3, 2, 1]))).rejects.toThrow("original content");
    release.resolve();
    await first;
  } finally {
    release.resolve();
    await first?.catch(() => {});
    await f.dispose();
  }
});

test("storeTextBlob and storeJsonBlob round-trip gzipped unique-key blobs against an S3 server", async () => {
  const bucket = "kabiro-blob-test";
  const objects = new Map<string, { data: Uint8Array; contentType: string }>();
  const requests: Array<{ method: string; key: string }> = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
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
        const data = new Uint8Array(await request.arrayBuffer());
        objects.set(key, {
          data,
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
  });
  const envOverrides: Record<string, string> = {
    KABIRO_OBJECT_S3_ENDPOINT: `http://127.0.0.1:${server.port}`,
    KABIRO_OBJECT_S3_BUCKET: bucket,
    KABIRO_OBJECT_S3_REGION: "garage",
    KABIRO_OBJECT_S3_ACCESS_KEY_ID: "GKtestaccesskey00000000000000000000",
    KABIRO_OBJECT_S3_SECRET_ACCESS_KEY: "0".repeat(64),
  };
  const previous = new Map<string, string | undefined>();
  for (const [name, value] of Object.entries(envOverrides)) {
    previous.set(name, process.env[name]);
    process.env[name] = value;
  }
  try {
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
    // putNew performs a single conditional PUT with zero pre-read GETs.
    expect(requests.filter((r) => r.key === textRef.key)).toEqual([
      { method: "PUT", key: textRef.key },
    ]);
    expect(objects.get(textRef.key)?.contentType).toBe("application/gzip");
    expect(await readTextBlob(storedText)).toBe(textPayload);

    // Re-storing identical text produces a fresh unique key (eliminating the GC race).
    const storedTextAgain = await storeTextBlob("integration-text", textPayload);
    const textRefAgain = JSON.parse(storedTextAgain.slice("s3blob:v1:".length)) as BlobRef;
    expect(textRefAgain.key).not.toBe(textRef.key);
    expect(await readTextBlob(storedTextAgain)).toBe(textPayload);

    // Literal sentinel prefixes round-trip safely without injection or crashes.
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
        inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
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

    // Corrupting an S3 object fails integrity verification on uncached read.
    const existing = objects.get(storedJsonAgain.key);
    if (!existing) throw new Error("Missing stored JSON object");
    const tampered = existing.data.slice();
    tampered[0] = (tampered[0] ?? 0) ^ 0xff;
    objects.set(storedJsonAgain.key, { ...existing, data: tampered });
    await expect(readJsonBlob(storedJsonAgain)).rejects.toThrow("integrity verification");

    // A previously cached blob also fails integrity verification when read with a cold cache.
    const cachedExisting = objects.get(storedJson.key);
    if (!cachedExisting) throw new Error("Missing cached JSON object");
    const cachedTampered = cachedExisting.data.slice();
    cachedTampered[0] = (cachedTampered[0] ?? 0) ^ 0xff;
    objects.set(storedJson.key, { ...cachedExisting, data: cachedTampered });
    await expect(readJsonBlob(storedJson, { cache: createBlobLruCache() })).rejects.toThrow(
      "integrity verification",
    );
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    server.stop(true);
  }
});

test("collectReferencedBlobKeys finds top-level JSONB, structured envelope, text prefix, and nested blob references in PostgreSQL", async () => {
  const f = await candidateReviewFixture();
  const objects = memoryPrivateObjects();
  try {
    const bigPayload = { padding: "x".repeat(800) };
    const evidenceRef = await storeJsonBlob("review-evidence", [bigPayload], { objects });
    const pageRevsRef = await storeJsonBlob("wiki-revisions", [bigPayload], { objects });
    const pageGenText = await storeTextBlob(
      "wiki-generated",
      "Generated wiki content.\n".repeat(40),
      {
        objects,
      },
    );
    const attachmentText = await storeTextBlob("attachment-text", "Attachment body.\n".repeat(40), {
      objects,
    });
    const caseSnapRef = await storeJsonBlob("learning-cases", bigPayload, { objects });
    const reviewInputRef = await storeJsonBlob("learning-review-inputs", [bigPayload], { objects });
    const sessionRef = await storeJsonBlob("conversation-sessions", bigPayload, { objects });
    const transcriptRef = await storeJsonBlob("conversation-transcripts", bigPayload, { objects });
    const turnMetaRef = await storeJsonBlob("turn-attachments", bigPayload, { objects });

    if (
      !isBlobRef(evidenceRef) ||
      !isBlobRef(pageRevsRef) ||
      !isBlobRef(caseSnapRef) ||
      !isBlobRef(reviewInputRef) ||
      !isBlobRef(sessionRef) ||
      !isBlobRef(transcriptRef) ||
      !isBlobRef(turnMetaRef)
    ) {
      throw new Error("Expected offloaded BlobRefs");
    }
    const pageGenRef = JSON.parse(pageGenText.slice("s3blob:v1:".length)) as BlobRef;
    const attachmentRef = JSON.parse(attachmentText.slice("s3blob:v1:".length)) as BlobRef;

    await f.database.client`
      UPDATE kabiro.candidate_review SET evidence = ${JSON.stringify(evidenceRef)}::jsonb
      WHERE id = ${f.reviewID}`;
    await f.database.client`
      INSERT INTO kabiro.knowledge_page(id,project_id,slug,title,current_body,generated_body,source_commit_sha,revisions,created_by)
      VALUES(${crypto.randomUUID()},${f.projectID},'gc-test','GC Test','inline',${pageGenText},${"a".repeat(40)},${JSON.stringify(pageRevsRef)}::jsonb,${f.userID})`;
    await f.database.client`
      INSERT INTO kabiro.attachment(id,project_id,owner_id,name,media_type,sha256,byte_length,reserved_bytes,state,text_content)
      VALUES(${crypto.randomUUID()},${f.projectID},${f.userID},'gc.txt','text/plain',${"a".repeat(64)},10,10,'ready',${attachmentText})`;
    await f.database.client`
      INSERT INTO kabiro.learning_case(id,project_id,reviewer_id,developer_only,activity,outcome,settled_at,snapshot,selected)
      VALUES(${`case:${crypto.randomUUID()}`},${f.projectID},${f.userID},false,'coding','failed',now(),${JSON.stringify({ targets: [], data: caseSnapRef })}::jsonb,true)`;
    await f.database.client`
      INSERT INTO kabiro.learning_review(id,project_id,developer_only,reviewer_id,rubric,model_id,judge_key,state,input,input_digest,owner_token,owner_expires_at)
      VALUES(${crypto.randomUUID()},${f.projectID},false,${f.userID},'r','m','judge-1','completed',${JSON.stringify([{ id: "c1", activity: "coding", $cases: reviewInputRef }])}::jsonb,${"b".repeat(64)},${crypto.randomUUID()},now())`;
    await f.database.client`
      UPDATE kabiro.ticket_conversation
      SET contexts = ${JSON.stringify([{ id: crypto.randomUUID(), archivedSession: sessionRef, transcript: transcriptRef }])}::jsonb
      WHERE ticket_id = ${f.ticketID}`;
    await f.database.client`
      UPDATE kabiro.agent_turn SET meta = meta || jsonb_build_object('attachmentContexts', ${JSON.stringify(turnMetaRef)}::jsonb)
      WHERE id = ${f.initial.id}`;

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
    ]) {
      expect(referenced.has(expectedKey)).toBe(true);
    }
  } finally {
    await f.database.client`DELETE FROM kabiro.attachment WHERE project_id = ${f.projectID}`;
    await f.database.client`DELETE FROM kabiro.knowledge_page WHERE project_id = ${f.projectID}`;
    await f.dispose();
  }
});
