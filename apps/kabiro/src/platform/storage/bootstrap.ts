import { eq } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { attachment, installationSetting, reviewMedia } from "#db/schema";
import { collectReferencedBlobKeys } from "./blob-gc";
import { createPrivateObjects, type PrivateObjects } from "./objects";

export async function requireObjectStorage(
  database: ReturnType<typeof createDatabase>,
  objects: PrivateObjects = createPrivateObjects(),
) {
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
      .select({ id: reviewMedia.id })
      .from(reviewMedia)
      .where(eq(reviewMedia.state, "complete"));
    const retainedKeys = [
      ...attachments.flatMap((row) => row.objects.map((item) => item.key)),
      ...media.map((item) => `kabiro-review/${storageId}/${item.id}`),
      ...(await collectReferencedBlobKeys(database)),
    ];
    try {
      for (const objectKey of retainedKeys) {
        const response = await objects.open(objectKey);
        await response.body?.cancel();
        if (response.status === 404 || !response.ok) throw new Error("Retained object missing");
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
