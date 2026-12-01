import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const directory = fileURLToPath(new URL("./", import.meta.url));
const stylesheets = [...new Bun.Glob("**/*.css").scanSync(directory)]
  .filter((path) => path !== "tokens.css")
  .map((path) => ({ path, content: readFileSync(new URL(path, import.meta.url), "utf8") }));

test("shared interface spacing comes from the visual token system", () => {
  const declarations = stylesheets.flatMap(({ path, content }) =>
    [...content.matchAll(/^\s*((?:gap|padding|margin)(?:-[a-z-]+)?):\s*([^;]+);/gm)].map(
      (match) => ({ path, property: match[1], value: match[2] }),
    ),
  );
  const literalSpacing = declarations
    .filter(({ property, value }) => {
      // The screen-reader clipping offset is structural, not visual spacing.
      if (property === "margin" && value === "-1px") return false;
      return /\d(?:px|rem|vw|vh)/.test(value ?? "");
    })
    .map(({ path, property, value }) => `${path}: ${property}: ${value}`);

  expect(declarations.length).toBeGreaterThan(80);
  expect(literalSpacing).toEqual([]);
  expect(stylesheets.length).toBeGreaterThanOrEqual(4);
});

test("every referenced core design token exists in tokens.css or its own stylesheet", () => {
  const tokensCSS = readFileSync(new URL("tokens.css", import.meta.url), "utf8");
  const globalTokens = new Set([...tokensCSS.matchAll(/(--[a-z0-9-]+)\s*:/g)].map((m) => m[1]));
  const undefinedRefs: string[] = [];

  for (const { path, content } of stylesheets) {
    const localTokens = new Set([...content.matchAll(/(--[a-z0-9-]+)\s*:/g)].map((m) => m[1]));
    for (const match of content.matchAll(
      /var\((--(?:space|radius|text|tracking|color|material|line|shadow|layer)-[a-z0-9-]+)\s*\)/g,
    )) {
      const name = match[1];
      if (name && !globalTokens.has(name) && !localTokens.has(name)) {
        undefinedRefs.push(`${path}: ${name}`);
      }
    }
  }

  expect(undefinedRefs).toEqual([]);
});
