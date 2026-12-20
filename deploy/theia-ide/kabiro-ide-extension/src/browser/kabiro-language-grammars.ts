import { injectable } from "@theia/core/shared/inversify";
import type { LanguageGrammarDefinitionContribution } from "@theia/monaco/lib/browser/textmate/textmate-contribution";
import type { TextmateRegistry } from "@theia/monaco/lib/browser/textmate/textmate-registry";
import * as monaco from "@theia/monaco-editor-core";

type LangCfg = monaco.languages.LanguageConfiguration;
type GrammarEntry = { readonly scopeName: string; readonly name: string };
type Loader = () => Promise<{ readonly default: readonly GrammarEntry[] }>;

const BRACKETS: monaco.languages.CharacterPair[] = [
  ["{", "}"],
  ["[", "]"],
  ["(", ")"],
];
const PAIRS = BRACKETS.map(([open, close]) => ({ open, close }));
const Q_CLOSE: monaco.languages.IAutoClosingPairConditional[] = [
  { open: '"', close: '"', notIn: ["string"] },
  { open: "'", close: "'", notIn: ["string", "comment"] },
];
const Q_SUR = [
  { open: '"', close: '"' },
  { open: "'", close: "'" },
];
const SUR = [...PAIRS, ...Q_SUR, { open: "`", close: "`" }, { open: "<", close: ">" }];

