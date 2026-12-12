import { describe, expect, test } from "bun:test";
import { PgDialect } from "drizzle-orm/pg-core";
import { CommandError } from "../../shared/command-error";
import { type BlobGcDatabase, REFERENCED_BLOB_KEYS_QUERY, sweepOrphanedBlobs } from "./blob-gc";
import {
  type BlobRef,
  createBlobLruCache,
  isBlobRef,
  objectDigest,
  type PrivateObjects,
  readBinaryBlob,
  readJsonBlob,
  readTextBlob,
  resolveS3Client,
  storeBinaryBlob,
  storeJsonBlob,
  storeTextBlob,
} from "./objects";

function createMockObjects() {
  const blobs = new Map<string, { data: Uint8Array; mediaType: string; lastModified: Date }>();
  const puts: string[] = [];
  const reads: string[] = [];
  const removes: string[] = [];
  const objects: PrivateObjects = {
    async put(key, data, mediaType) {
      puts.push(key);
      const existing = blobs.get(key);
      if (existing && objectDigest(existing.data) !== objectDigest(data))
        throw new Error("Stored object does not match its immutable content");
      blobs.set(key, {
        data: data.slice(),
        mediaType,
        lastModified: existing?.lastModified ?? new Date(),
      });
    },
    async read(key) {
      reads.push(key);
      const entry = blobs.get(key);
      if (!entry) throw new CommandError("unavailable", "The stored file is unavailable.");
      return entry.data.slice();
    },
    async remove(key) {
      removes.push(key);
      blobs.delete(key);
    },
    async open(key) {
      const entry = blobs.get(key);
      if (!entry) return new Response(null, { status: 404 });
      return new Response(entry.data.slice(), {
        headers: { "content-type": entry.mediaType, "content-length": String(entry.data.length) },
      });
    },
    async list(prefix) {
      return [...blobs.entries()]
        .filter(([key]) => key.startsWith(prefix))
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, entry]) => ({ key, lastModified: entry.lastModified }));
    },
  };
  return { objects, blobs, puts, reads, removes };
}

