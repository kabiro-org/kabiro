import { describe, expect, test } from "bun:test";
import { analyzeArchitecture, architectureViolations } from "../../scripts/testing/architecture";

describe("Kabiro architecture boundaries", () => {
  test("domain modules accept only domain peers and domain libraries, including #domain/* subpath imports", () => {
    const rootPkg = JSON.stringify({
      imports: {
        "#domain/*": "./packages/domain/src/*.ts",
        "#db/*": "./packages/db/src/*.ts",
      },
    });
    const clean = analyzeArchitecture(
      new Map([
        ["package.json", rootPkg],
        ["packages/domain/src/a.ts", 'import { z } from "zod";\nexport const a = z.string();\n'],
        ["packages/domain/src/b.ts", 'import { a } from "#domain/a";\nexport const b = a;\n'],
      ]),
    );
    expect(clean.violations).toEqual([]);

    const dirty = analyzeArchitecture(
      new Map([
        ["package.json", rootPkg],
        ["packages/db/src/client.ts", "export const db = {};\n"],
        ["packages/domain/src/bad.ts", 'import { db } from "#db/client";\nexport const x = db;\n'],
      ]),
    );
    expect(dirty.violations.some((v) => v.includes("domain boundary rejects #db/client"))).toBe(
      true,
    );
  });

  test("browser boundary rejects server implementations, native server libs, and unresolved #aliases", () => {
    for (const specifier of [
      "postgres",
      "drizzle-orm",
      "@napi-rs/canvas",
      "mammoth",
      "pdfjs-dist",
      "stream-json",
      "@modelcontextprotocol/client",
      "node:fs",
      "#db/nonexistent",
    ]) {
      const violations = architectureViolations(
        "apps/kabiro/src/app/ui/view.tsx",
        `import x from "${specifier}";\nexport const view = x;\n`,
      );
      expect(violations.length).toBeGreaterThan(0);
    }
  });

  test("compiled createServerFn modules stop browser traversal while ordinary modules in server-functions do not", () => {
    const compiledRPC = analyzeArchitecture(
      new Map([
        [
          "apps/kabiro/src/platform/server-functions/demo.ts",
          'import { createServerFn } from "@tanstack/solid-start";\nimport postgres from "postgres";\nexport const run = createServerFn({ method: "POST" }).handler(() => postgres);\n',
        ],
        [
          "apps/kabiro/src/app/ui/view.tsx",
          'import { run } from "../../platform/server-functions/demo";\nexport const view = run;\n',
        ],
      ]),
    );
    expect(compiledRPC.violations).toEqual([]);

    const fakeRPC = analyzeArchitecture(
      new Map([
        [
          "apps/kabiro/src/platform/server-functions/leak.ts",
          'import postgres from "postgres";\nexport const leak = () => postgres;\n',
        ],
        [
          "apps/kabiro/src/app/ui/view.tsx",
          'import { leak } from "../../platform/server-functions/leak";\nexport const view = leak;\n',
        ],
      ]),
    );
    expect(fakeRPC.violations.some((v) => v.includes("browser boundary rejects postgres"))).toBe(
      true,
    );
  });

  test("runtime dependency cycles fail while erased type-only edges do not cause false cycles", () => {
    const runtimeCycle = analyzeArchitecture(
      new Map([
        ["apps/kabiro/src/a.ts", 'import { b } from "./b";\nexport const a = () => b();\n'],
        ["apps/kabiro/src/b.ts", 'import { a } from "./a";\nexport const b = () => a();\n'],
      ]),
    );
    expect(runtimeCycle.violations.some((v) => v.includes("runtime dependency cycle"))).toBe(true);

    const typeOnlyCycle = analyzeArchitecture(
      new Map([
        ["apps/kabiro/src/a.ts", 'import type { B } from "./b";\nexport type A = { b?: B };\n'],
        ["apps/kabiro/src/b.ts", 'import type { A } from "./a";\nexport type B = { a?: A };\n'],
      ]),
    );
    expect(typeOnlyCycle.violations).toEqual([]);
  });

  test("cross-feature imports must target public feature entrypoints", () => {
    const denied = analyzeArchitecture(
      new Map([
        ["apps/kabiro/src/planning/alpha/internal.ts", "export const secret = 1;\n"],
        [
          "apps/kabiro/src/planning/beta/use.ts",
          'import { secret } from "../alpha/internal";\nexport { secret };\n',
        ],
      ]),
    );
    expect(denied.violations.some((v) => v.includes("feature boundary"))).toBe(true);

    const allowed = analyzeArchitecture(
      new Map([
        ["apps/kabiro/src/planning/alpha/internal.ts", "export const ok = 1;\n"],
        ["apps/kabiro/src/planning/alpha/api.ts", 'export { ok } from "./internal";\n'],
        [
          "apps/kabiro/src/planning/beta/use.ts",
          'import { ok } from "../alpha/api";\nexport const v = ok;\n',
        ],
      ]),
    );
    expect(allowed.violations).toEqual([]);
  });

  test("rejects new bidirectional runtime feature-directory cycles", () => {
    const mutual = analyzeArchitecture(
      new Map([
        ["apps/kabiro/src/planning/alpha/a.ts", "export const a = 1;\n"],
        ["apps/kabiro/src/planning/alpha/api.ts", 'export { a } from "./a";\n'],
        [
          "apps/kabiro/src/planning/alpha/use-beta.ts",
          'import { b } from "../beta/api";\nexport const ab = b;\n',
        ],
        ["apps/kabiro/src/planning/beta/b.ts", "export const b = 2;\n"],
        ["apps/kabiro/src/planning/beta/api.ts", 'export { b } from "./b";\n'],
        [
          "apps/kabiro/src/planning/beta/use-alpha.ts",
          'import { a } from "../alpha/api";\nexport const ba = a;\n',
        ],
      ]),
    );
    expect(
      mutual.violations.some((v) =>
        v.includes("feature-directory runtime cycle forbidden: planning/alpha <-> planning/beta"),
      ),
    ).toBe(true);
  });
});
