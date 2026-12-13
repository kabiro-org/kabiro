import { expect, test } from "bun:test";
import { createAttachmentObjects } from "../../apps/kabiro/src/planning/attachments/store-context";
import { withOwnedResource } from "../fixtures/integration-helpers";
import { ownedAttachmentS3 } from "../fixtures/private-objects";

test("the pinned native S3 service retains private bytes, reconciles exact writes and deletes only the owned key", () =>
  withOwnedResource(ownedAttachmentS3, async (owned) => {
    const objects = createAttachmentObjects();
    const [key, other, raced] = [
      `native-proof/${crypto.randomUUID()}`,
      `native-proof/${crypto.randomUUID()}`,
      `native-proof/${crypto.randomUUID()}`,
    ];
    const data = new TextEncoder().encode("Retained immutable attachment 7319");
    await objects.put(key, data, "text/plain");
    await objects.put(key, data, "text/plain");
    expect(new TextDecoder().decode(await objects.read(key))).toContain("7319");
    const ranged = await objects.open(key, { start: 0, end: 7 });
    expect(ranged.status).toBe(206);
    expect(await ranged.text()).toBe("Retained");
    expect((await fetch(`${owned.endpoint}/kabiro-attachments/${key}`)).status).toBe(403);
    await expect(objects.put(key, new Uint8Array([0]), "text/plain")).rejects.toThrow("immutable");
    await objects.put(other, new TextEncoder().encode("Unrelated owned control"), "text/plain");
    await objects.remove(key);
    await objects.remove(key);
    expect(new TextDecoder().decode(await objects.read(other))).toBe("Unrelated owned control");
    await objects.remove(other);
    const races = await Promise.allSettled([
      objects.put(raced, new Uint8Array([1]), "application/octet-stream"),
      objects.put(raced, new Uint8Array([2]), "application/octet-stream"),
    ]);
    expect(races.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(races.filter((r) => r.status === "rejected")).toHaveLength(1);
    await objects.remove(raced);
  }));
