import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliCompressSync } from "node:zlib";
import type { createDatabase } from "#db/client";
import { personalWorkspaceIdentity } from "#domain/digests";
import {
  isTreeTouchClick,
  treeTouchGesture,
} from "../../../../../deploy/theia-ide/kabiro-ide-extension/src/browser/kabiro-dom";
import { openKabiroPreview } from "../../../../../deploy/theia-ide/kabiro-ide-extension/src/browser/kabiro-runtime-context";
import {
  kabiroDarkTheme,
  kabiroTheme,
  kabiroThemeIDForMode,
  parseKabiroThemeSyncMessage,
} from "../../../../../deploy/theia-ide/kabiro-ide-extension/src/browser/kabiro-theme";
import { luminance } from "../../../../../test/fixtures/visual-contrast";
import {
  isThemePreference,
  readStoredThemePreference,
  resolveThemePreference,
  THEME_STORAGE_KEY,
  writeStoredThemePreference,
} from "../../app/ui/theme";
import { CommandError } from "../../shared/command-error";
import { forgejoSsoURL, sourceReviewURL } from "../../shared/source-review";
import {
  closeWorkspaceTabState,
  followStagingPromotion,
  openWorkspaceTabState,
  selectedWorkspaceTab,
  type WorkspaceTab,
  workspaceTabRuntimeURL,
} from "../../shared/workspace-tabs";
import { appResponseNotice, boundedCause, previewStatus } from "../runtime/runtime-workspace-state";
import { createDeveloperIDEEdge, isEditorApplicationFile } from "./developer-ide-edge";
import { developmentPreviewMessage } from "./ide-messages";

const [ATTEMPT_ID, WORKSPACE_ID] = [
  "01994a7d-0000-7000-8000-000000000001",
  "01994a7d-0000-7000-8000-000000000002",
];

