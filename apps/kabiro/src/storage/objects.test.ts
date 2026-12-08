import { describe, expect, test } from "bun:test";
import { CommandError } from "../command-error";
import {
  type BlobRef,
  isBlobRef,
  objectDigest,
  type PrivateObjects,
  readJsonBlob,
  readTextBlob,
  storeJsonBlob,
  storeTextBlob,
} from "./objects";

function createMockObjects() {
  const blobs = new Map<string, { data: Uint8Array; mediaType: string }>();
  const puts: string[] = [];
  const objects: PrivateObjects = {
    async put(key, data, mediaType) {
      puts.push(key);
      const existing = blobs.get(key);
      if (existing && objectDigest(existing.data) !== objectDigest(data))
        throw new Error("Stored object does not match its immutable content");
      blobs.set(key, { data: data.slice(), mediaType });
    },
    async read(key) {
      const entry = blobs.get(key);
      if (!entry) throw new CommandError("unavailable", "The stored file is unavailable.");
      return entry.data.slice();
    },
    async remove(key) {
      blobs.delete(key);
    },
    async open(key) {
      const entry = blobs.get(key);
      if (!entry) return new Response(null, { status: 404 });
      return new Response(entry.data.slice(), {
        headers: { "content-type": entry.mediaType, "content-length": String(entry.data.length) },
      });
    },
  };
  return { objects, blobs, puts };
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

describe("gzipped content-addressed S3 blobs", () => {
  test("round-trips text and JSON blobs with compression, content addressing, and idempotent dedupe", async () => {
    const store = createMockObjects();

    const rawText = "Kabiro deduplicated text payload line.\n".repeat(80);
    const storedText = await storeTextBlob("wiki-bodies", rawText, { objects: store.objects });
    expect(storedText.startsWith("s3blob:v1:")).toBe(true);
    const textRef = JSON.parse(storedText.slice("s3blob:v1:".length)) as BlobRef;
    expect(isBlobRef(textRef)).toBe(true);
    expect(textRef.key).toMatch(/^kabiro-blobs\/v1\/wiki-bodies\/[a-f0-9]{64}\.gz$/);
    expect(textRef.key).toBe(`kabiro-blobs/v1/wiki-bodies/${textRef.sha256}.gz`);
    const textEntry = store.blobs.get(textRef.key);
    expect(textEntry?.mediaType).toBe("application/gzip");
    expect(textEntry?.data.byteLength).toBe(textRef.bytes);
    expect(textRef.bytes).toBeLessThan(Buffer.byteLength(rawText) * 0.25);
    expect(await readTextBlob(storedText, { objects: store.objects })).toBe(rawText);

    // Storing identical text again deduplicates to the exact same key and pointer.
    expect(await storeTextBlob("wiki-bodies", rawText, { objects: store.objects })).toBe(
      storedText,
    );
    expect(store.blobs.size).toBe(1);
    const putsBeforeRepass = store.puts.length;
    expect(await storeTextBlob("wiki-bodies", storedText, { objects: store.objects })).toBe(
      storedText,
    );
    expect(store.puts.length).toBe(putsBeforeRepass);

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
    expect(storedJson.key).toBe(`kabiro-blobs/v1/mcp-tools/${storedJson.sha256}.gz`);
    const jsonEntry = store.blobs.get(storedJson.key);
    expect(jsonEntry?.mediaType).toBe("application/gzip");
    expect(storedJson.bytes).toBeLessThan(Buffer.byteLength(JSON.stringify(rawJson)) * 0.25);
    expect(await readJsonBlob<typeof rawJson>(storedJson, { objects: store.objects })).toEqual(
      rawJson,
    );

    // Identical JSON deduplicates to the exact same S3 object; passing the BlobRef again is a no-op.
    const storedJsonAgain = await storeJsonBlob("mcp-tools", rawJson, { objects: store.objects });
    expect(storedJsonAgain).toEqual(storedJson);
    expect(store.blobs.size).toBe(2);
    const jsonPutsBeforeRepass = store.puts.length;
    expect(await storeJsonBlob("mcp-tools", storedJson, { objects: store.objects })).toEqual(
      storedJson,
    );
    expect(store.puts.length).toBe(jsonPutsBeforeRepass);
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

  test("rejects malformed s3blob text pointers", async () => {
    const store = createMockObjects();
    await expect(
      readTextBlob('s3blob:v1:{"$blob":"s3"}', { objects: store.objects }),
    ).rejects.toThrow("invalid");
  });
});
