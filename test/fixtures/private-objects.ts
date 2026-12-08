import { objectDigest, type PrivateObjects } from "../../apps/kabiro/src/platform/storage/objects";

export function memoryPrivateObjects(): PrivateObjects & { blobs: Map<string, Uint8Array> } {
  const blobs = new Map<string, Uint8Array>();
  const modified = new Map<string, Date>();
  return {
    blobs,
    async put(key, data) {
      const previous = blobs.get(key);
      if (previous && objectDigest(previous) !== objectDigest(data))
        throw new Error("Stored object does not match its immutable content");
      blobs.set(key, data.slice());
      if (!modified.has(key)) modified.set(key, new Date());
    },
    async putNew(key, data) {
      if (blobs.has(key)) throw new Error("File write could not be confirmed");
      blobs.set(key, data.slice());
      modified.set(key, new Date());
    },
    async read(key) {
      const data = blobs.get(key);
      if (!data) throw new Error("Owned object absent");
      return data.slice();
    },
    async remove(key) {
      blobs.delete(key);
      modified.delete(key);
    },
    async open(key, range) {
      const data = blobs.get(key);
      if (!data) return new Response(null, { status: 404 });
      if (range)
        return new Response(data.slice(range.start, range.end + 1), {
          status: 206,
          headers: {
            "content-length": String(range.end - range.start + 1),
            "content-range": `bytes ${range.start}-${range.end}/${data.length}`,
          },
        });
      return new Response(data.slice(), { headers: { "content-length": String(data.length) } });
    },
    async list(prefix) {
      return [...blobs.keys()]
        .filter((key) => key.startsWith(prefix))
        .sort()
        .map((key) => ({ key, lastModified: modified.get(key) ?? new Date() }));
    },
    async listPage(prefix, continuationToken) {
      const all = [...blobs.keys()]
        .filter((key) => key.startsWith(prefix))
        .sort()
        .map((key) => ({ key, lastModified: modified.get(key) ?? new Date() }));
      const offset = continuationToken ? Number.parseInt(continuationToken, 10) : 0;
      const entries = all.slice(offset, offset + 1000);
      const nextOffset = offset + entries.length;
      return {
        entries,
        ...(nextOffset < all.length ? { nextContinuationToken: String(nextOffset) } : {}),
      };
    },
  };
}
