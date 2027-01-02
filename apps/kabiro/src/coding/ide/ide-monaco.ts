import type * as MonacoNS from "monaco-editor";

let monacoPromise: Promise<typeof MonacoNS> | undefined;
let diffPromise: Promise<void> | undefined;
let quickAccessPromise: Promise<void> | undefined;

// These providers register globally and can safely arrive after code editors exist.
export function loadMonacoQuickAccess(): Promise<void> {
  quickAccessPromise ??= Promise.all([
    import("monaco-editor/editor/standalone/browser/quickAccess/standaloneGotoLineQuickAccess.js"),
    import(
      "monaco-editor/editor/standalone/browser/quickAccess/standaloneGotoSymbolQuickAccess.js"
    ),
  ])
    .then(() => undefined)
    .catch((cause) => {
      quickAccessPromise = undefined;
      throw cause;
    });
  return quickAccessPromise;
}

export function loadMonacoDiff(): Promise<void> {
  diffPromise ??= loadMonaco()
    .then(() =>
      Promise.all([
        import("monaco-editor/editor/browser/widget/diffEditor/diffEditor.contribution.js"),
        import("monaco-editor/editor/contrib/diffEditorBreadcrumbs/browser/contribution.js"),
      ]),
    )
    .then(() => undefined)
    .catch((cause) => {
      diffPromise = undefined;
      throw cause;
    });
  return diffPromise;
}

const JSON_MONARCH: MonacoNS.languages.IMonarchLanguage = {
  tokenizer: {
    root: [
      [/[{}[\],:]/, "delimiter"],
      [/"(?:[^"\\]|\\.)*"(?=\s*:)/, "string.key.json"],
      [/"(?:[^"\\]|\\.)*"/, "string.value.json"],
      [/-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/, "number"],
      [/\b(?:true|false|null)\b/, "keyword"],
      [/\/\/.*$/, "comment"],
      [/\/\*/, "comment", "@comment"],
      [/\s+/, "white"],
    ],
    comment: [
      [/[^/*]+/, "comment"],
      [/\*\//, "comment", "@pop"],
      [/[/*]/, "comment"],
    ],
  },
};

export function loadMonaco(): Promise<typeof MonacoNS> {
  if (monacoPromise) return monacoPromise;
  monacoPromise = (async () => {
    const [api, EditorW] = await Promise.all([
      import("monaco-editor/editor/editor.api.js"),
      import("monaco-editor/editor/editor.worker.js?worker"),
      // Standard IDE editor features (no built-in TS/CSS/HTML/JSON language workers;
      // container LSP provides diagnostics, completion, hover, rename, and formatting).
      import("monaco-editor/editor/browser/coreCommands.js"),
      import("monaco-editor/editor/browser/widget/codeEditor/codeEditorWidget.js"),
      import("monaco-editor/editor/contrib/bracketMatching/browser/bracketMatching.js"),
      import("monaco-editor/editor/contrib/clipboard/browser/clipboard.js"),
      import("monaco-editor/editor/contrib/codeAction/browser/codeActionContributions.js"),
      import("monaco-editor/editor/contrib/colorPicker/browser/colorPickerContribution.js"),
      import("monaco-editor/editor/contrib/comment/browser/comment.js"),
      import("monaco-editor/editor/contrib/contextmenu/browser/contextmenu.js"),
      import("monaco-editor/editor/contrib/cursorUndo/browser/cursorUndo.js"),
      import("monaco-editor/editor/contrib/documentSymbols/browser/documentSymbols.js"),
      import("monaco-editor/editor/contrib/find/browser/findController.js"),
      import("monaco-editor/editor/contrib/folding/browser/folding.js"),
      import("monaco-editor/editor/contrib/format/browser/formatActions.js"),
      import("monaco-editor/editor/contrib/gotoError/browser/gotoError.js"),
      import("monaco-editor/editor/contrib/gotoSymbol/browser/goToCommands.js"),
      import("monaco-editor/editor/contrib/gotoSymbol/browser/link/goToDefinitionAtPosition.js"),
      import("monaco-editor/editor/contrib/hover/browser/hoverContribution.js"),
      import("monaco-editor/editor/contrib/indentation/browser/indentation.js"),
      import("monaco-editor/editor/contrib/inlayHints/browser/inlayHintsContribution.js"),
      import("monaco-editor/editor/contrib/lineSelection/browser/lineSelection.js"),
      import("monaco-editor/editor/contrib/linesOperations/browser/linesOperations.js"),
      import("monaco-editor/editor/contrib/links/browser/links.js"),
      import("monaco-editor/editor/contrib/multicursor/browser/multicursor.js"),
      import("monaco-editor/editor/contrib/parameterHints/browser/parameterHints.js"),
      import("monaco-editor/editor/contrib/rename/browser/rename.js"),
      import("monaco-editor/editor/contrib/semanticTokens/browser/documentSemanticTokens.js"),
      import("monaco-editor/editor/contrib/semanticTokens/browser/viewportSemanticTokens.js"),
      import("monaco-editor/editor/contrib/smartSelect/browser/smartSelect.js"),
      import("monaco-editor/editor/contrib/snippet/browser/snippetController2.js"),
      import("monaco-editor/editor/contrib/stickyScroll/browser/stickyScrollContribution.js"),
      import("monaco-editor/editor/contrib/suggest/browser/suggestController.js"),
      import("monaco-editor/editor/contrib/wordHighlighter/browser/wordHighlighter.js"),
      import("monaco-editor/editor/contrib/wordOperations/browser/wordOperations.js"),
      import(
        "monaco-editor/editor/standalone/browser/referenceSearch/standaloneReferenceSearch.js"
      ),
      import("monaco-editor/languages/definitions/register.all.js"),
    ]);
    const m = api as unknown as typeof MonacoNS;
    const g = globalThis as typeof globalThis & {
      MonacoEnvironment?: { getWorker(_id: string, label: string): Worker };
    };
    g.MonacoEnvironment ??= {
      getWorker: () => new EditorW.default(),
    };
    if (!m.languages.getLanguages().some((lang) => lang.id === "json")) {
      m.languages.register({
        id: "json",
        extensions: [".json", ".jsonc"],
        aliases: ["JSON", "json"],
        mimetypes: ["application/json"],
      });
      m.languages.setLanguageConfiguration("json", {
        wordPattern: /(-?\d*\.\d\w*)|([^`~!@#%^&*()\-=+[{]}\\|;:'",.<>\/?\s]+)/g,
        comments: { lineComment: "//", blockComment: ["/*", "*/"] },
        brackets: [
          ["{", "}"],
          ["[", "]"],
        ],
        autoClosingPairs: [
          { open: "{", close: "}" },
          { open: "[", close: "]" },
          { open: '"', close: '"', notIn: ["string"] },
        ],
      });
      m.languages.setMonarchTokensProvider("json", JSON_MONARCH);
    }
    // Editor-local controllers (sticky scroll, colors, references) must register
    // before editor creation; only global quick-access providers can warm later.
    const warmQuickAccess = () => void loadMonacoQuickAccess().catch(() => {});
    if (typeof requestIdleCallback === "function") requestIdleCallback(warmQuickAccess);
    else setTimeout(warmQuickAccess, 0);
    return m;
  })().catch((cause) => {
    monacoPromise = undefined;
    throw cause;
  });
  return monacoPromise;
}
