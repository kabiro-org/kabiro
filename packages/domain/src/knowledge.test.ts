import { expect, test } from "bun:test";
import * as K from "./knowledge";
import { hasParentCycle } from "./schema-primitives";

test("document merge, wiki generation validation, and page-tree movement", () => {
  const base = "# Guide\n\n## Setup\nOne.\n\n## Setup\nTwo.\n";
  const [loc, rem] = [base.replace("One", "Local"), base.replace("Two", "Remote")];
  expect([
    K.mergeDocumentText(base, loc, rem),
    K.mergeDocumentText(base, loc, base.replace("One", "Remote")),
    K.mergeDocumentText("ab", "a1b", "a2b").conflict,
    K.mergeDocumentText("ab", "1ab", "ab2"),
    K.withoutRepeatedTitle("# Guide\n\nBody", "Guide"),
    K.withoutRepeatedTitle("# Other\n\nBody", "Guide"),
  ]).toEqual([
    { text: loc.replace("Two", "Remote"), conflict: false },
    { text: loc, conflict: true },
    true,
    { text: "1ab2", conflict: false },
    "Body",
    "# Other\n\nBody",
  ]);

  const note = "Manual acceptance note.";
  for (const rep of [false, true]) {
    let [b, h] = ["Old generated.", `Old generated.\n\n${note}`];
    for (const next of ["Updated source.", "Later source."]) {
      const m = K.mergeGeneratedDocument(b, h, rep ? `${next}\n\n${note}` : next);
      expect(m).toEqual({ body: `${next}\n\n${note}`, generatedBody: next, conflict: false });
      [b, h] = [m.generatedBody, m.body];
    }
  }
  expect([
    K.mergeGeneratedDocument("Old.", "Human.\n\nOld.", "New."),
    K.mergeGeneratedDocument("blue.", "green.", "red."),
    K.mergeGeneratedDocument("Old.", "Old.\n\nNote.", "x".repeat(120_000)).conflict,
  ]).toEqual([
    { body: "Human.\n\nNew.", generatedBody: "New.", conflict: false },
    { body: "green.", generatedBody: "blue.", conflict: true },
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
