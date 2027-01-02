import { describe, expect, spyOn, test } from "bun:test";
import type * as MonacoNS from "monaco-editor";
import { createRoot, createStore, flush } from "solid-js";
import { previewSearchSchema, standalonePreviewURL } from "../../app/navigation/params";
import { joinClass } from "../../app/ui/client";
import {
  isThemePreference,
  readStoredThemePreference,
  resolveThemePreference,
  THEME_STORAGE_KEY,
  writeStoredThemePreference,
} from "../../app/ui/theme";
import {
  claimCrossTabCooldown,
  clearAllDrafts,
  createWorkspaceTabChannel,
  parseWorkspaceTabMessage,
  readDraftText,
  writeDraftText,
} from "../../shared/browser-storage";
import { forgejoSsoURL, sourceReviewURL } from "../../shared/source-review";
import {
  applyProcessEvent,
  clampCompanionWidth,
  computeGitGutterHunks,
  DEFAULT_COMPANION_WIDTH,
  fileReloadDisposition,
  formatDiagnosticsFixPrompt,
  fuzzyMatchFiles,
  isCompanionRepoPath,
  isDeletedGitStatus,
  joinPath,
  normalizePath,
  parentDir,
  selectLandingTarget,
} from "../ide/ide-client";
import { detectLanguage, imageMimeType, isMarkdownPath, isSvgPath } from "../ide/ide-languages";
import {
  createIDELspManager,
  mapCompItems,
  mapWorkspaceSymbols,
  toWorkspaceURI,
} from "../ide/ide-lsp";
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
  runtimeWorkspaceURL,
} from "../runtime/runtime-workspace-state";