describe("preview-status, workspace-tabs, and source-review", () => {
  const app = { label: "App", port: 3000, state: "ready" };
  test.each([
    [
      "starting",
      { attempt: { state: "starting" }, app, waited: 5_000 },
      "Starting preview",
      undefined,
    ],
    [
      "paused",
      { attempt: { state: "paused" }, app, waited: 0 },
      "Waking preview…",
      "as soon as the app responds",
    ],
    [
      "waiting",
      { attempt: { state: "ready" }, app, waited: 5_000 },
      "Waiting for the app on port 3000…",
      undefined,
    ],
    [
      "slow",
      { attempt: { state: "ready" }, app, waited: 31_000 },
      "hasn't responded yet",
      "Still waiting",
    ],
    ["generic", { waited: 0 }, "Opening preview…", undefined],
    ["generic slow", { waited: 31_000 }, "taking longer than usual", undefined],
    [
      "capacity wait",
      { attempt: { state: "starting", computeWait: "capacity" as const }, waited: 0 },
      "available workspace",
      undefined,
    ],
  ] as const)("previewStatus loading: %s", (_l, input, head, detail) => {
    const s = previewStatus({ ...input, phase: "loading" });
    expect(s.headline).toContain(head);
    if (detail) expect(s.detail).toContain(detail);
  });

  test("previewStatus failures, workspace tabs, staging promotion, and sourceReviewURL", () => {
    for (const [process, cause] of [
      [{ state: "failed", exitCode: 1 }, "exited with code 1"],
      [{ state: "stopped" }, "isn't running"],
    ] as const) {
      const s = previewStatus({
        attempt: { state: "ready" },
        app: { ...app, process },
        waited: 1_000,
        phase: "failed",
      });
      expect([s.cause?.includes(cause), s.detail?.includes("restarts automatically")]).toEqual([
        true,
        true,
      ]);
    }
    expect(
      previewStatus({
        attempt: { state: "failed", failure: "Health check timed out after 120 s" },
        app,
        waited: 1_000,
        phase: "failed",
        unreachable: true,
      }).cause,
    ).toBe("Health check timed out after 120 s");
    expect(
      previewStatus({
        attempt: { state: "ready" },
        app,
        waited: 60_000,
        phase: "failed",
        unreachable: true,
      }).cause,
    ).toContain("health check");
    expect(
      previewStatus({ attempt: { state: "ready" }, app, waited: 0, phase: "failed" }).cause,
    ).toContain("Could not reach the preview");
    expect([appResponseNotice(503, app)?.includes("503"), appResponseNotice(200, app)]).toEqual([
      true,
      undefined,
    ]);
    const bounded = previewStatus({
      attempt: { state: "starting", failure: `restore failed: ${"criu failed ".repeat(40)}` },
      waited: 0,
      phase: "failed",
    }).cause;
    expect([
      (bounded?.length ?? 0) <= 241,
      bounded?.endsWith("…"),
      boundedCause("App exited 7"),
    ]).toEqual([true, true, "App exited 7"]);

    const ticket: WorkspaceTab = { id: "ticket:1", view: "ticket", label: "Ticket" };
    const ide: WorkspaceTab = { id: "ide:1", view: "ide", label: "IDE" };
    const preview: WorkspaceTab = { id: "preview:1", view: "preview", label: "Preview" };
    const web: WorkspaceTab = {
      ...preview,
      id: "preview:staging:project:app",
      appChannel: "app",
      attemptID: "old",
    };
    const dev: WorkspaceTab = {
      ...preview,
      id: "preview:app:dev:app-forms",
      appChannel: "app-forms",
      attemptID: "dev",
    };
    expect(
      followStagingPromotion({ tabs: [web, dev], activeTabID: web.id }, "project", "new").tabs,
    ).toEqual([{ ...web, attemptID: "new" }, dev]);
    const st = { tabs: [ticket, ide], activeTabID: ticket.id };
    expect(followStagingPromotion(st, "other", "new")).toBe(st);
    expect(
      selectedWorkspaceTab(
        openWorkspaceTabState({ tabs: [ticket] }, { ...ticket, label: "Renamed" }),
      )?.label,
    ).toBe("Renamed");
    expect(
      closeWorkspaceTabState({ tabs: [ticket, ide, preview], activeTabID: ide.id }, ide.id),
    ).toMatchObject({ state: { tabs: [ticket, preview], activeTabID: preview.id } });
    const tabCases: Array<[WorkspaceTab, boolean, string | undefined]> = [
      [{ ...ide, workspaceID: "w1" }, false, "/api/developer-ide/access?workspace=w1"],
      [{ ...ide, workspaceID: "w1" }, true, "/api/developer-ide/access?embed=1&workspace=w1"],
      [{ ...ide, attemptID: "a1" }, false, undefined],
      [{ ...preview, attemptID: "a2" }, false, "/api/runtime-access?path=%2Fruntime%2Fa2%2Fapp%2F"],
      [
        { ...preview, attemptID: "a2", appChannel: "web" },
        false,
        "/api/runtime-access?path=%2Fruntime%2Fa2%2Fpreview%2Fweb%2F",
      ],
    ];
    for (const [tab, embed, expected] of tabCases)
      expect(workspaceTabRuntimeURL(tab, embed)).toBe(expected);

    expect([
      sourceReviewURL("http://127.0.0.1:33030/owned/project/pulls/7"),
      sourceReviewURL(
        "https://forge.example/prefix/owned/project/pulls/12/?tab=conversation#latest",
      ),
      sourceReviewURL("javascript:alert(1)"),
      sourceReviewURL("https://forge.example/a/b/pulls/0"),
      forgejoSsoURL("https://git.kabiro.local/org/repo/pulls/2/files"),
      forgejoSsoURL("javascript:alert(1)"),
    ]).toEqual([
      "http://127.0.0.1:33030/owned/project/pulls/7/files",
      "https://forge.example/prefix/owned/project/pulls/12/files",
      undefined,
      undefined,
      "https://git.kabiro.local/org/repo/pulls/2/files",
      undefined,
    ]);
  });
});

