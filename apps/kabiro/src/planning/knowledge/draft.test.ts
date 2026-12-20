import { expect, test } from "bun:test";
import {
  acknowledgeDraft,
  defaultExpandedKeys,
  draftDirty,
  draftFrom,
  pageSnapshot,
  readDraft,
  reconcileDraft,
} from "./draft";

test("revisioned drafts adopt clean updates, flag conflicts on dirty newer versions, and ignore stale acks", () => {
  const base = { id: "page", version: 1, title: "Guide", body: "First.\nLast." };
  const clean = draftFrom(base);
  expect(draftDirty(clean)).toBe(false);
  const next = { ...base, version: 2, body: "First.\nRemote." };
  expect(reconcileDraft(clean, next)).toEqual(draftFrom(next));

  const dirty = { ...clean, body: "Local.\nLast." };
  const conflict = reconcileDraft(dirty, next);
  expect([conflict.conflict, conflict.body, conflict.base.version]).toEqual([true, dirty.body, 1]);
  expect(reconcileDraft(draftFrom(next), base)).toEqual(draftFrom(next));
  expect(readDraft("page", { getItem: () => "broken" })).toBeUndefined();
  expect(readDraft("page", { getItem: () => JSON.stringify(dirty) })).toEqual(dirty);
  expect(reconcileDraft(draftFrom({ ...base, body: "" }), base)).toEqual(draftFrom(base));

  const target = { ...base, version: 2, body: "Saved" };
  const newer = draftFrom({ ...base, version: 3, body: "Newer" });
  const other = draftFrom({ ...base, id: "other" });
  expect(acknowledgeDraft(newer, target)).toBe(newer);
  expect(acknowledgeDraft(other, target)).toBe(other);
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
