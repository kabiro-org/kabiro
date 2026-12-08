import { createHash } from "node:crypto";
import { readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { eq, isNotNull } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { attachment, developmentWorkspace, installationSetting, reviewMedia } from "#db/schema";
import {
  createPrivateObjects,
  objectDigest,
  type PrivateObjects,
  sourceCheckpointObjects,
} from "./objects";

export async function requireObjectStorage(
  database: ReturnType<typeof createDatabase>,
  stateDirectory: string,
  objects: PrivateObjects = createPrivateObjects(),
) {
  const legacy = await readdir(resolve(stateDirectory, "review-media")).catch(
    (cause: NodeJS.ErrnoException) => {
      if (cause.code === "ENOENT") return [];
      throw cause;
    },
  );
  if (legacy.length)
    throw new Error(
      "Retained QA media still uses the old state volume. Transfer it explicitly before switching file storage; retained files were not changed.",
    );
  const [storage] = await database.db
    .select({ key: installationSetting.key, payload: installationSetting.payload })
    .from(installationSetting)
    .where(eq(installationSetting.key, "attachment_storage"));
  if (!storage) throw new Error("Installation storage identity is unavailable");
  const storageId =
    typeof storage.payload["id"] === "string" && storage.payload["id"].length > 0
      ? storage.payload["id"]
      : storage.key;
  const bytes = new TextEncoder().encode(`Kabiro private storage ${storageId}\n`);
  const key = `kabiro-storage/${storageId}/identity`;
  const deadline = Date.now() + 180_000;
  let present = false;
  for (;;) {
    try {
      const response = await objects.open(key);
      present = response.status !== 404;
      await response.body?.cancel();
      break;
    } catch (cause) {
      if (Date.now() >= deadline) throw cause;
      await Bun.sleep(500);
    }
  }
  if (!present) {
    // A replacement empty store must not become healthy against retained file
    // references. An explicit transfer must bring every published object first.
    const attachments = await database.db
      .select({ objects: attachment.objects })
      .from(attachment)
      .where(eq(attachment.state, "ready"));
    const media = await database.db
      .select({ id: reviewMedia.id, sha256: reviewMedia.sha256, bytes: reviewMedia.byteLength })
      .from(reviewMedia)
      .where(eq(reviewMedia.state, "complete"));
    const sources = await database.db
      .select({ checkpoint: developmentWorkspace.sourceCheckpoint })
      .from(developmentWorkspace)
      .where(isNotNull(developmentWorkspace.sourceCheckpoint));
    const retained = [
      ...attachments.flatMap((attachment) => attachment.objects),
      ...media.map((item) => {
        if (item.sha256 === null || item.bytes === null)
          throw new Error("Complete QA media is missing its recorded checksum or length");
        return {
          sha256: item.sha256,
          bytes: item.bytes,
          key: `kabiro-review/${storageId}/${item.id}`,
        };
      }),
    ];
    async function checkedObject(item: { key: string; sha256: string; bytes: number }) {
      const data = await objects.read(item.key);
      if (data.byteLength !== item.bytes || objectDigest(data) !== item.sha256)
        throw new Error("Retained file content differs");
      return data;
    }
    try {
      for (const item of retained) await checkedObject(item);
      for (const row of sources) {
        const source = sourceCheckpointObjects(row.checkpoint);
        await checkedObject(source.manifest);
        const whole = createHash("sha256");
        for (const chunk of source.chunks) whole.update(await checkedObject(chunk));
        if (whole.digest("hex") !== source.sha256)
          throw new Error("Retained Source bundle content differs");
      }
    } catch {
      throw new Error(
        "Retained files are missing or changed in this object store. Complete and verify their explicit transfer before startup; retained references were not changed.",
      );
    }
  }
  // A small permanent identity probe has deterministic content. Startup
  // reconciles the same object, never creates a bucket or replaces credentials.
  await objects.put(key, bytes, "text/plain");
}
