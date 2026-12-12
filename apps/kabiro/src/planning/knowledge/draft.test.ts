import { expect, test } from "bun:test";
import type { KnowledgeRevisionRecord } from "#db/schema";
import { isBlobRef, type PrivateObjects } from "../../platform/storage/objects";
import {
  acknowledgeDraft,
  defaultExpandedKeys,
  draftDirty,
  draftFrom,
  pageSnapshot,
  readDraft,
  reconcileDraft,
} from "./draft";
import {
  appendKnowledgeRevision,
  MAX_KNOWLEDGE_REVISIONS,
  readKnowledgeRevisions,
  storeKnowledgeRevisions,
} from "./edit";

test("revisioned drafts adopt clean updates, merge disjoint edits, preserve conflicts, and ignore stale acks", () => {
  const base = { id: "page", version: 1, title: "Guide", body: "First.\nLast." };
  const clean = draftFrom(base);
  expect(draftDirty(clean)).toBe(false);
  const next = { ...base, version: 2, body: "First.\nRemote." };
  expect(reconcileDraft(clean, next).body).toBe(next.body);
  const dirty = { ...clean, body: "Local.\nLast." };
  const merged = reconcileDraft(dirty, next);
  expect([merged.body, merged.base.version]).toEqual(["Local.\nRemote.", 2]);
  const conflict = reconcileDraft(dirty, { ...next, body: "Remote.\nLast." });
  expect([conflict.conflict, conflict.body, conflict.base.version]).toEqual([true, dirty.body, 1]);
  expect(reconcileDraft(merged, base)).toBe(merged);
  expect(readDraft("page", { getItem: () => "broken" })).toBeUndefined();
  expect(readDraft("page", { getItem: () => JSON.stringify(dirty) })).toEqual(dirty);
  expect(reconcileDraft(draftFrom({ ...base, body: "" }), base)).toEqual(draftFrom(base));

  const target = { ...base, version: 2, body: "Restored" };
  const submission = { kind: "restore" as const, draft: clean, target };
  const newer = draftFrom({ ...base, version: 3, body: "Newer" });
  const other = draftFrom({ ...base, id: "other" });
  expect(acknowledgeDraft(newer, submission, target)).toBe(newer);
  expect(acknowledgeDraft(other, submission, target)).toBe(other);
});

test.each([
  [{ body: "# Guide\n\nBody text." }, "Body text."],
  [undefined, ""],
])("pageSnapshot normalizes body from currentRevision: %j", (currentRevision, body) => {
  expect(pageSnapshot({ id: "page", version: 2, title: "Guide", currentRevision })).toEqual({
    id: "page",
    version: 2,
    title: "Guide",
    body,
  });
});

test("defaultExpandedKeys expands only root Wiki pages with children", () => {
  expect(
    defaultExpandedKeys([
      { id: "root", parentId: null },
      { id: "guide-a", parentId: "root" },
      { id: "guide-b", parentId: "root" },
      { id: "deep-child", parentId: "guide-a" },
    ]),
  ).toEqual(["wiki", "root"]);
  expect(
    defaultExpandedKeys([
      { id: "root-a", parentId: null },
      { id: "root-b", parentId: null },
    ]),
  ).toEqual(["wiki"]);
});

const revisionEntry = (id: string, ordinal: number): KnowledgeRevisionRecord => ({
  id,
  ordinal,
  kind: "human",
  title: `Title ${ordinal}`,
  body: `Body ${ordinal}`,
  sourceCommitSha: "a".repeat(40),
  citations: [],
  generationId: null,
  createdBy: "00000000-0000-4000-8000-000000000001",
  createdAt: "2026-01-01T00:00:00.000Z",
});

test.each([
  ["empty history starts at ordinal 1", [], 1, 1, 1],
  [
    "non-contiguous ordinals advance from max",
    [revisionEntry("r1", 2), revisionEntry("r2", 7)],
    8,
    3,
    2,
  ],
  [
    "bounded history retains latest 10 revisions",
    Array.from({ length: MAX_KNOWLEDGE_REVISIONS }, (_, i) => revisionEntry(`r${i + 1}`, i + 1)),
    MAX_KNOWLEDGE_REVISIONS + 1,
    MAX_KNOWLEDGE_REVISIONS,
    2,
  ],
])(
  "appendKnowledgeRevision: %s",
  (_label, existing, expectedOrdinal, expectedLength, expectedFirstOrdinal) => {
    expect(MAX_KNOWLEDGE_REVISIONS).toBe(10);
    const result = appendKnowledgeRevision(existing, {
      id: "new-rev",
      kind: "generated",
      title: "Latest",
      body: "Latest body",
      sourceCommitSha: "b".repeat(40),
      citations: [],
      generationId: "gen-1",
      createdBy: "00000000-0000-4000-8000-000000000001",
    });
    expect(result.record.ordinal).toBe(expectedOrdinal);
    expect(result.revisions).toHaveLength(expectedLength);
    expect(result.revisions[0]?.ordinal).toBe(expectedFirstOrdinal);
    expect(result.revisions.at(-1)?.id).toBe("new-rev");
  },
);

test.each([
  ["empty array stays inline", [], false],
  [
    "large revision history offloads to S3 blob and round-trips",
    Array.from({ length: 4 }, (_, i) => ({
      ...revisionEntry(`rev-${i + 1}`, i + 1),
      body: `Long wiki body section ${i + 1}. `.repeat(30),
    })),
    true,
  ],
])("storeKnowledgeRevisions / readKnowledgeRevisions: %s", async (_label, revisions, offloaded) => {
  const blobs = new Map<string, Uint8Array>();
  const objects: PrivateObjects = {
    async put(key, data) {
      blobs.set(key, data.slice());
    },
    async putNew(key, data) {
      blobs.set(key, data.slice());
    },
    async read(key) {
      const hit = blobs.get(key);
      if (!hit) throw new Error(`Missing blob ${key}`);
      return hit.slice();
    },
    async remove(key) {
      blobs.delete(key);
    },
    async open() {
      return new Response(null, { status: 404 });
    },
    async list() {
      return [];
    },
  };
  const stored = await storeKnowledgeRevisions(revisions, { objects });
  expect(isBlobRef(stored)).toBe(offloaded);
  expect(await readKnowledgeRevisions(stored, { objects })).toEqual(revisions);
  expect(await readKnowledgeRevisions(null, { objects })).toEqual([]);
  expect(await readKnowledgeRevisions(undefined, { objects })).toEqual([]);
});