describe("developer-ide-edge, themes, touch gestures, and preview bridge", () => {
  test.each([
    ["/bundle.js", true],
    ["/chunks/editor.mjs", true],
    ["/styles/main.css", true],
    ["/tree-sitter.wasm", true],
    ["/fonts/codicon.woff2", true],
    ["/icons/logo.svg", true],
    ["/index.html", false],
    ["/__kabiro/context.json", false],
    ["/../secret.js", false],
  ])("isEditorApplicationFile(%s) === %s", (path, expected) =>
    expect(isEditorApplicationFile(path)).toBe(expected),
  );

  test("injects kabiro-origin meta, forwards theme/workspace, and serves brotli static assets", async () => {
    const [userID, projectID, missingProjectID] = [
      "11111111-1111-4111-8111-111111111111",
      "22222222-2222-4222-8222-222222222222",
      "33333333-3333-4333-8333-333333333333",
    ];
    const expectedWsID = personalWorkspaceIdentity(projectID, userID).workspaceID;
    const brChunk = brotliCompressSync("export const ok = 1;");
    const chain = {
      from: () => chain,
      innerJoin: () => chain,
      where: () => chain,
      limit: async () => [{ id: "sess-1" }],
    };
    const database = { db: { select: () => chain } } as unknown as ReturnType<
      typeof createDatabase
    >;
    const bundleDir = mkdtempSync(join(tmpdir(), "kabiro-ide-unit-"));
    mkdirSync(join(bundleDir, "chunks"), { recursive: true });
    writeFileSync(
      join(bundleDir, "index.html"),
      '<!doctype html><html><head><meta name="kabiro-origin" content="https://spoof.test"><title>IDE</title></head><body></body></html>',
    );
    writeFileSync(join(bundleDir, "chunks/app-ABCD1234.mjs"), "export const ok = 1;");
    writeFileSync(join(bundleDir, "chunks/app-ABCD1234.mjs.br"), brChunk);
    try {
      const edge = createDeveloperIDEEdge(
        database,
        bundleDir,
        {
          get: async (w: string) => {
            if (w !== expectedWsID) throw new CommandError("not-found", "missing");
            return { workspaceID: w, label: "Personal", state: "ready" as const, failure: null };
          },
          forward: async () => Response.json({ ok: true }),
        } as never,
        "https://kabiro.example",
        {
          route: async () => null,
          socketData: async () => null,
          revokeEditor: () => {},
          sweep: () => {},
        } as never,
        { skipAccessCheck: true },
      );
      const issued = new URL(
        await edge.issue(userID, "sess-1", true, undefined, "dark", {
          accent: "#3f5e63",
          surface: "20 27 25",
          projectID,
        }),
      );
      expect([
        issued.searchParams.get("workspace"),
        issued.searchParams.get("theme"),
        issued.searchParams.get("accent"),
        issued.searchParams.get("surface"),
      ]).toEqual([expectedWsID, "dark", "#3f5e63", "20 27 25"]);
      expect(
        new URL(
          await edge.issue(userID, "sess-1", true, undefined, "light", {
            projectID: missingProjectID,
          }),
        ).searchParams.get("workspace"),
      ).toBeNull();

      const redeemed = await edge.route(new Request(issued));
      expect(redeemed.status).toBe(302);
      const cookie = (redeemed.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
      const editorURL = new URL(redeemed.headers.get("location") ?? "");
      const html = await (
        await edge.route(new Request(editorURL, { headers: { cookie, accept: "text/html" } }))
      ).text();
      expect([
        html.includes('<meta name="kabiro-origin" content="https://kabiro.example">'),
        html.includes("spoof.test"),
      ]).toEqual([true, false]);

      const chunkRes = await edge.route(
        new Request(new URL("chunks/app-ABCD1234.mjs", editorURL), {
          headers: { cookie, "accept-encoding": "gzip, br" },
        }),
      );
      expect([
        chunkRes.status,
        chunkRes.headers.get("content-encoding"),
        chunkRes.headers.get("cache-control"),
      ]).toEqual([200, "br", "private, max-age=31536000, immutable"]);
      expect(new Uint8Array(await chunkRes.arrayBuffer())).toEqual(new Uint8Array(brChunk));
    } finally {
      rmSync(bundleDir, { recursive: true, force: true });
    }
  });

  test("IDE messages, themes, touch gestures, and app theme preference", async () => {
    const orig = {
      w: Object.getOwnPropertyDescriptor(globalThis, "window"),
      d: Object.getOwnPropertyDescriptor(globalThis, "document"),
      f: Object.getOwnPropertyDescriptor(globalThis, "fetch"),
    };
    const targets: string[] = [];
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        location: {
          href: `http://user.1.h3000.editor.runtime.localhost:3000/editor/${ATTEMPT_ID}/1/`,
        },
        parent: { postMessage: (_m: unknown, t: string) => targets.push(t) },
      },
    });
    Object.defineProperty(globalThis, "document", { configurable: true, value: { referrer: "" } });
    Object.defineProperty(globalThis, "fetch", {
      configurable: true,
      value: async () => Response.json({ kabiroOrigin: "http://127.0.0.1:3000" }),
    });
    try {
      await openKabiroPreview(
        { workspaceID: WORKSPACE_ID, attemptID: ATTEMPT_ID },
        "app-worker",
        "Worker monitor",
      );
      expect(targets).toEqual(["http://127.0.0.1:3000"]);
    } finally {
      if (orig.w) Object.defineProperty(globalThis, "window", orig.w);
      else Reflect.deleteProperty(globalThis, "window");
      if (orig.d) Object.defineProperty(globalThis, "document", orig.d);
      else Reflect.deleteProperty(globalThis, "document");
      if (orig.f) Object.defineProperty(globalThis, "fetch", orig.f);
    }

    const valid = {
      type: "kabiro:open-development-preview" as const,
      attemptID: ATTEMPT_ID,
      workspaceID: WORKSPACE_ID,
      process: "app-worker",
      label: "Worker monitor",
    };
    expect([
      developmentPreviewMessage(valid),
      developmentPreviewMessage({ ...valid, process: "ide" }),
    ]).toEqual([valid, undefined]);

    const colors: Readonly<Record<string, string>> = kabiroTheme.json.colors;
    const lum = (k: string) => {
      const hex = colors[k] ?? "#000000";
      return luminance([1, 3, 5].map((s) => Number.parseInt(hex.slice(s, s + 2), 16)));
    };
    const contrast = (a: number, b: number) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    expect(
      contrast(lum("activityBar.background"), lum("activityBar.foreground")),
    ).toBeGreaterThanOrEqual(3);
    expect(
      contrast(lum("editor.background"), lum("editorLineNumber.foreground")),
    ).toBeGreaterThanOrEqual(4.5);
    expect([
      kabiroTheme.json.semanticHighlighting,
      kabiroDarkTheme.uiTheme,
      kabiroThemeIDForMode("dark"),
      parseKabiroThemeSyncMessage({ type: "kabiro:set-theme", theme: "dark" })?.mode,
      parseKabiroThemeSyncMessage({ type: "kabiro:set-theme", theme: "sepia" }),
    ]).toEqual([true, "vs-dark", "kabiro-dark", "dark", undefined]);

    const ptr = {
      pointerId: 1,
      pointerType: "touch",
      isPrimary: true,
      button: 0,
      clientX: 12,
      clientY: 24,
    };
    const g = treeTouchGesture();
    g.down(ptr, "kabiro-workspace://owned/package.json");
    expect([
      g.up({ ...ptr, clientX: 14 }),
      g.up(ptr),
      isTreeTouchClick({ pointerType: "touch" } as unknown as Event),
      isTreeTouchClick({ pointerType: "mouse" } as unknown as Event),
    ]).toEqual(["kabiro-workspace://owned/package.json", undefined, true, false]);

    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    };
    writeStoredThemePreference("dark", storage);
    expect([
      isThemePreference("dark"),
      isThemePreference("auto"),
      resolveThemePreference("system", true),
      readStoredThemePreference(storage),
      store.get(THEME_STORAGE_KEY),
    ]).toEqual([true, false, "dark", "dark", "dark"]);
    writeStoredThemePreference("system", storage);
    expect(store.has(THEME_STORAGE_KEY)).toBe(false);
  });
});
