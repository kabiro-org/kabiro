import { describe, expect, test } from "bun:test";
import {
  findBrowserGatewayRootExecViolations,
  findEmptyCatchViolations,
  findFreshWriteAuthViolations,
  findLegacyTooltipViolations,
  findNonApiAuthorizeViolations,
  findSignalPropBagViolations,
  findSuppressionViolations,
  findTestContractViolations,
  findUnpooledCoordinationViolations,
  findUnsafeShellRunnerViolations,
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
      name: "rejects interface with >15 SourceAccessor props",
      source: `import type { SourceAccessor } from "solid-js";\ninterface GiantSourceProps {\n${Array.from(
        { length: 16 },
        (_, i) => `  s${i}: SourceAccessor<string>;`,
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
      name: "flags direct database.coordination() call",
      source: `const sql = database.coordination();\nawait sql\`SELECT 1\`;`,
      expected: 1,
    },
    {
      name: "allows pooled withAdvisoryLock helper",
      source: `await withAdvisoryLock(database, "k", async (sql) => sql\`SELECT 1\`);`,
      expected: 0,
    },
  ])("$name", ({ source, expected }) => {
    expect(findUnpooledCoordinationViolations("apps/kabiro/src/demo/a.ts", source)).toHaveLength(
      expected,
    );
  });

  test.each([
    {
      name: "flags ...process.env spread inside Bun.spawn",
      source: `Bun.spawn(["/bin/sh", "-c", script], { env: { ...process.env, FOO: "1" } });`,
      expected: 1,
    },
    {
      name: "flags JSON.stringify inside shell script template",
      source: `const s = ["set -euo pipefail", \`cd "$WORKDIR"/\${JSON.stringify(dir)}\`].join("\\n");`,
      expected: 1,
    },
    {
      name: "allows allowlisted env and single-quote shell escaping",
      source: `Bun.spawn(["/bin/sh", "-c", \`set -euo pipefail\\ncd "\${shellQuote(dir)}"\`], { env: { PATH: "/usr/bin" } });`,
      expected: 0,
    },
  ])("$name", ({ source, expected }) => {
    expect(
      findUnsafeShellRunnerViolations("apps/kabiro/src/deploy-targets/runner.ts", source),
    ).toHaveLength(expected);
  });

  test.each([
    {
      name: "flags authorizeAPI used for /runtime/ route",
      source: `async function upgradePreview(url: URL, request: Request) {\n  if (url.pathname.match(/^\\/runtime\\/([0-9a-f-]+)\\/desktop\\/vnc$/)) {\n    await accessController.authorizeAPI(request, userID);\n  }\n}`,
      expected: 1,
    },
    {
      name: "allows requireRuntime used for /runtime/ route",
      source: `async function upgradePreview(url: URL, request: Request) {\n  if (url.pathname.match(/^\\/runtime\\/([0-9a-f-]+)\\/desktop\\/vnc$/)) {\n    await accessController.requireRuntime(userID, attemptID, "app");\n  }\n}`,
      expected: 0,
    },
  ])("$name", ({ source, expected }) => {
    expect(
      findNonApiAuthorizeViolations("apps/kabiro/src/server/transport.ts", source),
    ).toHaveLength(expected);
  });

  test.each([
    {
      name: "flags sensitive server function using kabiroWrite instead of kabiroFreshWrite",
      source: `export const saveModelConnection = createServerFn({ method: "POST" }).handler(async (input) => kabiroWrite(async () => input));`,
      expected: 1,
    },
    {
      name: "allows sensitive server function using kabiroFreshWrite",
      source: `export const saveModelConnection = createServerFn({ method: "POST" }).handler(async (input) => kabiroFreshWrite(async () => input));`,
      expected: 0,
    },
  ])("$name", ({ source, expected }) => {
    expect(
      findFreshWriteAuthViolations("apps/kabiro/src/server-functions/models.ts", source),
    ).toHaveLength(expected);
  });

  test.each([
    {
      name: "flags legacy data-tooltip attribute",
      source: `<button data-tooltip="Save">Save</button>`,
      expected: 1,
    },
    {
      name: "allows accessible data-tip attribute",
      source: `<button data-tip="Save">Save</button>`,
      expected: 0,
    },
  ])("$name", ({ source, expected }) => {
    expect(findLegacyTooltipViolations("apps/kabiro/src/demo/view.tsx", source)).toHaveLength(
      expected,
    );
  });

  test.each([
    {
      name: "flags browser gateway exec.Command without privilege drop",
      source: `package browser\nfunc runUnsafe() {\n\tcmd := exec.Command("/bin/sh", "-c", "id")\n\t_ = cmd.Run()\n}\n`,
      expected: 1,
    },
    {
      name: "allows browser gateway exec.Command with prepareNativeBrowserProcess",
      source: `package browser\nfunc runSafe() {\n\tcmd := exec.Command("/bin/sh", "-c", "id")\n\tprepareNativeBrowserProcess(cmd)\n\t_ = cmd.Run()\n}\n`,
      expected: 0,
    },
    {
      name: "allows browser gateway exec.Command with prepareDesktopProcess",
      source: `package browser\nfunc runSafeDesktop() {\n\tcmd := exec.CommandContext(ctx, bin, args...)\n\tprepareDesktopProcess(cmd)\n\t_ = cmd.Run()\n}\n`,
      expected: 0,
    },
  ])("$name", ({ source, expected }) => {
    expect(
      findBrowserGatewayRootExecViolations(
        "services/runtime-connector/internal/browser/desktop_driver.go",
        source,
      ),
    ).toHaveLength(expected);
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
