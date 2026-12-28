import { expect, test } from "bun:test";
import * as K from "./knowledge";

test("wiki repeated-title stripping and page-tree moves", () => {
  expect([
    K.withoutRepeatedTitle("# Guide\n\nBody", "Guide"),
    K.withoutRepeatedTitle("# Other\n\nBody", "Guide"),
  ]).toEqual(["Body", "# Other\n\nBody"]);

  const tree = [
    { id: "a", parentId: null, sortOrder: 0, title: "A" },
    { id: "b", parentId: "a", sortOrder: 0, title: "B" },
    { id: "c", parentId: null, sortOrder: 1, title: "C" },
  ];
  expect(K.movePageOrder(tree, "b", null, "c")).toEqual(["a", "b", "c"]);
  expect(() => K.movePageOrder(tree, "a", "b", null)).toThrow("cycle");
  expect(() => K.movePageOrder(tree, "a", "foreign", null)).toThrow("Parent");
  expect(() => K.movePageOrder(tree, "c", null, "b")).toThrow("sibling");
});
