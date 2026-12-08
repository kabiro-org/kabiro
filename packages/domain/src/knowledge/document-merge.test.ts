import { expect, test } from "bun:test";
import { mergeDocumentText, mergeGeneratedDocument, withoutRepeatedTitle } from "./document-merge";
import { validateWikiGeneration, type WikiPageSnapshot, wikiGenerationOutput } from "./generation";
import { movePageOrder, pageParentWouldCycle } from "./page-tree";

test("document merge, wiki generation validation, and page-tree movement", () => {
  const base = "# Guide\n\n## Setup\nOne.\n\n## Setup\nTwo.\n";
  const loc = base.replace("One", "Local");
  const rem = base.replace("Two", "Remote");
  expect(mergeDocumentText(base, loc, rem)).toEqual({
    text: loc.replace("Two", "Remote"),
    conflict: false,
  });
  expect(mergeDocumentText(base, loc, base.replace("One", "Remote"))).toEqual({
    text: loc,
    conflict: true,
  });
  expect(mergeDocumentText("ab", "a1b", "a2b").conflict).toBe(true);
  expect(mergeDocumentText("ab", "1ab", "ab2")).toEqual({ text: "1ab2", conflict: false });
  expect(mergeDocumentText(base, base, "Updated").text).toBe("Updated");
  expect(withoutRepeatedTitle("# Guide\n\nBody", "Guide")).toBe("Body");
  expect(withoutRepeatedTitle("# Other\n\nBody", "Guide")).toBe("# Other\n\nBody");

  const note = "Manual acceptance note.";
  for (const rep of [false, true]) {
    let b = "Old generated.";
    let h = `${b}\n\n${note}`;
    for (const next of ["Updated source.", "Later source."]) {
      const m = mergeGeneratedDocument(b, h, rep ? `${next}\n\n${note}` : next);
      expect(m).toEqual({ body: `${next}\n\n${note}`, generatedBody: next, conflict: false });
      [b, h] = [m.generatedBody, m.body];
    }
  }
  expect(mergeGeneratedDocument("Old.", "Human.\n\nOld.", "New.")).toEqual({
    body: "Human.\n\nNew.",
    generatedBody: "New.",
    conflict: false,
  });
  const b2 = "# Guide\n\nPurpose is original.\n\nSetup is original.";
  const h2 = b2.replace("Purpose is original", "Purpose is human");
  const g2 = b2.replace("Setup is original", "Setup is current");
  expect(mergeGeneratedDocument(b2, h2, g2)).toEqual({
    body: h2.replace("Setup is original", "Setup is current"),
    generatedBody: g2,
    conflict: false,
  });
  const inc = `${h2}\n\nNew facts.`;
  expect(mergeGeneratedDocument(b2, h2, inc)).toEqual({
    body: inc,
    generatedBody: `${b2}\n\nNew facts.`,
    conflict: false,
  });
  expect(mergeGeneratedDocument("blue.", "green.", "red.")).toEqual({
    body: "green.",
    generatedBody: "blue.",
    conflict: true,
  });
  expect(mergeGeneratedDocument("Old.", "Old.\n\nNote.", "x".repeat(120_000)).conflict).toBe(true);

  const page: WikiPageSnapshot = {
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
    wikiGenerationOutput.parse({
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
    validateWikiGeneration(out(v), ps, r);
  expect(() => val()).not.toThrow();
  expect(() => val({}, [page], new Set())).toThrow("actually read");
  expect(() => val({ id: crypto.randomUUID() })).toThrow("unavailable");
  expect(() => val({ slug: "renamed" })).toThrow("organization");
  expect(() => val({ id: null })).toThrow("duplicates");
  expect(() => val({}, [{ ...page, state: "archived" }])).toThrow("unavailable");
  expect(wikiGenerationOutput.parse({ pages: [] })).toEqual({ pages: [] });

  const a = out({ id: null, slug: "a", parentSlug: "b" }).pages[0];
  if (!a) throw new Error("missing fixture");
  const b = { ...a, slug: "b", parentSlug: "a" };
  expect(() => validateWikiGeneration({ pages: [a, b] }, [], read)).toThrow("cycle");
  expect(() => validateWikiGeneration({ pages: [a] }, [], read)).toThrow("parent");

  const tree = [
    { id: "a", parentId: null, sortOrder: 0, title: "A" },
    { id: "b", parentId: "a", sortOrder: 0, title: "B" },
    { id: "c", parentId: null, sortOrder: 1, title: "C" },
  ];
  expect(movePageOrder(tree, "c", null, "a")).toEqual(["c", "a"]);
  expect(movePageOrder(tree, "b", null, "c")).toEqual(["a", "b", "c"]);
  expect(pageParentWouldCycle(tree, "a", "b")).toBe(true);
  expect(() => movePageOrder(tree, "a", "b", null)).toThrow("cycle");
  expect(() => movePageOrder(tree, "a", "foreign", null)).toThrow("Parent");
  expect(() => movePageOrder(tree, "c", null, "b")).toThrow("sibling");
});