describe("IDE tab document lifetime", () => {
  test.each([true, false])("runtime scope survives pane visibility %s", async (active) => {
    const source = await Bun.file(`${import.meta.dir}/developer-ide-workspace.tsx`).text();
    const closure = source.slice(
      source.indexOf("  const runtimeRead ="),
      source.indexOf("  const runtimeCtx ="),
    );
    const code = new Bun.Transpiler({ loader: "ts" }).transformSync(closure);
    const props = { active, allowed: true, workspaceID: "w", projectID: "p" };
    const read = new Function("createAsyncRead", "props", `${code}; return runtimeRead;`)(
      (config: unknown) => config,
      props,
    );
    expect(read.scope()).toEqual({ workspaceID: "w", projectID: "p" });
    props.allowed = false;
    expect(read.scope()).toBeUndefined();
  });

  test.each(["ready", "closed", "failed", "reopened as code", "newer scope"])(
    "file paints before deferred diff is %s",
    async (scenario) => {
      const source = await Bun.file(`${import.meta.dir}/developer-ide-workspace.tsx`).text();
      const closure = source.slice(
        source.indexOf("  async function fetchFileTab("),
        source.indexOf("  function ensureTabLoaded("),
      );
      const code = new Bun.Transpiler({ loader: "ts" }).transformSync(closure);
      const deferred = Promise.withResolvers<{ original: string }>();
      const events: string[] = [];
      const doc: { diffRequest?: object | undefined } = {};
      let owned = true;
      const fetch = new Function(
        "getDoc",
        "c",
        "ownsDoc",
        "applyFileContent",
        "loadDiff",
        "updateTab",
        "applyDiff",
        "openTabInLsp",
        "rt",
        "refreshGutter",
        "showNotice",
        "plainErrorMessage",
        `${code}; return fetchFileTab;`,
      )(
        () => doc,
        { readFile: async () => ({ content: "code", binary: false }) },
        () => owned,
        () => events.push("file"),
        () => deferred.promise,
        () => events.push("diff"),
        () => {},
        () => {},
        {},
        async () => {},
        () => events.push("notice"),
        (message: string) => message,
      );
      await fetch("file.ts", { openDiff: true });
      expect(events).toEqual(["file"]);
      if (scenario === "closed") owned = false;
      if (scenario === "reopened as code") doc.diffRequest = undefined;
      if (scenario === "newer scope") doc.diffRequest = {};
      if (scenario === "failed") deferred.reject(new Error("diff unavailable"));
      else deferred.resolve({ original: "before" });
      await deferred.promise.catch(() => {});
      await Promise.resolve();
      expect(events).toEqual(
        scenario === "ready"
          ? ["file", "diff"]
          : scenario === "failed"
            ? ["file", "notice"]
            : ["file"],
      );
    },
  );

  test("landing selection does not wait for Git status", async () => {
    const source = await Bun.file(`${import.meta.dir}/developer-ide-workspace.tsx`).text();
    expect(source).toContain("() => (!tabsRestored() ? filesRead.data() : undefined)");
    expect(source).not.toContain("filesRead.data() && (gitRead.data()");
  });

  test.each(["file", "diff"])(
    "pending diff editor never exposes a stale %s buffer",
    async (kind) => {
      const source = await Bun.file(`${import.meta.dir}/../ide/ide-editor.tsx`).text();
      const start = source.indexOf("  const bindLoadedTab =");
      const code = new Bun.Transpiler({ loader: "ts" }).transformSync(
        source.slice(
          start,
          source.indexOf(
            "  createChangeEffect(",
            source.indexOf("  createChangeEffect(", start) + 1,
          ),
        ),
      );
      const events: unknown[] = [];
      const tab = {
        id: "next",
        path: "next.ts",
        kind,
        loadState: "ready",
        diff: { original: "before" },
      };
      new Function(
        "context",
        `const {createChangeEffect, props, ide, editor, viewStates, clearDiffModels, bindDiffTab, bindCodeTab, reveal, activeEd, editorReady, diffReady} = context; let activeTabId = "previous", activePath = "previous.ts", pendingJump, diffEditor; ${code}`,
      )({
        createChangeEffect: (read: () => unknown, change: (value: unknown) => void) =>
          change(read()),
        props: { tab },
        ide: { monaco: () => ({}), ensureModel: () => "next-model" },
        editor: {
          getModel: () => "previous-model",
          saveViewState: () => ({}),
          setModel: (model: unknown) => events.push(model),
        },
        viewStates: new Map(),
        clearDiffModels: () => {},
        bindDiffTab: () => events.push("diff"),
        bindCodeTab: (_monaco: unknown, _tab: unknown, model: unknown) => events.push(model),
        reveal: () => false,
        activeEd: () => undefined,
        editorReady: () => true,
        diffReady: () => false,
      });
      expect(events).toEqual(kind === "file" ? ["next-model"] : [null]);
      expect(source).toContain('props.tab?.kind !== "file"');
    },
  );

  test.each([
    ["@repos", true],
    ["@repos/lib/src/file.ts", true],
    ["@repos/lib/../file", true],
    ["@repos-other/file", false],
    ["src/@repos/file", false],
    ["src/file.ts", false],
    ["", false],
  ])("companion path boundary %s", (path, expected) =>
    expect(isCompanionRepoPath(path as string)).toBe(expected),
  );

  test.each([undefined, 1, 2])("completion insert format %s", (format) => {
    const m = {
      languages: { CompletionItemInsertTextRule: { InsertAsSnippet: 4 } },
    } as unknown as Pick<typeof MonacoNS, "languages">;
    const result = mapCompItems(
      m,
      [
        {
          label: "fn",
          insertText: `fn(\${1:value})$0`,
          ...(format === undefined ? {} : { insertTextFormat: format }),
        },
      ],
      { startLineNumber: 1, endLineNumber: 1, startColumn: 1, endColumn: 1 },
    );
    expect(result.suggestions[0]?.insertText).toBe(`fn(\${1:value})$0`);
    expect(result.suggestions[0]?.insertTextRules).toBe(format === 2 ? 4 : undefined);
  });

  test.each([
    ["kabiro-workspace://w/src/lib.ts", "src/lib.ts"],
    ["kabiro-workspace://other/src/lib.ts", undefined],
    ["file:///src/lib.ts", undefined],
    ["kabiro-workspace://w/%2E%2E/secret", undefined],
    ["kabiro-workspace://w/.git/config", undefined],
    ["kabiro-workspace://w/src/%ZZ", undefined],
  ])("workspace symbols accept only safe workspace locations %s", (uri, expected) => {
    const symbol = {
      name: "build",
      kind: 12,
      location: {
        uri,
        range: { start: { line: 2, character: 3 }, end: { line: 2, character: 4 } },
      },
    };
    const mapped = mapWorkspaceSymbols("w", [symbol, symbol]);
    expect(mapped[0]?.path).toBe(expected);
    expect(mapped.length).toBe(expected ? 1 : 0);
    if (expected) expect([mapped[0]?.line, mapped[0]?.column]).toEqual([3, 4]);
  });

  test.each([
    ["# build ", "workspace-symbols", "build"],
    ["#", "workspace-symbols", ""],
    ["@build", "symbols", "build"],
    ["> build", "commands", "build"],
    ["lib.ts", "files", "lib.ts"],
  ])("quick open query %s", async (raw, mode, query) => {
    const source = await Bun.file(`${import.meta.dir}/../ide/ide-quick-open.tsx`).text();
    const code = new Bun.Transpiler({ loader: "ts" }).transformSync(
      source.slice(
        source.indexOf("const parseQuickOpenQuery"),
        source.indexOf("const parseFileQuery"),
      ),
    );
    const parse = new Function(`${code}; return parseQuickOpenQuery;`)();
    expect(parse(raw)).toEqual({ mode, query });
  });

  test.each([0, 79, 100])("workspace symbols cap %s results", (count) => {
    const raw = Array.from({ length: count }, (_, index) => ({
      name: `symbol${index}`,
      location: { uri: toWorkspaceURI("w", `file${index}.ts`) },
    }));
    expect(mapWorkspaceSymbols("w", raw)).toHaveLength(Math.min(count, 80));
  });
  test.each([
    ["a.vue", "vue"],
    ["a.svelte", "svelte"],
    ["a.astro", "astro"],
    ["a.jsonc", "json"],
    ["a.scss", "css"],
    ["a.less", "css"],
    ["a.yml", "yaml"],
    ["a.sh", "shell"],
    ["a.c", "cpp"],
    ["a.cpp", "cpp"],
    ["a.tf", "terraform"],
    ["a.java", "java"],
    ["a.cs", "csharp"],
    ["a.kt", "kotlin"],
    ["a.php", "php"],
    ["a.rb", "ruby"],
    ["a.sql", "sql"],
  ])("detects LSP for %s", (path, language) => expect(detectLanguage(path).lspId).toBe(language));
  test("custom extensions select the configured language server", () => {
    expect(detectLanguage("a.custom", { "custom-ls": [".custom"] }).lspId).toBe("custom-ls");
    expect(detectLanguage("a.ts", { alternate: [".ts"] }).lspId).toBe("alternate");
    expect(detectLanguage("a.jsx", { alternate: [".jsx"] }).lspLanguageId).toBe("javascriptreact");
    expect(detectLanguage("a.c", { cpp: [".c"] }).lspLanguageId).toBe("c");
    expect(detectLanguage("a.custom", { alternate: [".custom"] }).lspLanguageId).toBe("alternate");
    expect(detectLanguage("a.foo", { mydsl: [".foo"] }).lspLanguageId).toBe("mydsl");
  });
  test.each(["original", "modified"])(
    "model disposal detaches Monaco's registered diff %s model",
    async (side) => {
      const source = await Bun.file(`${import.meta.dir}/../ide/ide-editor.tsx`).text();
      const code = new Bun.Transpiler({ loader: "ts" }).transformSync(
        source.slice(
          source.indexOf("const detachFromDiff ="),
          source.indexOf("export const getWorkspaceModel"),
        ),
      );
      const detach = new Function(`${code}; return detachFromDiff;`)();
      const model = {};
      let pair: { original: object; modified: object } | null = {
        original: side === "original" ? model : {},
        modified: side === "modified" ? model : {},
      };
      const other = { original: {}, modified: {} };
      const editors = [
        {
          getModel: () => pair,
          setModel: (next: null) => {
            pair = next;
          },
        },
        {
          getModel: () => other,
          setModel: () => {
            throw new Error("unrelated diff detached");
          },
        },
      ];
      detach({ editor: { getDiffEditors: () => editors } }, model);
      expect(pair).toBeNull();
      expect(source).not.toContain("activeDiffEditors");
    },
  );

  test.each(
    ["load", "reload", "save", "open diff", "toggle diff"].flatMap((operation) =>
      ["pending buffer", "Monaco model"].map((buffer) => [operation, buffer]),
    ),
  )("late %s cannot mutate a reopened incarnation's %s", async (operation, buffer) => {
    const source = await Bun.file(`${import.meta.dir}/developer-ide-workspace.tsx`).text();
    const transpiler = new Bun.Transpiler({ loader: "ts" });
    const code = transpiler.transformSync(
      source.slice(source.indexOf("  type FileDoc ="), source.indexOf("  const timers =")) +
        source.slice(
          source.indexOf("  const setModelBuffer ="),
          source.indexOf("  const clearPathTimers ="),
        ) +
        source.slice(
          source.indexOf("  function applyFileContent("),
          source.indexOf("  function handleContentChange("),
        ) +
        source.slice(
          source.indexOf("  async function toggleDiff("),
          source.indexOf("  function renameOpenTabs("),
        ),
    );
    type Tab = {
      id: string;
      path: string;
      kind: string;
      loadState: string;
      version?: string;
      dirty: boolean;
      diff?: unknown;
    };
    const state = { tabs: [] as Tab[], primaryTabId: "file.ts" };
    const findTab = (id: string) => state.tabs.find((tab) => tab.id === id);
    const updateTab = (id: string, fn: (tab: Tab) => Tab) => {
      state.tabs = state.tabs.map((tab) => (tab.id === id ? fn(tab) : tab));
    };
    const file = (content: string) => ({ content, version: content, binary: false });
    let finish!: (value: unknown) => void;
    const late = new Promise<unknown>((resolve) => {
      finish = resolve;
    });
    let reads = 0;
    let diffs = 0;
    const client = {
      workspaceID: "w",
      readFile: () =>
        ++reads === 1 && (operation === "load" || operation === "reload")
          ? late
          : Promise.resolve(file("NEW")),
      writeFile: () => late,
    };
    const makeModel = () => ({
      value: "old edit",
      edits: [] as string[],
      getValue() {
        return this.value;
      },
      getAlternativeVersionId() {
        return this.edits.length;
      },
      getFullModelRange() {
        return {};
      },
      pushEditOperations(_cursor: unknown, edits: Array<{ text: string }>) {
        this.value = edits[0]?.text ?? "";
        this.edits.push(this.value);
      },
    });
    const models = { current: buffer === "Monaco model" ? makeModel() : undefined };
    const api = new Function(
      "context",
      `
        const { state, findTab, updateTab, c } = context;
        const rt = { disposed: false };
        const props = {};
        const prefs = { formatOnSave: false };
        const paneHandles = {};
        const canWrite = () => true;
        const isCompanionRepoPath = (p) => p === '@repos' || p.startsWith('@repos/');
        const clearTimer = () => {};
        const normalizePath = (p) => p;
        const makeFileTab = (path) => ({ id: path, path, kind: 'file', loadState: 'loading', dirty: false });
        const setState = (fn) => fn(state);
        const selectTargetPane = () => {};
        const openTabInLsp = () => {};
        const refreshGutter = () => {};
        const scheduleGitRefresh = () => {};
        const detectLanguage = () => ({ lspId: 'typescript' });
        const plainErrorMessage = (s) => s;
        const showNotice = () => {};
        const getWorkspaceModel = () => context.models.current;
        const ensureModel = () => context.models.current;
        const externalModels = new Set();
        const applyDiff = (tab, diff) => ({ ...tab, diff });
        const clearDiff = (tab) => ({ ...tab, diff: undefined });
        const loadDiff = context.loadDiff;
        const readBuffer = (path) => context.models.current?.getValue() ?? docs.get(path)?.pending ?? '';
        ${code}
        return { openFile, reloadFile, saveFile, toggleDiff, docs, readBuffer };
      `,
    )({
      state,
      findTab,
      updateTab,
      c: client,
      models,
      loadDiff: () => (++diffs === 1 ? late : Promise.resolve({ original: "BASE" })),
    });

    let pending: Promise<unknown>;
    if (operation === "load") pending = api.openFile("file.ts");
    else {
      // Start with a loaded document for Reload, Save, and Diff.
      state.tabs.push({
        id: "file.ts",
        path: "file.ts",
        kind: "file",
        loadState: "ready",
        version: "OLD",
        dirty: true,
      });
      api.docs.set("file.ts", { saved: "OLD", pending: "old edit" });
      pending =
        operation === "reload"
          ? api.reloadFile("file.ts")
          : operation === "save"
            ? api.saveFile("file.ts")
            : operation === "open diff"
              ? api.openFile("file.ts", undefined, { openDiff: true })
              : api.toggleDiff("file.ts");
      // Save begins on a microtask: ensure the old write is in flight before closing.
      await Promise.resolve();
    }
    const closedDoc = api.docs.get("file.ts");
    state.tabs = [];
    api.docs.delete("file.ts");
    if (models.current) models.current = makeModel();
    await api.openFile("file.ts");
    const reopened = api.docs.get("file.ts");
    expect(reopened).not.toBe(closedDoc);
    expect(api.readBuffer("file.ts")).toBe("NEW");
    if (models.current) models.current.pushEditOperations([], [{ text: "NEW unsaved edit" }]);
    else reopened.pending = "NEW unsaved edit";
    const undo = models.current?.edits.slice();
    updateTab("file.ts", (tab) => ({ ...tab, dirty: true }));
    const loaded = findTab("file.ts");
    if (!loaded) throw new Error("reopened file is missing");
    const before = { ...loaded };
    finish(operation.includes("diff") ? { original: "OLD" } : file("OLD"));
    await pending;
    expect(api.readBuffer("file.ts")).toBe("NEW unsaved edit");
    expect(reopened.saved).toBe("NEW");
    expect(findTab("file.ts")).toEqual(before);
    expect(models.current?.edits).toEqual(undo);
  });

  test.each(["base", "staged", "working", "unstaged"])(
    "deleted %s diff reads its scope's original revision",
    async (scope) => {
      const source = await Bun.file(`${import.meta.dir}/../ide/ide-workspace-ui.tsx`).text();
      const code = new Bun.Transpiler({ loader: "ts" })
        .transformSync(
          source.slice(
            source.indexOf("export async function resolveDiffPayload("),
            source.indexOf("export const applyDiff"),
          ),
        )
        .replace("export ", "");
      const resolve = new Function(`${code}; return resolveDiffPayload;`)();
      const refs: string[] = [];
      const payload = await resolve(
        {
          gitShow: async (_path: string, ref: string) => {
            refs.push(ref);
            return {
              content: ref === "merge-base" ? "BASE CONTENT" : ref === ":0:" ? "INDEX" : "",
            };
          },
        },
        "deleted.ts",
        scope,
        new Map(),
        "merge-base",
        true,
      );
      expect(payload).toEqual({
        original: scope === "base" ? "BASE CONTENT" : scope === "unstaged" ? "INDEX" : "",
        modified: "",
        readOnly: true,
        label: "Deleted",
        scope,
      });
      expect(refs).toEqual([
        scope === "base" ? "merge-base" : scope === "unstaged" ? ":0:" : "HEAD",
      ]);
    },
  );

  test.each(["empty index", "missing index", "expired owner", "changed HEAD"])(
    "diff originals and HEAD cache respect %s",
    async (scenario) => {
      const source = await Bun.file(`${import.meta.dir}/../ide/ide-workspace-ui.tsx`).text();
      const code = new Bun.Transpiler({ loader: "ts" })
        .transformSync(
          source.slice(
            source.indexOf("export async function resolveDiffPayload("),
            source.indexOf("export const applyDiff"),
          ),
        )
        .replace("export ", "");
      const resolve = new Function(`${code}; return resolveDiffPayload;`)();
      const cache = new Map<string, string>();
      const deferred = Promise.withResolvers<{ content: string }>();
      const index = scenario.includes("index");
      let currentOwner = true;
      const pending = resolve(
        {
          gitShow: async (_path: string, ref: string) => {
            if (ref === ":0:") return { content: "", exists: scenario === "empty index" };
            return deferred.promise;
          },
        },
        "file.ts",
        index ? "unstaged" : "working",
        cache,
        undefined,
        index,
        () => currentOwner,
      );
      if (!index) {
        currentOwner = false;
        cache.set("file.ts", "NEW HEAD");
      }
      deferred.resolve({ content: "OLD HEAD" });
      const payload = await pending;
      expect(payload.original).toBe(scenario === "empty index" ? "" : "OLD HEAD");
      expect(cache.get("file.ts")).toBe(
        index ? (scenario === "empty index" ? undefined : "OLD HEAD") : "NEW HEAD",
      );
      const workspace = await Bun.file(`${import.meta.dir}/developer-ide-workspace.tsx`).text();
      expect(workspace).toContain("docs.get(path) === doc && gitStatus()?.head === head");
    },
  );

  test.each([
    ["single pane", ["a"], [], undefined, [], [], ["a"]],
    ["shared split primary", ["a"], ["a"], "primary", ["a"], [], []],
    ["shared split secondary", ["a"], ["a"], "secondary", ["a"], [], []],
    ["last secondary tab", ["b"], ["a"], "secondary", ["b"], [], ["a"]],
    ["primary collapse", ["a"], ["b"], "primary", ["b"], [], ["a"]],
    ["close shared everywhere", ["a"], ["a"], undefined, [], [], ["a"]],
    ["close all before flush", ["a", "b"], ["a"], undefined, [], [], ["a", "b"]],
  ] as const)("%s", async (label, primary, secondary, pane, remaining, split, disposed) => {
    // Run the production closure without importing the browser-only Monaco/JSX graph.
    const source = await Bun.file(`${import.meta.dir}/developer-ide-workspace.tsx`).text();
    const closure = source.slice(
      source.indexOf("  const disposeClosedTab ="),
      source.indexOf("  function closeTab("),
    );
    const code = new Bun.Transpiler({ loader: "ts" }).transformSync(closure);
    createRoot((dispose) => {
      try {
        const [state, setState] = createStore({
          tabs: ["a", "b"].map((id) => ({ id, path: id, kind: "file", loadState: "ready" })),
          primaryTabIds: [...primary],
          primaryTabId: primary[0],
          secondaryTabIds: [...secondary],
          secondaryTabId: secondary[0],
          splitOpen: secondary.length > 0,
          focusedPane: "primary",
          pendingDiscardTabId: "a",
          gutterHunks: { a: [], b: [] },
        });
        const models: string[] = [];
        const lsp: string[] = [];
        const docs = new Map([
          ["a", {}],
          ["b", {}],
        ]);
        const gitHeadCache = new Map(docs);
        const close = new Function(
          "setState",
          "paneHandles",
          "clearPathTimers",
          "docs",
          "gitHeadCache",
          "rt",
          "detectLanguage",
          "disposeWorkspaceModel",
          "props",
          "c",
          "runtimeCtx",
          `${code}\nreturn forceCloseTab;`,
        )(
          setState,
          {},
          () => {},
          docs,
          gitHeadCache,
          { lsp: { closeDocument: (path: string) => lsp.push(path) } },
          () => ({ lspId: "typescript" }),
          (_monaco: unknown, _workspace: string, path: string) => models.push(path),
          { monaco: {} },
          { workspaceID: "w" },
          () => undefined,
        ) as (id: string, pane?: string) => void;
        close("a", pane);
        if (label === "close all before flush") close("b");
        flush();
        expect(state.primaryTabIds).toEqual([...remaining]);
        expect(state.secondaryTabIds).toEqual([...split]);
        expect(state.splitOpen).toBe(false);
        expect(models).toEqual([...disposed]);
        expect(lsp).toEqual([...disposed]);
        for (const id of disposed) {
          expect(docs.has(id)).toBe(false);
          expect(gitHeadCache.has(id)).toBe(false);
          expect(state.tabs.some((tab) => tab.id === id)).toBe(false);
        }
        if (disposed.some((id) => id === "a")) expect(state.pendingDiscardTabId).toBeUndefined();
      } finally {
        dispose();
      }
    });
  });
});

