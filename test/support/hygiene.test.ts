import { describe, expect, test } from "bun:test";
import {
  findSignalPropBagViolations,
  findTestContractViolations,
  hasRawTextInputElement,
} from "../../scripts/testing/hygiene";

describe("Kabiro hygiene checks", () => {
  test.each([
    {
      name: "rejects interface with >15 Accessor props",
      source: `import type { Accessor } from "solid-js";\ninterface GiantProps {\n${Array.from(
        { length: 16 },
        (_, i) => `  s${i}: Accessor<string>;`,
      ).join("\n")}\n}\n`,
      expected: "exceeds 15 Accessor props (16)",
    },
    {
      name: "rejects type alias literal with >15 Accessor props",
      source: `import type { Accessor } from "solid-js";\ntype GiantBag = {\n${Array.from(
        { length: 17 },
        (_, i) => `  s${i}: Accessor<number>;`,
      ).join("\n")}\n};\n`,
      expected: "exceeds 15 Accessor props (17)",
    },
    {
      name: "allows interface with 15 Accessor props",
      source: `import type { Accessor } from "solid-js";\ninterface OkProps {\n${Array.from(
        { length: 15 },
        (_, i) => `  s${i}: Accessor<string>;`,
      ).join("\n")}\n}\n`,
      expected: null,
    },
  ])("$name", ({ source, expected }) => {
    const violations = findSignalPropBagViolations("apps/kabiro/src/demo/view.tsx", source);
    if (expected === null) {
      expect(violations).toEqual([]);
    } else {
      expect(violations.some((v) => v.includes(expected))).toBe(true);
    }
  });

  test.each([
    {
      name: "rejects raw-SQL-string mock DB",
      source: `const db = (q: string) => q.${"includes"}('SELECT * FROM kabiro.tickets');`,
      expected: "raw-SQL-string mock DB",
    },
    {
      name: "rejects prompt-substring mock LLM",
      source: `const llm = (prompt: string) => prompt.${"includes"}("summarize") ? "ok" : "no";`,
      expected: "prompt-substring mock LLM",
    },
    {
      name: "rejects static CSS source-file grep test",
      source: `const css = ${"readFileSync"}("apps/kabiro/src/style.${"css"}", "utf8");`,
      expected: "static CSS/TSX source-file grep",
    },
    {
      name: "allows real behavior test",
      source: `expect(formatTitle("hello")).toBe("Hello");`,
      expected: null,
    },
  ])("$name", ({ source, expected }) => {
    const violations = findTestContractViolations("apps/kabiro/src/demo/demo.test.ts", source);
    if (expected === null) {
      expect(violations).toEqual([]);
    } else {
      expect(violations.some((v) => v.includes(expected))).toBe(true);
    }
  });

  test.each([
    {
      name: "flags raw text/search <input> elements",
      source: `<input type="search" placeholder="Filter" />`,
      expected: true,
    },
    {
      name: "allows file/checkbox/hidden <input> elements",
      source: `<input type="file" /><input type="checkbox" /><input type="hidden" />`,
      expected: false,
    },
    {
      name: "allows Kabiro wrapped <Input>",
      source: `<Input type="search" placeholder="Filter" />`,
      expected: false,
    },
  ])("$name", ({ source, expected }) => {
    expect(hasRawTextInputElement(source)).toBe(expected);
  });
});
