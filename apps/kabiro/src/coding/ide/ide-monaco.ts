import type * as MonacoNS from "monaco-editor";
import { defineKabiroMonacoThemes } from "./ide-theme";

let monacoPromise: Promise<typeof MonacoNS> | undefined;

export function loadMonaco(): Promise<typeof MonacoNS> {
  if (monacoPromise) return monacoPromise;
  monacoPromise = (async () => {
    const [m, EditorW, JsonW, CssW, HtmlW, TsW] = await Promise.all([
      import("monaco-editor"),
      import("monaco-editor/editor/editor.worker.js?worker"),
      import("monaco-editor/language/json/json.worker.js?worker"),
      import("monaco-editor/language/css/css.worker.js?worker"),
      import("monaco-editor/language/html/html.worker.js?worker"),
      import("monaco-editor/language/typescript/ts.worker.js?worker"),
    ]);
    const g = globalThis as typeof globalThis & {
      MonacoEnvironment?: { getWorker(_id: string, label: string): Worker };
    };
    const workers: Record<string, new () => Worker> = {
      json: JsonW.default,
      css: CssW.default,
      scss: CssW.default,
      less: CssW.default,
      html: HtmlW.default,
      handlebars: HtmlW.default,
      razor: HtmlW.default,
      typescript: TsW.default,
      javascript: TsW.default,
    };
    g.MonacoEnvironment ??= {
      getWorker: (_id, label) => new (workers[label] ?? EditorW.default)(),
    };
    // Browser ts.worker lacks container node_modules/tsconfig; container LSP owns semantic diagnostics.
    for (const d of [m.typescript.typescriptDefaults, m.typescript.javascriptDefaults])
      d.setDiagnosticsOptions({ noSemanticValidation: true, noSyntaxValidation: false });
    defineKabiroMonacoThemes(m);
    return m;
  })().catch((cause) => {
    monacoPromise = undefined;
    throw cause;
  });
  return monacoPromise;
}
