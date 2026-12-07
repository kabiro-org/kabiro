import { expect, test } from "bun:test";
import {
  acknowledgeDraft,
  draftDirty,
  draftFrom,
  pageSnapshot,
  readDraft,
  reconcileDraft,
} from "./draft";

test("revisioned drafts adopt clean updates, merge disjoint edits and retain conflicting text", () => {
  const base = { id: "page", version: 1, title: "Guide", body: "First.\nLast." };
  const clean = draftFrom(base);
  expect(draftDirty(clean)).toBe(false);
  const next = { ...base, version: 2, body: "First.\nRemote." };
  expect(reconcileDraft(clean, next).body).toBe(next.body);
  const dirty = { ...clean, body: "Local.\nLast." };
  const merged = reconcileDraft(dirty, next);
  expect(merged.body).toBe("Local.\nRemote.");
  expect(merged.base.version).toBe(2);
  const conflict = reconcileDraft(dirty, { ...next, body: "Remote.\nLast." });
  expect(conflict.conflict).toBe(true);
  expect(conflict.body).toBe(dirty.body);
  expect(conflict.base.version).toBe(1);
  expect(reconcileDraft(merged, base)).toBe(merged);
  expect(readDraft("page", { getItem: () => "broken" })).toBeUndefined();
  expect(readDraft("page", { getItem: () => JSON.stringify(dirty) })).toEqual(dirty);
  const emptyBase = draftFrom({ id: "page", version: 1, title: "Guide", body: "" });
  expect(reconcileDraft(emptyBase, base)).toEqual(draftFrom(base));
});

test("acknowledgements cannot regress newer revisions or update a different page", () => {
  const base = { id: "page", version: 1, title: "Guide", body: "Before" };
  const draft = draftFrom(base);
  const target = { ...base, version: 2, body: "Restored" };
  const submission = { kind: "restore" as const, draft, target };
  const newer = draftFrom({ ...base, version: 3, body: "Newer" });
  expect(acknowledgeDraft(newer, submission, target)).toBe(newer);
  const other = draftFrom({ ...base, id: "other" });
  expect(acknowledgeDraft(other, submission, target)).toBe(other);
});

test.each([
  {
    name: "reads body from currentRevision and strips repeated title",
    currentRevision: { body: "# Guide\n\nBody text." },
    expectedBody: "Body text.",
  },
  {
    name: "falls back to empty body when currentRevision is missing",
    currentRevision: undefined,
    expectedBody: "",
  },
])("pageSnapshot $name", ({ currentRevision, expectedBody }) => {
  expect(
    pageSnapshot({
      id: "page",
      version: 2,
      title: "Guide",
      currentRevision,
    }),
  ).toEqual({
    id: "page",
    version: 2,
    title: "Guide",
    body: expectedBody,
  });
});