describe("preview-status, previewRuntimeURL, and source-review", () => {
  test.each(["personal", "ticket"] as const)(
    "%s workspace stays ready but a removed ad-hoc port has no live URL",
    (runtimeKind) => {
      const target = { attemptID: "workspace", appChannel: "app-port-5174" };
      const attempt = {
        id: "workspace",
        projectId: "project",
        workspaceId: "workspace",
        runtimeKind,
        state: "ready",
      };
      const app = {
        attemptID: "workspace",
        projectID: "project",
        channel: "app-port-5174",
        label: "Port 5174",
        state: "ready",
      };
      const attachedURL = previewRuntimeURL(target, true);
      expect(
        previewStatus({
          target,
          previews: [],
          previewsLoaded: false,
          attempt,
          phase: "loading",
          waited: 0,
        }).headline,
      ).not.toContain("closed");
      expect(
        runtimeWorkspaceURL(target, "project", [attempt], attachedURL, [], true, false, false),
      ).toBeUndefined();
      expect(runtimeWorkspaceURL(target, "project", [attempt], undefined, [app])).toBe(attachedURL);
      for (const previews of [
        [],
        [{ ...app, attemptID: "other" }],
        [{ ...app, channel: "app-port-5175" }],
      ]) {
        expect(
          runtimeWorkspaceURL(target, "project", [attempt], attachedURL, previews),
        ).toBeUndefined();
        for (const phase of ["loading", "failed"] as const) {
          expect(previewStatus({ target, previews, attempt, phase, waited: 0 })).toMatchObject({
            headline: "Port 5174 is closed.",
            detail: "Start a server on this port or choose another preview.",
          });
        }
      }
      // Missing declared apps retain their existing development-preview behavior.
      expect(
        runtimeWorkspaceURL({ ...target, appChannel: "app-web" }, "project", [attempt]),
      ).toBeDefined();
    },
  );
  test("ad-hoc port preview keeps the channel and workspace labels distinct", () => {
    const target = appPreviewTarget(
      "project",
      {
        projectID: "project",
        attemptID: "workspace",
        channel: "app-port-5174",
        label: "Port 5174 · Max",
        port: 5174,
        process: { state: "running" },
      },
      undefined,
    );
    expect(target).toMatchObject({
      kind: "development",
      channelLabel: "Port 5174",
      envTitle: "Max",
      appChannel: "app-port-5174",
      attemptId: "workspace",
    });
  });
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
        { attemptID: "a2", appChannel: "app-port-5174" },
        false,
        "/api/runtime-access?path=%2Fruntime%2Fa2%2Fpreview%2Fapp-port-5174%2F",
      ],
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
  test.each(["unavailable", "legacy", "shared-html"] as const)(
    "LSP routing %s",
    async (scenario) => {
      let sockets = 0;
      const original = globalThis.WebSocket;
      class Socket {
        static OPEN = 1;
        readyState = 0;
        constructor() {
          sockets++;
        }
        close() {}
      }
      globalThis.WebSocket = Socket as unknown as typeof WebSocket;
      const providers: MonacoNS.languages.HoverProvider[] = [];
      const manager = createIDELspManager({
        availableLanguages:
          scenario === "unavailable"
            ? []
            : scenario === "legacy"
              ? undefined
              : ["html", "vue", "astro"],
        monaco: {
          Uri: { parse: () => ({}) },
          editor: {
            registerEditorOpener: () => ({ dispose() {} }),
            getModel: () => null,
            getModels: () => [],
          },
          languages: new Proxy(
            {},
            {
              get: (_target, name) => (_id: string, provider: MonacoNS.languages.HoverProvider) => {
                if (name === "registerHoverProvider") providers.push(provider);
                return { dispose() {} };
              },
            },
          ),
        } as unknown as typeof MonacoNS,
        client: {
          workspaceID: "workspace",
          languageSocketURL: (id: string) => `ws://${id}`,
        } as Parameters<typeof createIDELspManager>[0]["client"],
        getContent: () => "",
        onDiagnosticsChange: () => {},
        onStatusChange: () => {},
        onOpenLocation: () => {},
      });
      try {
        for (const lang of ["html", "vue", "astro"])
          manager.openDocument(`a.${lang}`, "html", lang, lang);
        if (scenario === "unavailable") {
          expect(sockets).toBe(0);
          expect(providers).toHaveLength(0);
        } else {
          expect(sockets).toBe(3);
          const model = {
            uri: {
              scheme: "kabiro-workspace",
              authority: "workspace",
              toString: () => toWorkspaceURI("workspace", "a.html"),
            },
          } as MonacoNS.editor.ITextModel;
          for (const provider of providers.slice(1))
            expect(
              await provider.provideHover(
                model,
                { lineNumber: 1, column: 1 } as MonacoNS.Position,
                { isCancellationRequested: false } as MonacoNS.CancellationToken,
              ),
            ).toBeNull();
        }
      } finally {
        manager.dispose();
        globalThis.WebSocket = original;
      }
    },
  );
  test.each([
    ["own save, clean", "saved", { version: "saved" }, false, "unchanged", "saved"],
    ["own save, subsequent typing", "saved", { version: "saved" }, true, "unchanged", "saved"],
    [
      "conditional read",
      "saved",
      { version: "saved", notModified: true },
      true,
      "unchanged",
      "saved",
    ],
    ["immediate external edit, clean", "saved", { version: "external" }, false, "reload", "saved"],
    ["immediate external edit, dirty", "saved", { version: "external" }, true, "conflict", "saved"],
    ["typing during read", "saved", { version: "external" }, true, "conflict", "saved"],
    ["missing ETag must not hide an edit", "", { version: "" }, true, "conflict", ""],
    [
      "completed overwrite during read",
      "new-save",
      { version: "external" },
      false,
      "retry",
      "old-save",
    ],
    [
      "completed save during conditional read",
      "new-save",
      { version: "old-save", notModified: true },
      false,
      "retry",
      "old-save",
    ],
  ] as const)("disk convergence: %s", (_label, saved, disk, dirty, expected, readVersion) => {
    expect(fileReloadDisposition(saved, disk, dirty, readVersion)).toBe(expected);
  });

  test("Container LSP recovers after repeated startup failures without losing open documents", async () => {
    const sockets: TestSocket[] = [];
    class TestSocket {
      static OPEN = 1;
      readyState = 0;
      onopen?: () => void;
      onclose?: () => void;
      onerror?: () => void;
      onmessage?: (event: { data: string }) => void;
      sent: Array<{ method: string; params: unknown }> = [];
      constructor(_url: string) {
        sockets.push(this);
      }
      open() {
        this.readyState = TestSocket.OPEN;
        this.onopen?.();
      }
      close() {
        this.readyState = 3;
        this.onclose?.();
      }
      send(raw: string) {
        const message = JSON.parse(raw) as { id?: number; method: string; params: unknown };
        this.sent.push(message);
        if (message.id !== undefined)
          queueMicrotask(() =>
            this.onmessage?.({
              data: JSON.stringify({
                id: message.id,
                result:
                  message.method === "initialize"
                    ? { capabilities: { textDocumentSync: 2 } }
                    : { contents: "Container hover" },
              }),
            }),
          );
      }
    }
    const originalSocket = globalThis.WebSocket;
    globalThis.WebSocket = TestSocket as unknown as typeof WebSocket;
    let now = 1_000;
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    const providers = new Map<string, MonacoNS.languages.HoverProvider>();
    const uri = {
      scheme: "kabiro-workspace",
      authority: "workspace",
      toString: () => toWorkspaceURI("workspace", "app.ts"),
    };
    const model = { uri } as MonacoNS.editor.ITextModel;
    const m = {
      Uri: { parse: () => uri },
      editor: {
        registerEditorOpener: () => ({ dispose() {} }),
        getModel: () => null,
        getModels: () => [],
      },
      languages: new Proxy(
        {},
        {
          get: (_target, name) => (_id: string, provider: MonacoNS.languages.HoverProvider) => {
            providers.set(String(name), provider);
            return { dispose() {} };
          },
        },
      ),
    } as unknown as typeof MonacoNS;
    const statuses: string[] = [];
    const manager = createIDELspManager({
      monaco: m,
      client: {
        workspaceID: "workspace",
        languageSocketURL: () => "ws://lsp",
      } as unknown as Parameters<typeof createIDELspManager>[0]["client"],
      getContent: () => "const saved = 1;",
      onDiagnosticsChange: () => {},
      onStatusChange: (state) => statuses.push(state["typescript"] ?? "disposed"),
      onOpenLocation: () => {},
    });
    const hover = () =>
      providers
        .get("registerHoverProvider")
        ?.provideHover(
          model,
          { lineNumber: 1, column: 1 } as MonacoNS.Position,
          {} as MonacoNS.CancellationToken,
          {},
        );
    try {
      manager.openDocument("app.ts", "typescript", "typescript");
      sockets[0]?.close();
      expect(await hover()).toBeNull();
      now += 15_001;
      const second = hover();
      sockets[1]?.close();
      expect(await second).toBeNull();
      now += 15_001;
      const recovered = hover();
      sockets[2]?.open();
      expect(await recovered).toEqual({ contents: [{ value: "Container hover" }] });
      expect(
        sockets[2]?.sent.find((message) => message.method === "textDocument/didOpen")?.params,
      ).toEqual({
        textDocument: {
          uri: toWorkspaceURI("workspace", "app.ts"),
          version: 1,
          languageId: "typescript",
          text: "const saved = 1;",
        },
      });
      expect(statuses).toEqual([
        "connecting",
        "unavailable",
        "connecting",
        "unavailable",
        "connecting",
        "ready",
      ]);
    } finally {
      manager.dispose();
      globalThis.WebSocket = originalSocket;
      clock.mockRestore();
    }
  });

  test.each([
    ["src/app.ts", "typescript", "typescript"],
    ["apps/web/Page.astro", "html", "astro"],
    ["components/Card.vue", "html", "vue"],
    ["ui/Button.svelte", "html", "svelte"],
    ["cmd/main.go", "go", "go"],
    ["src/lib.rs", "rust", "rust"],
    ["scripts/train.py", "python", "python"],
    ["infra/main.tf", "hcl", "terraform"],
    ["Dockerfile.forms-api", "dockerfile", undefined],
    [".env.local", "ini", undefined],
    ["Cargo.toml", "ini", undefined],
  ] as const)("detectLanguage(%s) -> %s / lsp=%s", (path, monacoId, lspId) => {
    const lang = detectLanguage(path);
    expect([lang.monacoId, lang.lspId]).toEqual([monacoId, lspId]);
  });

  test.each([
    [
      "modified git file opens diff-first",
      ["README.md", "src/app.ts"],
      [{ path: "src/app.ts", status: " M" }],
      { path: "src/app.ts", openDiff: true, previewOpen: false },
    ],
    [
      "untracked git file opens directly without diff",
      ["README.md", "src/new.ts"],
      [{ path: "src/new.ts", status: "??" }],
      { path: "src/new.ts", openDiff: false, previewOpen: false },
    ],
    [
      "deleted-only git status falls back to README preview",
      ["README.md", "package.json"],
      [{ path: "old.ts", status: " D" }],
      { path: "README.md", openDiff: false, previewOpen: true },
    ],
    [
      "clean repo with README opens in Markdown preview",
      ["src/app.ts", "README.md", "package.json"],
      [],
      { path: "README.md", openDiff: false, previewOpen: true },
    ],
    [
      "clean repo without README falls back to package.json",
      ["src/app.ts", "package.json"],
      [],
      { path: "package.json", openDiff: false, previewOpen: false },
    ],
    [
      "nested-only repo falls back to first file",
      ["src/app.ts"],
      [],
      { path: "src/app.ts", openDiff: false, previewOpen: false },
    ],
    ["empty repo returns undefined", [], [], undefined],
  ] as const)("selectLandingTarget: %s", (_label, files, gitFiles, expected) => {
    expect(selectLandingTarget(files, gitFiles)).toEqual(expected);
  });

  test.each([
    [undefined, DEFAULT_COMPANION_WIDTH],
    [Number.NaN, DEFAULT_COMPANION_WIDTH],
    [120, 320],
    [420.4, 420],
    [900, 620],
  ] as const)("clampCompanionWidth(%s) -> %s", (input, expected) => {
    expect(clampCompanionWidth(input)).toBe(expected);
  });

  test.each([
    [" D", true],
    ["D ", true],
    ["D", true],
    [" M", false],
    ["??", false],
  ] as const)("isDeletedGitStatus(%s) -> %s", (status, expected) => {
    expect(isDeletedGitStatus(status)).toBe(expected);
  });

  test("formatDiagnosticsFixPrompt prioritizes errors, normalizes lines, and caps count/length", () => {
    expect(formatDiagnosticsFixPrompt([])).toBe("");
    const mixed = [
      { path: "src/a.ts", line: 3, column: 2, severity: "warning", message: "Unused var" },
      { path: "src/b.ts", line: 9, column: 5, severity: "error", message: "Type\n  mismatch" },
    ];
    const prompt = formatDiagnosticsFixPrompt(mixed);
    expect(prompt).toContain("src/b.ts:9:5");
    expect(prompt).toContain("Type mismatch");
    expect(prompt).not.toContain("src/a.ts");
    const warningsOnly = Array.from({ length: 12 }, (_, i) => ({
      path: `src/w${i}.ts`,
      line: i + 1,
      column: 1,
      severity: "warning",
      message: "Unused import",
    }));
    expect(formatDiagnosticsFixPrompt(warningsOnly)).toContain("problems (showing 10 of 12)");
    const manyErrors = Array.from({ length: 14 }, (_, i) => ({
      path: `src/f${i}.ts`,
      line: i + 1,
      column: 1,
      severity: "error",
      message: "x".repeat(250),
    }));
    const capped = formatDiagnosticsFixPrompt(manyErrors);
    expect(capped).toContain("showing 10 of 14");
    expect(capped).toContain("src/f9.ts:10:1");
    expect(capped.length).toBeLessThanOrEqual(2_000);
    expect(joinClass("base", ["bg-accent", "", "[&_svg]:rotate-90"])).toBe(
      "base bg-accent [&_svg]:rotate-90",
    );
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

  test.each([
    [
      {
        workspace: "01994a7d-0000-7000-8000-000000000010",
        channel: "app-port-5174",
        label: "Port 5174",
      },
      {
        workspace: "01994a7d-0000-7000-8000-000000000010",
        channel: "app-port-5174",
        label: "Port 5174",
      },
    ],
    [
      { workspace: "not-a-uuid", channel: "../etc/passwd", label: "   " },
      { workspace: undefined, channel: undefined, label: undefined },
    ],
  ])("previewSearchSchema parses %j", (input, expected) => {
    expect(previewSearchSchema.parse(input)).toEqual(expected);
  });

  test("standalonePreviewURL, cross-tab storage drafts/cooldown, and WorkspaceTabChannel priority ACK", async () => {
    const pid = "01994a7d-0000-7000-8000-000000000001";
    const ws = "01994a7d-0000-7000-8000-000000000010";
    expect(
      standalonePreviewURL(pid, { attemptID: ws, appChannel: "app-port-5174", label: "Port 5174" }),
    ).toBe(`/projects/${pid}/preview?workspace=${ws}&channel=app-port-5174&label=Port+5174`);

    // Draft persistence & cross-tab cooldown
    const localMap = new Map<string, string>();
    const fakeLocal = {
      get length() {
        return localMap.size;
      },
      key: (i: number) => [...localMap.keys()][i] ?? null,
      getItem: (k: string) => localMap.get(k) ?? null,
      setItem: (k: string, v: string) => void localMap.set(k, v),
      removeItem: (k: string) => void localMap.delete(k),
    };
    const prevLocal = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", { value: fakeLocal, configurable: true });
    try {
      writeDraftText("coding:ws1", "Build OTLP export");
      expect(readDraftText("coding:ws1")).toBe("Build OTLP export");
      clearAllDrafts();
      expect(readDraftText("coding:ws1")).toBeNull();
      expect(claimCrossTabCooldown("sound", 600, 1000, fakeLocal)).toBe(true);
      expect(claimCrossTabCooldown("sound", 600, 1200, fakeLocal)).toBe(false);
      expect(claimCrossTabCooldown("sound", 600, 1700, fakeLocal)).toBe(true);
    } finally {
      if (prevLocal) Object.defineProperty(globalThis, "localStorage", prevLocal);
      else Reflect.deleteProperty(globalThis, "localStorage");
    }

    // Message validation
    expect(parseWorkspaceTabMessage(null)).toBeNull();
    expect(
      parseWorkspaceTabMessage({ kind: "preview-element-picked", requestId: "r1" }),
    ).toBeNull();
    expect(
      parseWorkspaceTabMessage({
        kind: "preview-element-picked",
        requestId: "r1",
        projectId: pid,
        workspaceId: ws,
        prompt: "Update button",
      }),
    ).toEqual({
      kind: "preview-element-picked",
      requestId: "r1",
      projectId: pid,
      workspaceId: ws,
      prompt: "Update button",
    });

    // Priority ACK: standalone-ide wins cleanly over desktop without double-handling
    const channels = new Map<string, Set<(ev: MessageEvent) => void>>();
    const prevBC = globalThis.BroadcastChannel;
    class FakeBC {
      readonly listeners = new Set<(ev: MessageEvent) => void>();
      constructor(readonly name: string) {
        let group = channels.get(name);
        if (!group) {
          group = new Set();
          channels.set(name, group);
        }
      }
      addEventListener(_type: string, fn: (ev: MessageEvent) => void) {
        this.listeners.add(fn);
        channels.get(this.name)?.add(fn);
      }
      removeEventListener(_type: string, fn: (ev: MessageEvent) => void) {
        this.listeners.delete(fn);
        channels.get(this.name)?.delete(fn);
      }
      postMessage(data: unknown) {
        for (const fn of [...(channels.get(this.name) ?? [])]) {
          if (!this.listeners.has(fn)) fn({ data } as MessageEvent);
        }
      }
      close() {
        for (const fn of this.listeners) channels.get(this.name)?.delete(fn);
        this.listeners.clear();
      }
    }
    globalThis.BroadcastChannel = FakeBC as unknown as typeof BroadcastChannel;
    const sender = createWorkspaceTabChannel(ws);
    const ide = createWorkspaceTabChannel(ws);
    const desktop = createWorkspaceTabChannel(ws);
    const received: string[] = [];
    try {
      ide.listen("standalone-ide", (msg) => {
        if (msg.kind === "preview-element-picked") {
          received.push(`ide:${msg.prompt}`);
          return true;
        }
        return false;
      });
      desktop.listen("desktop", (msg) => {
        if (msg.kind === "preview-element-picked") {
          received.push(`desktop:${msg.prompt}`);
          return true;
        }
        return false;
      });
      const ack = await sender.sendWithAck({
        kind: "preview-element-picked",
        requestId: "req-1",
        projectId: pid,
        workspaceId: ws,
        prompt: "Update Save button",
      });
      await Bun.sleep(60);
      expect(ack).toBe("standalone-ide");
      expect(received).toEqual(["ide:Update Save button"]);
    } finally {
      sender.close();
      ide.close();
      desktop.close();
      globalThis.BroadcastChannel = prevBC;
    }
  });
});

import { appPreviewTarget } from "../../app/desktop/kabiro-agent-state";