const C: LangCfg = {
  comments: { lineComment: "//", blockComment: ["/*", "*/"] },
  brackets: BRACKETS,
  autoClosingPairs: [...PAIRS, ...Q_CLOSE, { open: "`", close: "`", notIn: ["string", "comment"] }],
  surroundingPairs: SUR,
  indentationRules: {
    increaseIndentPattern: /^((?!\/\/).)*(\{[^}"'`]*|\([^)"'`]*|\[[^\]"'`]*)$/,
    decreaseIndentPattern: /^\s*[}\])]/,
  },
};
const H: LangCfg = {
  comments: { lineComment: "#" },
  brackets: BRACKETS,
  autoClosingPairs: [...PAIRS, ...Q_CLOSE],
  surroundingPairs: SUR,
};
const J: LangCfg = {
  brackets: BRACKETS.slice(0, 2),
  autoClosingPairs: [...PAIRS.slice(0, 2), { open: '"', close: '"', notIn: ["string"] }],
  surroundingPairs: [...PAIRS.slice(0, 2), { open: '"', close: '"' }],
  indentationRules: C.indentationRules,
};
const M: LangCfg = {
  comments: { blockComment: ["<!--", "-->"] },
  brackets: [
    ["<!--", "-->"],
    ["<", ">"],
    ["{", "}"],
    ["(", ")"],
  ],
  autoClosingPairs: [...PAIRS, ...Q_SUR],
  surroundingPairs: [...Q_SUR, ...PAIRS, { open: "<", close: ">" }],
};

const s = (
  id: string,
  label: string,
  ext: string,
  scopeName: string,
  load: Loader,
  configuration: LangCfg = C,
  files?: string,
) => ({
  id,
  label,
  extensions: ext.split(" "),
  scopeName,
  grammars: [{ scopeName }] as readonly { readonly scopeName: string }[],
  load,
  configuration,
  ...(files ? { filenames: files.split(" ") } : {}),
});

export const kabiroLanguages = [
  s("python", "Python", ".py .pyi", "source.python", () => import("@shikijs/langs/python"), H),
  s(
    "typescript",
    "TypeScript",
    ".ts .mts .cts",
    "source.ts",
    () => import("@shikijs/langs/typescript"),
  ),
  s("typescriptreact", "TypeScript JSX", ".tsx", "source.tsx", () => import("@shikijs/langs/tsx")),
  s(
    "javascript",
    "JavaScript",
    ".js .mjs .cjs",
    "source.js",
    () => import("@shikijs/langs/javascript"),
  ),
  s(
    "javascriptreact",
    "JavaScript JSX",
    ".jsx",
    "source.js.jsx",
    () => import("@shikijs/langs/jsx"),
  ),
  s("go", "Go", ".go", "source.go", () => import("@shikijs/langs/go")),
  s("rust", "Rust", ".rs", "source.rust", () => import("@shikijs/langs/rust")),
  s("css", "CSS", ".css", "source.css", () => import("@shikijs/langs/css"), {
    ...C,
    comments: { blockComment: ["/*", "*/"] },
  }),
  s("html", "HTML", ".html .htm", "text.html.basic", () => import("@shikijs/langs/html"), M),
  s("xml", "XML", ".xml .svg .plist", "text.xml", () => import("@shikijs/langs/xml"), M),
  s("json", "JSON", ".json", "source.json", () => import("@shikijs/langs/json"), J),
  s(
    "jsonc",
    "JSON with Comments",
    ".jsonc",
    "source.json.comments",
    () => import("@shikijs/langs/jsonc"),
    { ...J, comments: C.comments },
    "tsconfig.json jsconfig.json",
  ),
  s(
    "markdown",
    "Markdown",
    ".md .markdown .mdx",
    "text.html.markdown",
    () => import("@shikijs/langs/markdown"),
    {},
  ),
  s("yaml", "YAML", ".yml .yaml", "source.yaml", () => import("@shikijs/langs/yaml"), H),
  s("toml", "TOML", ".toml", "source.toml", () => import("@shikijs/langs/toml"), H),
  s("sql", "SQL", ".sql", "source.sql", () => import("@shikijs/langs/sql"), {
    ...C,
    comments: { lineComment: "--", blockComment: ["/*", "*/"] },
  }),
  s(
    "shellscript",
    "Shell Script",
    ".sh .bash .zsh",
    "source.shell",
    () => import("@shikijs/langs/shellscript"),
    H,
  ),
  s(
    "dockerfile",
    "Dockerfile",
    ".dockerfile",
    "source.dockerfile",
    () => import("@shikijs/langs/dockerfile"),
    H,
    "Dockerfile Containerfile",
  ),
  s(
    "hcl",
    "HCL / Terraform",
    ".hcl .tf .tfvars",
    "source.hcl",
    () => import("@shikijs/langs/hcl"),
    H,
  ),
  s("diff", "Diff", ".diff .patch", "source.diff", () => import("@shikijs/langs/diff"), {}),
];

const loadedScopes = new Map<string, GrammarEntry>();
const pendingLoads = new Map<Loader, Promise<readonly GrammarEntry[]>>();

async function resolveScopeGrammar(scopeName: string, load: Loader): Promise<GrammarEntry> {
  const cached = loadedScopes.get(scopeName);
  if (cached) return cached;
  let pending = pendingLoads.get(load);
  if (!pending) {
    pending = load()
      .then(({ default: entries }) => {
        for (const e of entries)
          if (!loadedScopes.has(e.scopeName)) loadedScopes.set(e.scopeName, e);
        return entries;
      })
      .catch((cause) => {
        pendingLoads.delete(load);
        throw cause;
      });
    pendingLoads.set(load, pending);
  }
  const grammar =
    loadedScopes.get(scopeName) ?? (await pending).find((g) => g.scopeName === scopeName);
  if (!grammar) throw new Error(`Missing TextMate grammar for scope ${scopeName}`);
  return grammar;
}

@injectable()
export class KabiroLanguageGrammars implements LanguageGrammarDefinitionContribution {
  registerTextmateLanguage(registry: TextmateRegistry): void {
    const registered = new Set<string>();
    for (const lang of kabiroLanguages) {
      monaco.languages.register({
        id: lang.id,
        aliases: [lang.label, lang.id],
        extensions: lang.extensions,
        filenames: "filenames" in lang ? lang.filenames : undefined,
      });
      monaco.languages.setLanguageConfiguration(lang.id, lang.configuration);
      if (!registered.has(lang.scopeName)) {
        registered.add(lang.scopeName);
        registry.registerTextmateGrammarScope(lang.scopeName, {
          getGrammarDefinition: async () => ({
            format: "json",
            content: await resolveScopeGrammar(lang.scopeName, lang.load),
          }),
        });
      }
      registry.mapLanguageIdToTextmateGrammar(lang.id, lang.scopeName);
    }
  }
}
