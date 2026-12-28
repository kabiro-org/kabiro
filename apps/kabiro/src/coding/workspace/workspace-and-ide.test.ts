import { describe, expect, test } from "bun:test";
import {
  isThemePreference,
  readStoredThemePreference,
  resolveThemePreference,
  THEME_STORAGE_KEY,
  writeStoredThemePreference,
} from "../../app/ui/theme";
import { forgejoSsoURL, sourceReviewURL } from "../../shared/source-review";
import {
  applyProcessEvent,
  computeGitGutterHunks,
  fuzzyMatchFiles,
  joinPath,
  normalizePath,
  parentDir,
} from "../ide/ide-client";
import { detectLanguage, imageMimeType, isMarkdownPath, isSvgPath } from "../ide/ide-languages";
import {
  monacoThemeName,
  parseAnsiOutput,
  xtermBackgroundForMode,
  xtermThemeForMode,
} from "../ide/ide-theme";
import {
  appResponseNotice,
  boundedCause,
  previewRuntimeURL,
  previewStatus,
} from "../runtime/runtime-workspace-state";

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

describe("Native Solid 2 IDE languages, search, processes, ANSI logs, and themes", () => {
  test.each([
    ["src/app.ts", "typescript", "typescript"],
    ["apps/web/Page.astro", "html", undefined],
    ["components/Card.vue", "html", undefined],
    ["ui/Button.svelte", "html", undefined],
    ["cmd/main.go", "go", "go"],
    ["src/lib.rs", "rust", "rust"],
    ["scripts/train.py", "python", "python"],
    ["infra/main.tf", "hcl", undefined],
    ["Dockerfile.forms-api", "dockerfile", undefined],
    [".env.local", "ini", undefined],
    ["Cargo.toml", "ini", undefined],
  ] as const)("detectLanguage(%s) -> %s / lsp=%s", (path, monacoId, lspId) => {
    const lang = detectLanguage(path);
    expect([lang.monacoId, lang.lspId]).toEqual([monacoId, lspId]);
  });

  test("fuzzy file search, process events, fallback outline, themes, and app theme preference", () => {
    expect([normalizePath("/src//a/"), parentDir("src/a/b.ts"), joinPath("src", "c.ts")]).toEqual([
      "src//a",
      "src/a",
      "src/c.ts",
    ]);
    expect(
      fuzzyMatchFiles(
        ["README.md", "src/index.ts", "src/invoice-export.ts", "test/app.ts"],
        "invexp",
      ),
    ).toEqual(["src/invoice-export.ts"]);

    const procs = applyProcessEvent(
      [{ name: "app", label: "Web", state: "running", output: "boot\n" }],
      "output",
      { name: "app", chunk: "ready\n" },
    );
    expect(procs[0]?.output).toBe("boot\nready\n");
    const updated = applyProcessEvent(procs, "state", { name: "app-api", state: "starting" });
    expect(updated.map((p) => p.name)).toEqual(["app", "app-api"]);

    const spans = parseAnsiOutput(
      "spinner\r\x1b[32mready\x1b[0m in \x1b[1m42ms\x1b[0m \x1b[38;5;31m256\x1b[0m",
    );
    expect(spans.map((s) => `${s.text}|${s.cls}`)).toEqual([
      "ready|text-success",
      " in |",
      "42ms|font-semibold",
      " |",
      "256|",
    ]);

    expect([
      imageMimeType("assets/hero.png"),
      imageMimeType("logo.svg"),
      imageMimeType("src/app.ts"),
      isSvgPath("icon.SVG"),
      isMarkdownPath("README.md"),
      detectLanguage("App.tsx").lspLanguageId,
      detectLanguage("App.jsx").lspLanguageId,
    ]).toEqual([
      "image/png",
      "image/svg+xml",
      undefined,
      true,
      true,
      "typescriptreact",
      "javascriptreact",
    ]);

    const hunks = computeGitGutterHunks("a\nb\nc\nd\n", "a\nB\nc\nd\ne\n");
    expect(hunks).toEqual({
      added: [[5, 5]],
      modified: [[2, 2]],
      deleted: [],
    });
    expect(computeGitGutterHunks("a\nb\nc\n", "a\nc\n")).toEqual({
      added: [],
      modified: [],
      deleted: [2],
    });
    // EOF deletion clamps marker line to the final content line instead of line N+1.
    expect(computeGitGutterHunks("a\nb\nc\n", "a\nb\n")).toEqual({
      added: [],
      modified: [],
      deleted: [2],
    });

    expect([monacoThemeName("light"), monacoThemeName("dark")]).toEqual([
      "kabiro-light",
      "kabiro-dark",
    ]);
    expect(xtermThemeForMode("dark").background).toBe(xtermBackgroundForMode("dark"));
    expect(xtermThemeForMode("dark").background).not.toBe(xtermThemeForMode("light").background);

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
