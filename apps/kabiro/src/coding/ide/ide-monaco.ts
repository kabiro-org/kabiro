import type * as MonacoNS from "monaco-editor";

let monacoPromise: Promise<typeof MonacoNS> | undefined;

export function loadMonaco(): Promise<typeof MonacoNS> {
  if (monacoPromise) return monacoPromise;
  monacoPromise = (async () => {
    const [m, EditorW, JsonW, CssW, HtmlW] = await Promise.all([
      import("monaco-editor"),
      import("monaco-editor/editor/editor.worker.js?worker"),
      import("monaco-editor/language/json/json.worker.js?worker"),
      import("monaco-editor/language/css/css.worker.js?worker"),
      import("monaco-editor/language/html/html.worker.js?worker"),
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
    };
    g.MonacoEnvironment ??= {
      getWorker: (_id, label) => new (workers[label] ?? EditorW.default)(),
    };
    // Monarch tokenization/bracket matching are independent of these providers.
    // Container LSP alone understands the workspace's node_modules and tsconfig.
    for (const d of [m.typescript.typescriptDefaults, m.typescript.javascriptDefaults])
      d.setModeConfiguration({});
    return m;
  })().catch((cause) => {
    monacoPromise = undefined;
    throw cause;
  });
  return monacoPromise;
}
