import { describe, expect, test } from "bun:test";
import {
  findEmptyCatchViolations,
  findMaxExcessiveGoFunctionLines,
  findMaxExcessiveTSFunctionLines,
  findSignalPropBagViolations,
  findSuppressionViolations,
  findTestContractViolations,
  hasControlledInputOnInput,
  hasRawSelectElement,
  hasRawTextareaElement,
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

  test.each([
    {
      name: "flags raw <select>",
      source: `<select value="a"></select>`,
      select: true,
      textarea: false,
    },
    {
      name: "flags raw <textarea>",
      source: `<textarea rows={3} />`,
      select: false,
      textarea: true,
    },
    {
      name: "allows wrapped ChoiceSelect and Textarea",
      source: `<ChoiceSelect /><Textarea />`,
      select: false,
      textarea: false,
    },
  ])("$name", ({ source, select, textarea }) => {
    expect(hasRawSelectElement(source)).toBe(select);
    expect(hasRawTextareaElement(source)).toBe(textarea);
  });

  test.each([
    {
      name: "flags regular TS function exceeding 120 LOC",
      file: "apps/kabiro/src/demo/helper.ts",
      source: `export function tooLong() {\n${"  const x = 1;\n".repeat(122)}  return 1;\n}\n`,
      expected: 125,
    },
    {
      name: "allows Solid component up to 250 LOC",
      file: "apps/kabiro/src/demo/view.tsx",
      source: `export function GoodView() {\n${"  const x = 1;\n".repeat(200)}  return <div />;\n}\n`,
      expected: 0,
    },
    {
      name: "flags Solid component exceeding 250 LOC",
      file: "apps/kabiro/src/demo/view.tsx",
      source: `export function HugeView() {\n${"  const x = 1;\n".repeat(252)}  return <div />;\n}\n`,
      expected: 255,
    },
  ])("$name", ({ file, source, expected }) => {
    expect(findMaxExcessiveTSFunctionLines(file, source)).toBe(expected);
  });

  test.each([
    {
      name: "flags Go function exceeding 120 LOC",
      source: `package demo\nfunc longFn() {\n${"\tx := 1\n".repeat(125)}}\n`,
      expected: 127,
    },
    {
      name: "allows Go function within 120 LOC",
      source: `package demo\nfunc shortFn() {\n${"\tx := 1\n".repeat(20)}}\n`,
      expected: 0,
    },
  ])("$name", ({ source, expected }) => {
    expect(findMaxExcessiveGoFunctionLines(source)).toBe(expected);
  });

  test.each([
    {
      name: "flags empty catch block without rationale comment",
      source: `try { work(); } catch {}`,
      expected: 1,
    },
    {
      name: "allows catch block with explicit rationale comment",
      source: `try { work(); } catch {\n  // Socket may already be closed.\n}`,
      expected: 0,
    },
    {
      name: "ignores catch inside string literal",
      source: `const s = "try{}catch{}";`,
      expected: 0,
    },
  ])("$name", ({ source, expected }) => {
    expect(findEmptyCatchViolations("apps/kabiro/src/demo/a.ts", source)).toHaveLength(expected);
  });

  test.each([
    {
      name: "flags @ts-ignore comment",
      source: `// @ts-ignore\nconst x = 1;`,
      expected: 1,
    },
    {
      name: "flags biome-ignore without reason",
      source: `// biome-ignore lint/a11y/useKeyWithClickEvents\nconst x = 1;`,
      expected: 1,
    },
    {
      name: "allows biome-ignore with explicit reason",
      source: `// biome-ignore lint/a11y/useKeyWithClickEvents: delegated to button\nconst x = 1;`,
      expected: 0,
    },
  ])("$name", ({ source, expected }) => {
    expect(findSuppressionViolations("apps/kabiro/src/demo/a.ts", source)).toHaveLength(expected);
  });

  test.each([
    {
      name: "flags <Input> with onInput instead of onValueChange",
      source: `<Input value={x()} onInput={(e) => setX(e.currentTarget.value)} />`,
      expected: true,
    },
    {
      name: "flags <Textarea> with onInput instead of onValueChange",
      source: `<Textarea value={x()} onInput={(e) => setX(e.currentTarget.value)} />`,
      expected: true,
    },
    {
      name: "allows <Input> with onValueChange",
      source: `<Input value={x()} onValueChange={setX} />`,
      expected: false,
    },
  ])("$name", ({ source, expected }) => {
    expect(hasControlledInputOnInput(source)).toBe(expected);
  });
});