async function withS3Env<T>(
  overrides: Record<string, string | undefined>,
  run: () => Promise<T>,
): Promise<T> {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await run();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

describe("isBlobRef", () => {
  const validRef: BlobRef = {
    $blob: "s3",
    key: `kabiro-blobs/v1/test/${"a".repeat(64)}.gz`,
    sha256: "a".repeat(64),
    bytes: 42,
    encoding: "gzip",
  };

  test.each<[string, unknown, boolean]>([
    ["valid BlobRef", validRef, true],
    ["null", null, false],
    ["primitive string", "s3blob:v1:{}", false],
    ["array", [validRef], false],
    ["wrong $blob discriminator", { ...validRef, $blob: "local" }, false],
    ["missing key", { $blob: "s3", sha256: validRef.sha256, bytes: 42, encoding: "gzip" }, false],
    ["non-string sha256", { ...validRef, sha256: 123 }, false],
    ["non-number bytes", { ...validRef, bytes: "42" }, false],
    ["unsupported encoding", { ...validRef, encoding: "br" }, false],
  ])("%s -> %s", (_label, candidate, expected) => {
    expect(isBlobRef(candidate)).toBe(expected);
  });
});

describe("blob inline fallback", () => {
  test("keeps empty text and payloads below minBytes inline without touching S3", async () => {
    const store = createMockObjects();

    expect(await storeTextBlob("notes", "", { objects: store.objects })).toBe("");
    const smallText = "short text under 512 bytes";
    expect(await storeTextBlob("notes", smallText, { objects: store.objects })).toBe(smallText);
    expect(await readTextBlob(smallText, { objects: store.objects })).toBe(smallText);

    const mediumText = "x".repeat(700);
    expect(
      await storeTextBlob("notes", mediumText, { minBytes: 1024, objects: store.objects }),
    ).toBe(mediumText);

    const smallJson = { ok: true, count: 3 };
    expect(await storeJsonBlob("schemas", smallJson, { objects: store.objects })).toEqual(
      smallJson,
    );
    expect(await readJsonBlob(smallJson, { objects: store.objects })).toEqual(smallJson);

    const mediumJson = { data: "y".repeat(700) };
    expect(
      await storeJsonBlob("schemas", mediumJson, { minBytes: 1024, objects: store.objects }),
    ).toEqual(mediumJson);

    expect(store.puts).toHaveLength(0);
    expect(store.blobs.size).toBe(0);
  });

  test("keeps large payloads inline when S3 environment variables are unconfigured", async () => {
    await withS3Env(
      { KABIRO_OBJECT_S3_BUCKET: undefined, KABIRO_OBJECT_S3_ENDPOINT: undefined },
      async () => {
        const largeText = "Unconfigured S3 stays inline. ".repeat(40);
        expect(await storeTextBlob("notes", largeText)).toBe(largeText);
        expect(await readTextBlob(largeText)).toBe(largeText);

        const largeJson = {
          tools: Array.from({ length: 12 }, (_, index) => ({
            name: `tool_${index}`,
            description: "Repeatable JSON schema payload when S3 is absent.",
          })),
        };
        expect(await storeJsonBlob("mcp-tools", largeJson)).toEqual(largeJson);
        expect(await readJsonBlob(largeJson)).toEqual(largeJson);
      },
    );
  });
});

describe("gzipped unique-key S3 blobs", () => {
  test("round-trips text and JSON blobs with compression and race-free unique UUID keys", async () => {
    const store = createMockObjects();

    const rawText = "Kabiro race-free unique text payload line.\n".repeat(80);
    const storedText = await storeTextBlob("wiki-bodies", rawText, { objects: store.objects });
    expect(storedText.startsWith("s3blob:v1:")).toBe(true);
    const textRef = JSON.parse(storedText.slice("s3blob:v1:".length)) as BlobRef;
    expect(isBlobRef(textRef)).toBe(true);
    expect(textRef.key).toMatch(
      new RegExp(`^kabiro-blobs/v1/wiki-bodies/[0-9a-f-]{36}-${textRef.sha256.slice(0, 16)}\\.gz$`),
    );
    const textEntry = store.blobs.get(textRef.key);
    expect(textEntry?.mediaType).toBe("application/gzip");
    expect(textEntry?.data.byteLength).toBe(textRef.bytes);
    expect(textRef.bytes).toBeLessThan(Buffer.byteLength(rawText) * 0.25);
    expect(await readTextBlob(storedText, { objects: store.objects })).toBe(rawText);

    // Storing identical text allocates a fresh UUID key so GC can never race against a new row.
    const storedTextAgain = await storeTextBlob("wiki-bodies", rawText, { objects: store.objects });
    const textRefAgain = JSON.parse(storedTextAgain.slice("s3blob:v1:".length)) as BlobRef;
    expect(textRefAgain.key).not.toBe(textRef.key);
    expect(textRefAgain.sha256).toBe(textRef.sha256);
    expect(await readTextBlob(storedTextAgain, { objects: store.objects })).toBe(rawText);
    expect(store.blobs.size).toBe(2);

    const rawJson = {
      tools: Array.from({ length: 20 }, (_, i) => ({
        name: `read_resource_${i}`,
        description: "Read-only MCP tool with repeated schema structure for compression proof.",
        inputSchema: {
          type: "object",
          properties: {
            projectId: { type: "string", format: "uuid" },
            limit: { type: "integer", minimum: 1, maximum: 100 },
          },
          required: ["projectId"],
        },
        digest: "f".repeat(64),
        readOnlyHint: true,
      })),
    };
    const storedJson = await storeJsonBlob("mcp-tools", rawJson, { objects: store.objects });
    expect(isBlobRef(storedJson)).toBe(true);
    if (!isBlobRef(storedJson)) throw new Error("Expected BlobRef");
    expect(storedJson.key).toMatch(
      new RegExp(
        `^kabiro-blobs/v1/mcp-tools/[0-9a-f-]{36}-${storedJson.sha256.slice(0, 16)}\\.gz$`,
      ),
    );
    const jsonEntry = store.blobs.get(storedJson.key);
    expect(jsonEntry?.mediaType).toBe("application/gzip");
    expect(storedJson.bytes).toBeLessThan(Buffer.byteLength(JSON.stringify(rawJson)) * 0.25);
    expect(await readJsonBlob<typeof rawJson>(storedJson, { objects: store.objects })).toEqual(
      rawJson,
    );

    // Identical JSON gets a fresh UUID key; passing an existing BlobRef is still a no-op.
    const storedJsonAgain = await storeJsonBlob("mcp-tools", rawJson, { objects: store.objects });
    if (!isBlobRef(storedJsonAgain)) throw new Error("Expected BlobRef");
    expect(storedJsonAgain.key).not.toBe(storedJson.key);
    expect(storedJsonAgain.sha256).toBe(storedJson.sha256);
    expect(store.blobs.size).toBe(4);
    const jsonPutsBeforeRepass = store.puts.length;
    expect(await storeJsonBlob("mcp-tools", storedJson, { objects: store.objects })).toEqual(
      storedJson,
    );
    expect(store.puts.length).toBe(jsonPutsBeforeRepass);
  });

  test.each<[string, string, boolean]>([
    [
      "short literal s3blob prefix",
      's3blob:v1:{"$blob":"s3","key":"kabiro-blobs/v1/secret"}',
      true,
    ],
    ["short literal malformed s3blob prefix", "s3blob:v1:{not-valid-json", true],
    ["short literal s3esc prefix", "s3esc:v1:user-authored-text", true],
    [
      "large literal s3blob prefix (offloaded)",
      `s3blob:v1:${"injected-content-".repeat(50)}`,
      true,
    ],
    ["large literal s3esc prefix (offloaded)", `s3esc:v1:${"escaped-content-".repeat(50)}`, true],
    [
      "large literal s3blob prefix (unconfigured S3)",
      `s3blob:v1:${"unconfigured-s3-".repeat(50)}`,
      false,
    ],
  ])("escapes and round-trips %s without sentinel injection", async (_label, input, withS3) => {
    const store = createMockObjects();
    if (withS3) {
      const stored = await storeTextBlob("sentinel-test", input, { objects: store.objects });
      expect(await readTextBlob(stored, { objects: store.objects })).toBe(input);
      if (Buffer.byteLength(input) < 512) {
        expect(stored).toBe(`s3esc:v1:${input}`);
        expect(store.puts).toHaveLength(0);
      } else {
        expect(stored.startsWith("s3blob:v1:")).toBe(true);
        expect(store.puts).toHaveLength(1);
      }
    } else {
      await withS3Env(
        { KABIRO_OBJECT_S3_BUCKET: undefined, KABIRO_OBJECT_S3_ENDPOINT: undefined },
        async () => {
          const stored = await storeTextBlob("sentinel-test", input);
          expect(stored).toBe(`s3esc:v1:${input}`);
          expect(await readTextBlob(stored)).toBe(input);
        },
      );
    }
  });

  test.each(["tampered-byte", "wrong-length"] as const)(
    "fails integrity verification on %s for both text and JSON blobs",
    async (corruption) => {
      const store = createMockObjects();
      const rawText = "Integrity-checked text content. ".repeat(30);
      const rawJson = { payload: "Integrity-checked JSON content. ".repeat(30) };

      const storedText = await storeTextBlob("integrity-text", rawText, { objects: store.objects });
      const textRef = JSON.parse(storedText.slice("s3blob:v1:".length)) as BlobRef;
      const storedJson = await storeJsonBlob("integrity-json", rawJson, { objects: store.objects });
      if (!isBlobRef(storedJson)) throw new Error("Expected BlobRef");

      for (const key of [textRef.key, storedJson.key]) {
        const entry = store.blobs.get(key);
        if (!entry) throw new Error("Missing blob entry");
        if (corruption === "tampered-byte") {
          const tampered = entry.data.slice();
          const last = tampered.length - 1;
          tampered[last] = (tampered[last] ?? 0) ^ 0xff;
          store.blobs.set(key, { ...entry, data: tampered });
        } else {
          store.blobs.set(key, { ...entry, data: entry.data.slice(0, -1) });
        }
      }

      await expect(readTextBlob(storedText, { objects: store.objects })).rejects.toThrow(
        "integrity verification",
      );
      await expect(readJsonBlob(storedJson, { objects: store.objects })).rejects.toThrow(
        "integrity verification",
      );
    },
  );

  test.each<[string, string]>([
    ["malformed JSON", "s3blob:v1:{not-json"],
    ["incomplete BlobRef", 's3blob:v1:{"$blob":"s3"}'],
  ])("rejects %s text blob pointer as CommandError", async (_label, invalidPointer) => {
    const store = createMockObjects();
    await expect(readTextBlob(invalidPointer, { objects: store.objects })).rejects.toThrow(
      CommandError,
    );
  });
});

describe("binary S3 blobs", () => {
  test("keeps empty, below-threshold, and unconfigured-S3 binary payloads inline", async () => {
    const store = createMockObjects();

    const empty = new Uint8Array(0);
    expect(await storeBinaryBlob("workspace-collab", empty, { objects: store.objects })).toEqual(
      empty,
    );

    const small = new Uint8Array(2048).fill(7);
    expect(await storeBinaryBlob("workspace-collab", small, { objects: store.objects })).toEqual(
      small,
    );
    expect(await readBinaryBlob(small, { objects: store.objects })).toEqual(small);

    const customThreshold = new Uint8Array(6000).fill(9);
    expect(
      await storeBinaryBlob("workspace-collab", customThreshold, {
        minBytes: 8192,
        objects: store.objects,
      }),
    ).toEqual(customThreshold);
    expect(store.puts).toHaveLength(0);

    await withS3Env(
      { KABIRO_OBJECT_S3_BUCKET: undefined, KABIRO_OBJECT_S3_ENDPOINT: undefined },
      async () => {
        const large = new Uint8Array(12_000).fill(3);
        expect(await storeBinaryBlob("workspace-collab", large)).toEqual(large);
        expect(await readBinaryBlob(large)).toEqual(large);
      },
    );
  });

  test("round-trips binary blobs with KABIRO_S3BLOB_V1 sentinel, compression, and idempotency", async () => {
    const store = createMockObjects();
    const raw = new Uint8Array(16_384);
    for (let i = 0; i < raw.length; i++) raw[i] = i % 13;

    const sentinel = await storeBinaryBlob("workspace-collab", raw, { objects: store.objects });
    const header = "KABIRO_S3BLOB_V1:";
    expect(new TextDecoder().decode(sentinel.subarray(0, header.length))).toBe(header);
    expect(sentinel.byteLength).toBeLessThan(300);

    const ref = JSON.parse(new TextDecoder().decode(sentinel.subarray(header.length))) as BlobRef;
    expect(isBlobRef(ref)).toBe(true);
    expect(ref.key).toMatch(
      new RegExp(
        `^kabiro-blobs/v1/workspace-collab/[0-9a-f-]{36}-${ref.sha256.slice(0, 16)}\\.gz$`,
      ),
    );
    expect(store.blobs.get(ref.key)?.mediaType).toBe("application/gzip");

    const restored = await readBinaryBlob(sentinel, { objects: store.objects });
    expect(restored).toEqual(raw);

    // Identical bytes allocate a fresh unique key; passing the sentinel again is a no-op.
    const sentinelAgain = await storeBinaryBlob("workspace-collab", raw, {
      objects: store.objects,
    });
    const refAgain = JSON.parse(
      new TextDecoder().decode(sentinelAgain.subarray(header.length)),
    ) as BlobRef;
    expect(refAgain.key).not.toBe(ref.key);
    expect(await readBinaryBlob(sentinelAgain, { objects: store.objects })).toEqual(raw);
    const putsBeforeRepass = store.puts.length;
    expect(await storeBinaryBlob("workspace-collab", sentinel, { objects: store.objects })).toEqual(
      sentinel,
    );
    expect(store.puts.length).toBe(putsBeforeRepass);
  });

  test.each(["tampered-byte", "wrong-length"] as const)(
    "fails integrity verification on %s for binary blobs",
    async (corruption) => {
      const store = createMockObjects();
      const raw = new Uint8Array(8192).fill(42);
      const sentinel = await storeBinaryBlob("workspace-collab", raw, { objects: store.objects });
      const ref = JSON.parse(
        new TextDecoder().decode(sentinel.subarray("KABIRO_S3BLOB_V1:".length)),
      ) as BlobRef;
      const entry = store.blobs.get(ref.key);
      if (!entry) throw new Error("Missing binary blob entry");
      if (corruption === "tampered-byte") {
        const tampered = entry.data.slice();
        const last = tampered.length - 1;
        tampered[last] = (tampered[last] ?? 0) ^ 0xff;
        store.blobs.set(ref.key, { ...entry, data: tampered });
      } else {
        store.blobs.set(ref.key, { ...entry, data: entry.data.slice(0, -1) });
      }
      await expect(readBinaryBlob(sentinel, { objects: store.objects })).rejects.toThrow(
        "integrity verification",
      );
    },
  );

  test.each<[string, Uint8Array]>([
    ["malformed JSON", new TextEncoder().encode("KABIRO_S3BLOB_V1:{not-json")],
    ["incomplete BlobRef", new TextEncoder().encode('KABIRO_S3BLOB_V1:{"$blob":"s3"}')],
  ])("rejects %s binary blob pointer", async (_label, invalidSentinel) => {
    const store = createMockObjects();
    await expect(readBinaryBlob(invalidSentinel, { objects: store.objects })).rejects.toThrow(
      "invalid",
    );
  });
});

describe("sweepOrphanedBlobs", () => {
  function mockGcDatabase(referencedKeys: string[]) {
    let queries = 0;
    const database: BlobGcDatabase = {
      db: {
        execute: (async () => {
          queries++;
          return referencedKeys.map((key) => ({ key }));
        }) as unknown as BlobGcDatabase["db"]["execute"],
      },
    };
    return { database, getQueries: () => queries };
  }

  test("returns immediately with 0 DB queries when S3 is unconfigured", async () => {
    const { database, getQueries } = mockGcDatabase([]);
    await withS3Env(
      { KABIRO_OBJECT_S3_BUCKET: undefined, KABIRO_OBJECT_S3_ENDPOINT: undefined },
      async () => {
        expect(await sweepOrphanedBlobs(database)).toEqual({ scanned: 0, deleted: 0 });
        expect(getQueries()).toBe(0);
      },
    );
  });

  test("skips DB query when all blobs are within the 24h grace period", async () => {
    const store = createMockObjects();
    const nowMs = Date.parse("2026-12-08T12:00:00.000Z");
    const recentKey = `kabiro-blobs/v1/attachment-text/${"1".repeat(64)}.gz`;
    store.blobs.set(recentKey, {
      data: new Uint8Array([1, 2, 3]),
      mediaType: "application/gzip",
      lastModified: new Date(nowMs - 23 * 60 * 60 * 1000),
    });

    const { database, getQueries } = mockGcDatabase([]);
    const result = await sweepOrphanedBlobs(database, store.objects, { now: () => nowMs });
    expect(result).toEqual({ scanned: 1, deleted: 0 });
    expect(getQueries()).toBe(0);
    expect(store.blobs.has(recentKey)).toBe(true);
  });

  test("preserves referenced and <24h blobs while deleting >24h unreferenced orphans", async () => {
    const store = createMockObjects();
    const nowMs = Date.parse("2026-12-08T12:00:00.000Z");
    const hourMs = 60 * 60 * 1000;

    const referencedOldKey = `kabiro-blobs/v1/skill-files/${"a".repeat(64)}.gz`;
    const unreferencedRecentKey = `kabiro-blobs/v1/workspace-collab/${"b".repeat(64)}.gz`;
    const unreferencedOldKey = `kabiro-blobs/v1/diagram-renders/${"c".repeat(64)}.gz`;
    const unrelatedPrefixKey = "kabiro-attachments/storage/file-1";

    store.blobs.set(referencedOldKey, {
      data: new Uint8Array([1]),
      mediaType: "application/gzip",
      lastModified: new Date(nowMs - 48 * hourMs),
    });
    store.blobs.set(unreferencedRecentKey, {
      data: new Uint8Array([2]),
      mediaType: "application/gzip",
      lastModified: new Date(nowMs - 6 * hourMs),
    });
    store.blobs.set(unreferencedOldKey, {
      data: new Uint8Array([3]),
      mediaType: "application/gzip",
      lastModified: new Date(nowMs - 30 * hourMs),
    });
    store.blobs.set(unrelatedPrefixKey, {
      data: new Uint8Array([4]),
      mediaType: "application/octet-stream",
      lastModified: new Date(nowMs - 72 * hourMs),
    });

    const { database, getQueries } = mockGcDatabase([referencedOldKey]);
    const result = await sweepOrphanedBlobs(database, store.objects, { now: () => nowMs });

    expect(result).toEqual({ scanned: 3, deleted: 1 });
    expect(getQueries()).toBe(1);
    expect(store.blobs.has(referencedOldKey)).toBe(true);
    expect(store.blobs.has(unreferencedRecentKey)).toBe(true);
    expect(store.blobs.has(unrelatedPrefixKey)).toBe(true);
    expect(store.blobs.has(unreferencedOldKey)).toBe(false);
    expect(store.removes).toEqual([unreferencedOldKey]);
  });

  test("caps deletions at maxDeletions per sweep", async () => {
    const store = createMockObjects();
    const nowMs = Date.parse("2026-12-08T12:00:00.000Z");
    const oldDate = new Date(nowMs - 48 * 60 * 60 * 1000);

    for (let i = 0; i < 5; i++) {
      store.blobs.set(`kabiro-blobs/v1/attachment-text/${String(i).repeat(64)}.gz`, {
        data: new Uint8Array([i]),
        mediaType: "application/gzip",
        lastModified: oldDate,
      });
    }

    const { database } = mockGcDatabase([]);
    const result = await sweepOrphanedBlobs(database, store.objects, {
      now: () => nowMs,
      maxDeletions: 2,
    });
    expect(result).toEqual({ scanned: 5, deleted: 2 });
    expect(store.blobs.size).toBe(3);
  });

  test("resumes cursor pagination across sweeps so high-volume namespaces never starve later ones", async () => {
    const store = createMockObjects();
    const nowMs = Date.parse("2026-12-08T12:00:00.000Z");
    const oldDate = new Date(nowMs - 48 * 60 * 60 * 1000);

    const earlyKeys = [
      `kabiro-blobs/v1/agent-run-output/${crypto.randomUUID()}-1111111111111111.gz`,
      `kabiro-blobs/v1/agent-run-output/${crypto.randomUUID()}-2222222222222222.gz`,
    ];
    const laterKey = `kabiro-blobs/v1/workspace-collab/${crypto.randomUUID()}-3333333333333333.gz`;
    for (const key of [...earlyKeys, laterKey]) {
      store.blobs.set(key, {
        data: new Uint8Array([1]),
        mediaType: "application/gzip",
        lastModified: oldDate,
      });
    }

    // Simulate a 2-key page size with maxPages: 1 so sweep 1 only scans earlyKeys.
    const pagedObjects: PrivateObjects = {
      ...store.objects,
      async listPage(prefix, continuationToken) {
        const all = await store.objects.list(prefix);
        const offset = continuationToken ? Number.parseInt(continuationToken, 10) : 0;
        const entries = all.slice(offset, offset + 2);
        const nextOffset = offset + entries.length;
        return {
          entries,
          ...(nextOffset < all.length ? { nextContinuationToken: String(nextOffset) } : {}),
        };
      },
    };

    const { database } = mockGcDatabase(earlyKeys);
    const sweep1 = await sweepOrphanedBlobs(database, pagedObjects, {
      now: () => nowMs,
      maxPages: 1,
    });
    expect(sweep1).toEqual({ scanned: 2, deleted: 0 });
    expect(store.blobs.has(laterKey)).toBe(true);

    // Sweep 2 resumes from the saved continuation token and reaches workspace-collab.
    const sweep2 = await sweepOrphanedBlobs(database, pagedObjects, {
      now: () => nowMs,
      maxPages: 1,
    });
    expect(sweep2).toEqual({ scanned: 1, deleted: 1 });
    expect(store.blobs.has(laterKey)).toBe(false);
    expect(store.blobs.size).toBe(2);
  });

  test("REFERENCED_BLOB_KEYS_QUERY uses targeted JSONB/prefix checks and restricts ::text LIKE to nested columns", () => {
    const queryText = new PgDialect().sqlToQuery(REFERENCED_BLOB_KEYS_QUERY).sql;
    // Newly offloaded candidate_review.evidence is registered with direct JSONB extraction.
    expect(queryText).toContain("FROM kabiro.candidate_review");
    expect(queryText).toContain("evidence->>'key'");
    // Top-level JSONB and text columns use direct extraction without ::text LIKE scans.
    expect(queryText).toContain("starts_with(text_content, 's3blob:v1:')");
    expect(queryText).toContain("starts_with(generated_body, 's3blob:v1:')");
    expect(queryText).toContain("starts_with(output_text, 's3blob:v1:')");
    // Only the 5 nested JSONB columns should use ::text LIKE '%kabiro-blobs/v1/%'.
    const likeMatches = queryText.match(/::text LIKE '%kabiro-blobs\/v1\/%'/g) ?? [];
    expect(likeMatches).toHaveLength(5);
  });
});

describe("S3 client cache and immutable blob LRU cache", () => {
  const baseConfig = {
    endpoint: "https://s3.cache-test.invalid",
    bucket: "kabiro-cache-test",
    region: "garage",
    accessKeyId: "ak-1",
    secretAccessKey: "sk-1",
  };

  test.each([
    ["identical config reuses client", {}, true],
    ["different endpoint creates distinct client", { endpoint: "https://s3.other.invalid" }, false],
    ["different bucket creates distinct client", { bucket: "kabiro-other-bucket" }, false],
    ["different region creates distinct client", { region: "us-east-1" }, false],
    ["different accessKeyId creates distinct client", { accessKeyId: "ak-2" }, false],
    ["different secretAccessKey creates distinct client", { secretAccessKey: "sk-2" }, false],
  ] as const)("S3 client cache: %s", (_label, overrides, expectSame) => {
    const first = resolveS3Client(baseConfig);
    const second = resolveS3Client({ ...baseConfig, ...overrides });
    expect(second === first).toBe(expectSame);
  });

  test("bounds S3 client cache size via LRU eviction", () => {
    const first = resolveS3Client({ ...baseConfig, bucket: "evict-bucket-0" });
    for (let i = 1; i <= 16; i++) {
      resolveS3Client({ ...baseConfig, bucket: `evict-bucket-${i}` });
    }
    const recreated = resolveS3Client({ ...baseConfig, bucket: "evict-bucket-0" });
    expect(recreated).not.toBe(first);
  });

  test.each(["text", "json", "binary"] as const)(
    "serves repeated %s blob reads from LRU cache without re-fetching or leaking mutations",
    async (kind) => {
      const store = createMockObjects();
      const cache = createBlobLruCache({ maxEntries: 16, maxBytes: 1024 * 1024 });

      if (kind === "text") {
        const raw = "Cached text blob payload line.\n".repeat(40);
        const stored = await storeTextBlob("cache-text", raw, { objects: store.objects });
        expect(await readTextBlob(stored, { objects: store.objects, cache })).toBe(raw);
        expect(await readTextBlob(stored, { objects: store.objects, cache })).toBe(raw);
        expect(store.reads).toHaveLength(1);
        return;
      }

      if (kind === "json") {
        const raw = {
          nested: { items: Array.from({ length: 40 }, (_, i) => ({ id: i, name: `item-${i}` })) },
        };
        const stored = await storeJsonBlob("cache-json", raw, { objects: store.objects });
        const first = await readJsonBlob<typeof raw>(stored, { objects: store.objects, cache });
        first.nested.items.push({ id: 999, name: "mutated" });
        const second = await readJsonBlob<typeof raw>(stored, { objects: store.objects, cache });
        expect(second).toEqual(raw);
        expect(second.nested.items).toHaveLength(40);
        expect(store.reads).toHaveLength(1);
        return;
      }

      const raw = new Uint8Array(8192).fill(11);
      const stored = await storeBinaryBlob("cache-binary", raw, { objects: store.objects });
      const first = await readBinaryBlob(stored, { objects: store.objects, cache });
      first[0] = 255;
      const second = await readBinaryBlob(stored, { objects: store.objects, cache });
      expect(second[0]).toBe(11);
      expect(second).toEqual(raw);
      expect(store.reads).toHaveLength(1);
    },
  );

  test.each([
    {
      label: "byte-budget eviction evicts LRU entry when total bytes exceed maxBytes",
      maxEntries: 16,
      maxBytes: 1500,
    },
    {
      label: "entry-count eviction evicts LRU entry when entries exceed maxEntries",
      maxEntries: 2,
      maxBytes: 1024 * 1024,
    },
  ])("$label", async ({ maxEntries, maxBytes }) => {
    const store = createMockObjects();
    const cache = createBlobLruCache({ maxEntries, maxBytes });
    const a = await storeTextBlob("lru", "a".repeat(600), { objects: store.objects });
    const b = await storeTextBlob("lru", "b".repeat(600), { objects: store.objects });
    const c = await storeTextBlob("lru", "c".repeat(600), { objects: store.objects });

    // Populate a and b, then touch a so b becomes least-recently-used.
    await readTextBlob(a, { objects: store.objects, cache });
    await readTextBlob(b, { objects: store.objects, cache });
    await readTextBlob(a, { objects: store.objects, cache });
    expect(store.reads).toHaveLength(2);

    // Reading c forces eviction of b (LRU), while a stays cached.
    await readTextBlob(c, { objects: store.objects, cache });
    expect(store.reads).toHaveLength(3);
    expect(cache.size).toBe(2);
    expect(cache.bytes).toBeLessThanOrEqual(maxBytes);

    // a is still a cache hit; b was evicted and must re-fetch.
    await readTextBlob(a, { objects: store.objects, cache });
    expect(store.reads).toHaveLength(3);
    await readTextBlob(b, { objects: store.objects, cache });
    expect(store.reads).toHaveLength(4);
  });
});
