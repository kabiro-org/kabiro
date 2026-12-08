import { expect, test } from "bun:test";
import {
  acknowledgeDraft,
  draftDirty,
  draftFrom,
  pageSnapshot,
  readDraft,
  reconcileDraft,
} from "./draft";
import { defaultExpandedKeys } from "./page-tree-state";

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
