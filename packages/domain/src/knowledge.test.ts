import { expect, test } from "bun:test";
import * as K from "./knowledge";
import { hasParentCycle } from "./schema-primitives";

test("document merge, wiki generation validation, and page-tree movement", () => {
  expect([
    K.withoutRepeatedTitle("# Guide\n\nBody", "Guide"),
    K.withoutRepeatedTitle("# Other\n\nBody", "Guide"),
    K.mergeGeneratedDocument("Old.", "Old.", "New."),
    K.mergeGeneratedDocument("Old.", "Human.", "New."),
    K.mergeGeneratedDocument("Old.", "Old.", "x".repeat(120_001)).conflict,
    K.mergeGeneratedDocument("Old.", "Old.", "").conflict,
  ]).toEqual([
    "Body",
    "# Other\n\nBody",
    { body: "New.", generatedBody: "New.", conflict: false },
    { body: "Human.", generatedBody: "Old.", conflict: true },
    true,
    true,
  ]);

  const page: K.WikiPageSnapshot = {
    id: crypto.randomUUID(),
    slug: "guide",
    title: "Guide",
    body: "Human.",
    version: 1,
    revisionId: null,
    parentId: null,
    state: "active",
    citations: [],
  };
  const out = (v = {}) =>
    K.wikiGenerationOutput.parse({
      pages: [
        {
          id: page.id,
          slug: "guide",
          title: "Guide",
          body: "Ok.",
          parentSlug: null,
          sources: ["src/main.ts"],
          ...v,
        },
      ],
    });
  const read = new Set(["src/main.ts"]);
  const val = (v: Record<string, unknown> = {}, ps = [page], r = read) =>
    K.validateWikiGeneration(out(v), ps, r);
  expect(() => val()).not.toThrow();
  for (const [fn, msg] of [
    [() => val({}, [page], new Set()), "actually read"],
    [() => val({ id: crypto.randomUUID() }), "unavailable"],
    [() => val({ slug: "renamed" }), "organization"],
    [() => val({ id: null }), "duplicates"],
    [() => val({}, [{ ...page, state: "archived" }]), "unavailable"],
  ] as const)
    expect(fn).toThrow(msg);

  const a = out({ id: null, slug: "a", parentSlug: "b" }).pages[0];
  if (!a) throw new Error("Missing page");
  expect(() =>
    K.validateWikiGeneration({ pages: [a, { ...a, slug: "b", parentSlug: "a" }] }, [], read),
  ).toThrow("cycle");
  expect(() => K.validateWikiGeneration({ pages: [a] }, [], read)).toThrow("parent");

  const tree = [
    { id: "a", parentId: null, sortOrder: 0, title: "A" },
    { id: "b", parentId: "a", sortOrder: 0, title: "B" },
    { id: "c", parentId: null, sortOrder: 1, title: "C" },
  ];
  expect([
    K.movePageOrder(tree, "c", null, "a"),
    K.movePageOrder(tree, "b", null, "c"),
    hasParentCycle(tree, "a", "b"),
  ]).toEqual([["c", "a"], ["a", "b", "c"], true]);
  expect(() => K.movePageOrder(tree, "a", "b", null)).toThrow("cycle");
  expect(() => K.movePageOrder(tree, "a", "foreign", null)).toThrow("Parent");
  expect(() => K.movePageOrder(tree, "c", null, "b")).toThrow("sibling");
});
