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

  test("rejects browser imports of controller-*, hub-*, and platform/server-functions/endpoint.ts", () => {
    for (const target of [
      "apps/kabiro/src/coding/runtime/controller-views.ts",
      "apps/kabiro/src/coding/runtime/hub-frames.ts",
      "apps/kabiro/src/platform/server-functions/endpoint.ts",
    ]) {
      const result = analyzeArchitecture(
        new Map([
          [target, "export const secret = 1;\n"],
          [
            "apps/kabiro/src/app/ui/view.tsx",
            `import { secret } from "../../${target.slice("apps/kabiro/src/".length, -3)}";\nexport const view = secret;\n`,
          ],
        ]),
      );
      expect(result.violations.some((v) => v.includes("browser boundary rejects"))).toBe(true);
    }
  });

  test("enforces Tarjan SCC feature-cycle ratchet and platform->product upward import ratchet", () => {
    const threeWayCycle = analyzeArchitecture(
      new Map([
        ["apps/kabiro/src/planning/alpha/api.ts", 'export { b } from "../beta/api";\n'],
        ["apps/kabiro/src/planning/beta/api.ts", 'export { g } from "../gamma/api";\n'],
        ["apps/kabiro/src/planning/gamma/api.ts", 'export { a } from "../alpha/api";\n'],
      ]),
      { maxSccFeatureCount: 0 },
    );
    expect(threeWayCycle.sccFeatureCount).toBe(3);
    expect(
      threeWayCycle.violations.some((v) =>
        v.includes("feature-directory SCC ratchet exceeded (3 > 0"),
      ),
    ).toBe(true);

    const upward = analyzeArchitecture(
      new Map([
        ["apps/kabiro/src/planning/tickets/api.ts", "export const ticket = 1;\n"],
        [
          "apps/kabiro/src/platform/setup/check.ts",
          'import { ticket } from "../../planning/tickets/api";\nexport const v = ticket;\n',
        ],
      ]),
      { maxPlatformUpwardImports: 0 },
    );
    expect(upward.platformUpwardImports).toBe(1);
    expect(
      upward.violations.some((v) =>
        v.includes("platform/ -> product upward runtime import ratchet exceeded (1 > 0)"),
      ),
    ).toBe(true);
  });

  test("scans templates/starter-app/src browser-vs-server boundaries with Start compilation stripping", () => {
    const cleanStarter = analyzeArchitecture(
      new Map([
        [
          "templates/starter-app/src/proxy.ts",
          'import type { IncomingHttpHeaders } from "node:http";\nexport function appProxyContext(_h: IncomingHttpHeaders | Headers) { return undefined; }\n',
        ],
        [
          "templates/starter-app/src/base.ts",
          'import { appProxyContext } from "./proxy.ts";\nexport const applicationBase = () => appProxyContext(new Headers()) ?? "";\n',
        ],
        [
          "templates/starter-app/src/services.server.ts",
          'import postgres from "postgres";\nexport const database = { sql: postgres };\n',
        ],
        [
          "templates/starter-app/src/start.ts",
          'import { createStart } from "@tanstack/solid-start";\nexport const startInstance = createStart(() => ({}));\n',
        ],
        [
          "templates/starter-app/src/server-functions/middleware.ts",
          'import { getRequest } from "@tanstack/solid-start/server";\nimport { database } from "../services.server.ts";\nexport const sessionMiddleware = { getRequest, database };\n',
        ],
        [
          "templates/starter-app/src/server-functions/session.ts",
          'import { createServerFn } from "@tanstack/solid-start";\nimport { sessionMiddleware } from "./middleware.ts";\nexport const getSession = createServerFn({ method: "POST" }).handler(() => sessionMiddleware);\n',
        ],
        [
          "templates/starter-app/src/routes/health.ts",
          'import { database } from "../services.server.ts";\nexport const Route = { database };\n',
        ],
        [
          "templates/starter-app/src/routes/api/auth/$.ts",
          'import { database } from "../../../services.server.ts";\nexport const Route = { database };\n',
        ],
        [
          "templates/starter-app/src/web.tsx",
          'import { createAuthClient } from "better-auth/client";\nimport { applicationBase } from "./base.ts";\nimport { getSession } from "./server-functions/session.ts";\nexport const App = () => ({ createAuthClient, applicationBase, getSession });\n',
        ],
        [
          "templates/starter-app/src/routes/__root.tsx",
          'import { applicationBase } from "../base.ts";\nexport const Route = { applicationBase };\n',
        ],
        [
          "templates/starter-app/src/routes/index.tsx",
          'import { getSession } from "../server-functions/session.ts";\nimport { App } from "../web.tsx";\nexport const Route = { getSession, App };\n',
        ],
        [
          "templates/starter-app/src/routeTree.gen.ts",
          [
            'import { Route as Root } from "./routes/__root";',
            'import { Route as Index } from "./routes/index";',
            'import { Route as Health } from "./routes/health";',
            'import { Route as Auth } from "./routes/api/auth/$";',
            'import type { startInstance } from "./start.ts";',
            "export const routeTree = { Root, Index, Health, Auth };",
            "export type Cfg = typeof startInstance;",
          ].join("\n"),
        ],
        [
          "templates/starter-app/src/router.tsx",
          'import { applicationBase } from "./base.ts";\nimport { routeTree } from "./routeTree.gen.ts";\nexport const getRouter = () => ({ applicationBase, routeTree });\n',
        ],
        [
          "templates/starter-app/src/client.tsx",
          'import { applicationBase } from "./base.ts";\nexport const boot = () => applicationBase();\n',
        ],
      ]),
    );
    expect(cleanStarter.violations).toEqual([]);
    expect(cleanStarter.browserModules).toContain("templates/starter-app/src/web.tsx");
    expect(cleanStarter.browserModules).toContain("templates/starter-app/src/routes/index.tsx");
  });

  test.each([
    [
      "services.server.ts",
      'import { database } from "./services.server.ts";\nexport const x = database;\n',
    ],
    ["auth.ts", 'import { createAuth } from "./auth.ts";\nexport const x = createAuth;\n'],
    ["server.ts", 'import entry from "./server.ts";\nexport const x = entry;\n'],
    ["dev.ts", 'import "./dev.ts";\nexport const x = 1;\n'],
    ["otel.ts", 'import { exportOtelSpan } from "./otel.ts";\nexport const x = exportOtelSpan;\n'],
    [
      "db/client.ts",
      'import { createDatabase } from "./db/client.ts";\nexport const x = createDatabase;\n',
    ],
    ["postgres", 'import postgres from "postgres";\nexport const x = postgres;\n'],
    ["drizzle-orm", 'import { sql } from "drizzle-orm";\nexport const x = sql;\n'],
    [
      "better-auth server",
      'import { betterAuth } from "better-auth";\nexport const x = betterAuth;\n',
    ],
    [
      "@tanstack/solid-start/server",
      'import { getRequest } from "@tanstack/solid-start/server";\nexport const x = getRequest;\n',
    ],
    ["node:fs", 'import { readFileSync } from "node:fs";\nexport const x = readFileSync;\n'],
  ])("rejects Starter browser import of %s", (_label, source) => {
    const result = analyzeArchitecture(
      new Map([
        ["templates/starter-app/src/services.server.ts", "export const database = {};\n"],
        ["templates/starter-app/src/auth.ts", "export const createAuth = () => ({});\n"],
        ["templates/starter-app/src/server.ts", "export default {};\n"],
        ["templates/starter-app/src/dev.ts", "export {};\n"],
        ["templates/starter-app/src/otel.ts", "export const exportOtelSpan = () => {};\n"],
        ["templates/starter-app/src/db/client.ts", "export const createDatabase = () => ({});\n"],
        ["templates/starter-app/src/web.tsx", source],
      ]),
    );
    expect(result.violations.some((v) => v.includes("browser boundary rejects"))).toBe(true);
  });

  test("rejects Starter browser importing non-createServerFn server-functions/middleware.ts or runtime node:http in proxy.ts", () => {
    const middlewareLeak = analyzeArchitecture(
      new Map([
        [
          "templates/starter-app/src/server-functions/middleware.ts",
          'import { getRequest } from "@tanstack/solid-start/server";\nexport const sessionMiddleware = getRequest;\n',
        ],
        [
          "templates/starter-app/src/web.tsx",
          'import { sessionMiddleware } from "./server-functions/middleware.ts";\nexport const x = sessionMiddleware;\n',
        ],
      ]),
    );
    expect(
      middlewareLeak.violations.some((v) =>
        v.includes("browser boundary rejects @tanstack/solid-start/server"),
      ),
    ).toBe(true);

    const runtimeProxyNode = analyzeArchitecture(
      new Map([
        [
          "templates/starter-app/src/proxy.ts",
          'import { createServer } from "node:http";\nexport const appProxyContext = createServer;\n',
        ],
        [
          "templates/starter-app/src/base.ts",
          'import { appProxyContext } from "./proxy.ts";\nexport const base = appProxyContext;\n',
        ],
      ]),
    );
    expect(
      runtimeProxyNode.violations.some((v) => v.includes("browser boundary rejects node:http")),
    ).toBe(true);
  });
});
