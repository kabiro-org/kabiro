import { describe, expect, test } from "bun:test";
import {
  isTreeTouchClick,
  treeTouchGesture,
} from "../../../../../deploy/theia-ide/kabiro-ide-extension/src/browser/kabiro-dom";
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
import { forgejoSsoURL, sourceReviewURL } from "../../shared/source-review";
import {
  appResponseNotice,
  boundedCause,
  previewRuntimeURL,
  previewStatus,
} from "../runtime/runtime-workspace-state";
import { isEditorApplicationFile } from "./developer-ide-edge";
import { developmentPreviewMessage, handleEditorFrameMessage } from "./ide-messages";

const [ATTEMPT_ID, WORKSPACE_ID] = [
  "01994a7d-0000-7000-8000-000000000001",
  "01994a7d-0000-7000-8000-000000000002",
];

describe("preview-status, previewRuntimeURL, and source-review", () => {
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
  ] as const)("previewStatus loading: %s", (_l, input, head, detail) => {
    const s = previewStatus({ ...input, phase: "loading" });
    expect(s.headline).toContain(head);
    if (detail) expect(s.detail).toContain(detail);
  });

  test("previewStatus failures, previewRuntimeURL, and sourceReviewURL", () => {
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

    for (const [target, embed, expected] of [
      [{}, false, undefined],
      [{ attemptID: "a2" }, false, "/api/runtime-access?path=%2Fruntime%2Fa2%2Fapp%2F"],
      [{ attemptID: "a2" }, true, "/api/runtime-access?embed=1&path=%2Fruntime%2Fa2%2Fapp%2F"],
      [
        { attemptID: "a2", appChannel: "web" },
        false,
        "/api/runtime-access?path=%2Fruntime%2Fa2%2Fpreview%2Fweb%2F",
      ],
    ] as const)
      expect(previewRuntimeURL(target, embed)).toBe(expected);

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

describe("editor file guard, themes, touch gestures, and preview messages", () => {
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

  test("IDE messages, themes, touch gestures, and app theme preference", () => {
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

    const failed: Array<[string, string]> = [];
    handleEditorFrameMessage(
      {
        type: "kabiro:workspace-failed",
        workspaceID: WORKSPACE_ID,
        error: "Saved .kabiro/actor-template.json is required for Workspace Start",
      },
      {
        workspaceID: WORKSPACE_ID,
        selectedWorkspaceID: undefined,
        navigation: undefined,
        parsePreview: developmentPreviewMessage,
        onPreview: () => {},
        onNavigationOutcome: undefined,
        onReady: () => {},
        onWorkspaceSelected: () => {},
        onWorkspaceFailed: (id, err) => failed.push([id, err]),
      },
    );
    expect(failed).toEqual([
      [WORKSPACE_ID, "Saved .kabiro/actor-template.json is required for Workspace Start"],
    ]);
  });
});
