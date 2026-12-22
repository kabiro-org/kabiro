import type * as MonacoNS from "monaco-editor";
import { registerCustomMonacoLanguages } from "./ide-languages";
import { defineKabiroMonacoThemes } from "./ide-theme";

let monacoPromise: Promise<typeof MonacoNS> | undefined;

export function loadMonaco(): Promise<typeof MonacoNS> {
  if (monacoPromise) return monacoPromise;
  monacoPromise = (async () => {
    const [
      m,
      { default: EditorWorker },
      { default: JsonWorker },
      { default: CssWorker },
      { default: HtmlWorker },
      { default: TsWorker },
    ] = await Promise.all([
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
    if (!g.MonacoEnvironment) {
      g.MonacoEnvironment = {
        getWorker(_id: string, label: string) {
          if (label === "json") return new JsonWorker();
          if (label === "css" || label === "scss" || label === "less") return new CssWorker();
          if (label === "html" || label === "handlebars" || label === "razor")
            return new HtmlWorker();
          if (label === "typescript" || label === "javascript") return new TsWorker();
          return new EditorWorker();
        },
      };
    }

    // Browser ts.worker lacks container node_modules/tsconfig, so disable its false-positive
    // semantic diagnostics and let the real container typescript-language-server own them.
    m.typescript.typescriptDefaults.setDiagnosticsOptions({
      noSemanticValidation: true,
      noSyntaxValidation: false,
    });
    m.typescript.javascriptDefaults.setDiagnosticsOptions({
      noSemanticValidation: true,
      noSyntaxValidation: false,
    });

    defineKabiroMonacoThemes(m);
    registerCustomMonacoLanguages(m);
    return m;
  })().catch((cause) => {
    monacoPromise = undefined;
    throw cause;
  });
  return monacoPromise;
}
