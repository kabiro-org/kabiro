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
  autoClosingPairs: [
    ...PAIRS,
    ...Q_CLOSE,
    { open: "`", close: "`", notIn: ["string", "comment"] },
    { open: "/**", close: " */", notIn: ["string"] },
  ],
  surroundingPairs: SUR,
  indentationRules: {
    increaseIndentPattern: /^((?!\/\/).)*(\{[^}"'`]*|\([^)"'`]*|\[[^\]"'`]*)$/,
    decreaseIndentPattern: /^\s*[}\])]/,
  },
  onEnterRules: [
    {
      beforeText: /^\s*\/\*\*(?!\/)([^*]|\*(?!\/))*$/,
      afterText: /^\s*\*\/$/,
      action: { indentAction: 2 as monaco.languages.IndentAction, appendText: " * " },
    },
    {
      beforeText: /^\s*\/\*\*(?!\/)([^*]|\*(?!\/))*$/,
      action: { indentAction: 0 as monaco.languages.IndentAction, appendText: " * " },
    },
    {
      beforeText: /^(\t|[ ])*[ ]\*([ ]([^*]|\*(?!\/))*)?$/,
      action: { indentAction: 0 as monaco.languages.IndentAction, appendText: "* " },
    },
  ],
};
const H: LangCfg = {
  comments: { lineComment: "#" },
  brackets: BRACKETS,
  autoClosingPairs: [...PAIRS, ...Q_CLOSE],
  surroundingPairs: SUR,
};
const PY: LangCfg = {
  ...H,
  indentationRules: {
    increaseIndentPattern:
      /^\s*(?:def|class|for|if|elif|else|while|try|with|finally|except|async|match|case)\b.*:\s*$/,
    decreaseIndentPattern: /^\s*(?:elif|else|except|finally)\b.*:\s*$/,
  },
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
const CSS: LangCfg = { ...C, comments: { blockComment: ["/*", "*/"] } };
const JC: LangCfg = { ...J, comments: C.comments };
const MD: LangCfg = {
  surroundingPairs: ["**", "__", "``", "[]", "()"].map(([open = "", close = ""]) => ({
    open,
    close,
  })),
};
const SQL: LangCfg = { ...C, comments: { lineComment: "--", blockComment: ["/*", "*/"] } };

const loadCpp: Loader = () => import("@shikijs/langs/cpp");
const loadSvelte: Loader = () => import("@shikijs/langs/svelte");
const loadRuby: Loader = () => import("@shikijs/langs/ruby");
const LOADERS: Record<string, Loader> = {
  python: () => import("@shikijs/langs/python"),
  typescript: () => import("@shikijs/langs/typescript"),
  typescriptreact: () => import("@shikijs/langs/tsx"),
  javascript: () => import("@shikijs/langs/javascript"),
  javascriptreact: () => import("@shikijs/langs/jsx"),
  go: () => import("@shikijs/langs/go"),
  rust: () => import("@shikijs/langs/rust"),
  css: () => import("@shikijs/langs/css"),
  scss: () => import("@shikijs/langs/scss"),
  less: () => import("@shikijs/langs/less"),
  html: () => import("@shikijs/langs/html"),
  xml: () => import("@shikijs/langs/xml"),
  svelte: loadSvelte,
  json: () => import("@shikijs/langs/json"),
  jsonc: () => import("@shikijs/langs/jsonc"),
  markdown: () => import("@shikijs/langs/markdown"),
  yaml: () => import("@shikijs/langs/yaml"),
  toml: () => import("@shikijs/langs/toml"),
  dotenv: () => import("@shikijs/langs/dotenv"),
  sql: () => import("@shikijs/langs/sql"),
  graphql: () => import("@shikijs/langs/graphql"),
  prisma: () => import("@shikijs/langs/prisma"),
  proto: () => import("@shikijs/langs/proto"),
  shellscript: () => import("@shikijs/langs/shellscript"),
  dockerfile: () => import("@shikijs/langs/dockerfile"),
  makefile: () => import("@shikijs/langs/makefile"),
  hcl: () => import("@shikijs/langs/hcl"),
  diff: () => import("@shikijs/langs/diff"),
  java: () => import("@shikijs/langs/java"),
  c: () => import("@shikijs/langs/c"),
  cpp: loadCpp,
  csharp: () => import("@shikijs/langs/csharp"),
  ruby: loadRuby,
  php: () => import("@shikijs/langs/php"),
};

const s = (
  id: string,
  label: string,
  ext: string,
  scopeName: string,
  configuration: LangCfg = C,
  files?: string,
) => ({
  id,
  label,
  extensions: ext.split(" "),
  scopeName,
  grammars: [{ scopeName }] as readonly { readonly scopeName: string }[],
  load: LOADERS[id] as Loader,
  configuration,
  ...(files ? { filenames: files.split(" ") } : {}),
});

export const kabiroLanguages = [
  s("python", "Python", ".py .pyi", "source.python", PY),
  s("typescript", "TypeScript", ".ts .mts .cts", "source.ts"),
  s("typescriptreact", "TypeScript JSX", ".tsx", "source.tsx"),
  s("javascript", "JavaScript", ".js .mjs .cjs", "source.js"),
  s("javascriptreact", "JavaScript JSX", ".jsx", "source.js.jsx"),
  s("go", "Go", ".go", "source.go"),
  s("rust", "Rust", ".rs", "source.rust"),
  s("css", "CSS", ".css", "source.css", CSS),
  s("scss", "SCSS", ".scss", "source.css.scss"),
  s("less", "Less", ".less", "source.css.less"),
  s("html", "HTML", ".html .htm", "text.html.basic", M),
  s("xml", "XML", ".xml .svg .plist .xsd", "text.xml", M),
  s("svelte", "Svelte", ".svelte", "source.svelte", M),
  s("json", "JSON", ".json", "source.json", J),
  s(
    "jsonc",
    "JSON with Comments",
    ".jsonc",
    "source.json.comments",
    JC,
    "tsconfig.json jsconfig.json",
  ),
  s("markdown", "Markdown", ".md .markdown .mdx", "text.html.markdown", MD),
  s("yaml", "YAML", ".yml .yaml", "source.yaml", H),
  s("toml", "TOML", ".toml", "source.toml", H),
  s(
    "dotenv",
    "Environment",
    ".env",
    "source.dotenv",
    H,
    ".env .env.local .env.example .env.development .env.production",
  ),
  s("sql", "SQL", ".sql", "source.sql", SQL),
  s("graphql", "GraphQL", ".graphql .gql", "source.graphql", H),
  s("prisma", "Prisma", ".prisma", "source.prisma"),
  s("proto", "Protocol Buffers", ".proto", "source.proto"),
  s("shellscript", "Shell Script", ".sh .bash .zsh", "source.shell", H),
  s("dockerfile", "Dockerfile", ".dockerfile", "source.dockerfile", H, "Dockerfile Containerfile"),
  s("makefile", "Makefile", ".mk", "source.makefile", H, "Makefile GNUmakefile"),
  s("hcl", "HCL / Terraform", ".hcl .tf .tfvars", "source.hcl", H),
  s("diff", "Diff", ".diff .patch", "source.diff", {}),
  s("java", "Java", ".java", "source.java"),
  s("c", "C", ".c .h", "source.c"),
  s("cpp", "C++", ".cc .cpp .cxx .hpp .hh", "source.cpp"),
  s("csharp", "C#", ".cs", "source.cs"),
  s("ruby", "Ruby", ".rb .rake", "source.ruby", H, "Gemfile Rakefile"),
  s("php", "PHP", ".php", "source.php"),
];

const EMBEDDED: ReadonlyArray<readonly [string, Loader]> = [
  ["source.regexp.python", loadCpp],
  ["source.glsl", loadCpp],
  ["source.cpp.embedded.macro", loadCpp],
  ["source.css.postcss", loadSvelte],
  ["text.haml", loadRuby],
  ["source.lua", loadRuby],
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
    const addScope = (scopeName: string, load: Loader) => {
      if (registered.has(scopeName)) return;
      registered.add(scopeName);
      registry.registerTextmateGrammarScope(scopeName, {
        getGrammarDefinition: async () => ({
          format: "json",
          content: await resolveScopeGrammar(scopeName, load),
        }),
      });
    };
    for (const lang of kabiroLanguages) {
      monaco.languages.register({
        id: lang.id,
        aliases: [lang.label, lang.id],
        extensions: lang.extensions,
        filenames: "filenames" in lang ? lang.filenames : undefined,
      });
      monaco.languages.setLanguageConfiguration(lang.id, lang.configuration);
      addScope(lang.scopeName, lang.load);
      registry.mapLanguageIdToTextmateGrammar(lang.id, lang.scopeName);
    }
    for (const [scopeName, load] of EMBEDDED) addScope(scopeName, load);
  }
}
