import type * as monaco from "monaco-editor";
import { baseName } from "./ide-client";

export type LanguageDescriptor = {
  readonly monacoId: string;
  readonly label: string;
  readonly lspId?: string | undefined;
  readonly badge: string;
  readonly badgeClass: string;
};

const EXT_MAP: Readonly<Record<string, LanguageDescriptor>> = {
  ts: {
    monacoId: "typescript",
    label: "TypeScript",
    lspId: "typescript",
    badge: "TS",
    badgeClass: "text-[#3178c6]",
  },
  mts: {
    monacoId: "typescript",
    label: "TypeScript",
    lspId: "typescript",
    badge: "TS",
    badgeClass: "text-[#3178c6]",
  },
  cts: {
    monacoId: "typescript",
    label: "TypeScript",
    lspId: "typescript",
    badge: "TS",
    badgeClass: "text-[#3178c6]",
  },
  tsx: {
    monacoId: "typescript",
    label: "TypeScript JSX",
    lspId: "typescript",
    badge: "TS",
    badgeClass: "text-[#06b6d4]",
  },
  js: {
    monacoId: "javascript",
    label: "JavaScript",
    lspId: "typescript",
    badge: "JS",
    badgeClass: "text-[#d99b00]",
  },
  mjs: {
    monacoId: "javascript",
    label: "JavaScript",
    lspId: "typescript",
    badge: "JS",
    badgeClass: "text-[#d99b00]",
  },
  cjs: {
    monacoId: "javascript",
    label: "JavaScript",
    lspId: "typescript",
    badge: "JS",
    badgeClass: "text-[#d99b00]",
  },
  jsx: {
    monacoId: "javascript",
    label: "JavaScript JSX",
    lspId: "typescript",
    badge: "JX",
    badgeClass: "text-[#d99b00]",
  },
  astro: {
    monacoId: "astro",
    label: "Astro",
    lspId: "astro",
    badge: "AS",
    badgeClass: "text-[#ff5d01]",
  },
  vue: { monacoId: "vue", label: "Vue", lspId: "vue", badge: "VU", badgeClass: "text-[#42b883]" },
  svelte: {
    monacoId: "svelte",
    label: "Svelte",
    lspId: "svelte",
    badge: "SV",
    badgeClass: "text-[#ff3e00]",
  },
  py: {
    monacoId: "python",
    label: "Python",
    lspId: "python",
    badge: "PY",
    badgeClass: "text-[#3776ab]",
  },
  pyi: {
    monacoId: "python",
    label: "Python Stub",
    lspId: "python",
    badge: "PY",
    badgeClass: "text-[#3776ab]",
  },
  go: { monacoId: "go", label: "Go", lspId: "go", badge: "GO", badgeClass: "text-[#00add8]" },
  rs: { monacoId: "rust", label: "Rust", lspId: "rust", badge: "RS", badgeClass: "text-[#ce422b]" },
  html: {
    monacoId: "html",
    label: "HTML",
    lspId: "html",
    badge: "HT",
    badgeClass: "text-[#e34f26]",
  },
  htm: {
    monacoId: "html",
    label: "HTML",
    lspId: "html",
    badge: "HT",
    badgeClass: "text-[#e34f26]",
  },
  css: { monacoId: "css", label: "CSS", lspId: "css", badge: "CS", badgeClass: "text-[#264de4]" },
  scss: {
    monacoId: "scss",
    label: "SCSS",
    lspId: "css",
    badge: "SC",
    badgeClass: "text-[#cd6799]",
  },
  less: {
    monacoId: "less",
    label: "Less",
    lspId: "css",
    badge: "LS",
    badgeClass: "text-[#4b83c3]",
  },
  json: {
    monacoId: "json",
    label: "JSON",
    lspId: "json",
    badge: "{}",
    badgeClass: "text-[#c49219]",
  },
  jsonc: {
    monacoId: "json",
    label: "JSONC",
    lspId: "json",
    badge: "{}",
    badgeClass: "text-[#c49219]",
  },
  yaml: {
    monacoId: "yaml",
    label: "YAML",
    lspId: "yaml",
    badge: "YM",
    badgeClass: "text-[#d9534f]",
  },
  yml: {
    monacoId: "yaml",
    label: "YAML",
    lspId: "yaml",
    badge: "YM",
    badgeClass: "text-[#d9534f]",
  },
  toml: { monacoId: "toml", label: "TOML", badge: "TM", badgeClass: "text-[#d97742]" },
  md: { monacoId: "markdown", label: "Markdown", badge: "MD", badgeClass: "text-ink-muted" },
  mdx: { monacoId: "markdown", label: "MDX", badge: "MX", badgeClass: "text-[#d99b1e]" },
  sql: { monacoId: "sql", label: "SQL", lspId: "sql", badge: "SQ", badgeClass: "text-[#4b8bbe]" },
  sh: {
    monacoId: "shell",
    label: "Shell",
    lspId: "bash",
    badge: "SH",
    badgeClass: "text-[#4eaa25]",
  },
  bash: {
    monacoId: "shell",
    label: "Bash",
    lspId: "bash",
    badge: "SH",
    badgeClass: "text-[#4eaa25]",
  },
  zsh: {
    monacoId: "shell",
    label: "Zsh",
    lspId: "bash",
    badge: "SH",
    badgeClass: "text-[#4eaa25]",
  },
  tf: {
    monacoId: "hcl",
    label: "Terraform",
    lspId: "terraform",
    badge: "TF",
    badgeClass: "text-[#9264d4]",
  },
  tfvars: {
    monacoId: "hcl",
    label: "Terraform Vars",
    lspId: "terraform",
    badge: "TF",
    badgeClass: "text-[#9264d4]",
  },
  hcl: {
    monacoId: "hcl",
    label: "HCL",
    lspId: "terraform",
    badge: "HC",
    badgeClass: "text-[#9264d4]",
  },
  xml: { monacoId: "xml", label: "XML", badge: "XM", badgeClass: "text-[#e37933]" },
  svg: { monacoId: "xml", label: "SVG", badge: "SV", badgeClass: "text-[#d99b1e]" },
  c: { monacoId: "c", label: "C", lspId: "c", badge: "C", badgeClass: "text-ink-soft" },
  h: { monacoId: "c", label: "C Header", lspId: "c", badge: "H", badgeClass: "text-ink-soft" },
  cpp: { monacoId: "cpp", label: "C++", lspId: "cpp", badge: "C+", badgeClass: "text-[#4b8bbe]" },
  cc: { monacoId: "cpp", label: "C++", lspId: "cpp", badge: "C+", badgeClass: "text-[#4b8bbe]" },
  hpp: {
    monacoId: "cpp",
    label: "C++ Header",
    lspId: "cpp",
    badge: "H+",
    badgeClass: "text-[#4b8bbe]",
  },
  java: {
    monacoId: "java",
    label: "Java",
    lspId: "java",
    badge: "JV",
    badgeClass: "text-[#d48b35]",
  },
  cs: {
    monacoId: "csharp",
    label: "C#",
    lspId: "csharp",
    badge: "C#",
    badgeClass: "text-[#3da35d]",
  },
  php: { monacoId: "php", label: "PHP", lspId: "php", badge: "PH", badgeClass: "text-[#8892bf]" },
  rb: { monacoId: "ruby", label: "Ruby", lspId: "ruby", badge: "RB", badgeClass: "text-[#e05252]" },
  kt: { monacoId: "kotlin", label: "Kotlin", badge: "KT", badgeClass: "text-[#a97bff]" },
  swift: { monacoId: "swift", label: "Swift", badge: "SW", badgeClass: "text-[#f05138]" },
  dart: { monacoId: "dart", label: "Dart", badge: "DT", badgeClass: "text-[#00b4ab]" },
  graphql: { monacoId: "graphql", label: "GraphQL", badge: "GQ", badgeClass: "text-[#e535ab]" },
  gql: { monacoId: "graphql", label: "GraphQL", badge: "GQ", badgeClass: "text-[#e535ab]" },
  proto: { monacoId: "protobuf", label: "Protobuf", badge: "PB", badgeClass: "text-ink-muted" },
  prisma: { monacoId: "prisma", label: "Prisma", badge: "PR", badgeClass: "text-[#5a67d8]" },
  ini: { monacoId: "ini", label: "INI", badge: "IN", badgeClass: "text-ink-muted" },
  env: { monacoId: "dotenv", label: "Environment", badge: "EN", badgeClass: "text-[#d99b1e]" },
  diff: { monacoId: "diff", label: "Diff", badge: "DF", badgeClass: "text-ink-muted" },
  patch: { monacoId: "diff", label: "Patch", badge: "DF", badgeClass: "text-ink-muted" },
  lua: { monacoId: "lua", label: "Lua", badge: "LU", badgeClass: "text-[#5677fc]" },
  r: { monacoId: "r", label: "R", badge: "R", badgeClass: "text-[#4b8bbe]" },
  scala: { monacoId: "scala", label: "Scala", badge: "SC", badgeClass: "text-[#e05252]" },
  ex: { monacoId: "elixir", label: "Elixir", badge: "EX", badgeClass: "text-[#a37acc]" },
  exs: { monacoId: "elixir", label: "Elixir", badge: "EX", badgeClass: "text-[#a37acc]" },
  ps1: { monacoId: "powershell", label: "PowerShell", badge: "PS", badgeClass: "text-[#4b8bbe]" },
  dockerfile: {
    monacoId: "dockerfile",
    label: "Dockerfile",
    lspId: "dockerfile",
    badge: "DK",
    badgeClass: "text-[#2496ed]",
  },
};

const PLAIN: LanguageDescriptor = {
  monacoId: "plaintext",
  label: "Plain Text",
  badge: "TX",
  badgeClass: "text-ink-faint",
};

export function detectLanguage(path: string): LanguageDescriptor {
  const name = baseName(path).toLowerCase();
  if (name === "dockerfile" || name.startsWith("dockerfile.") || name.endsWith(".dockerfile"))
    return EXT_MAP["dockerfile"] as LanguageDescriptor;
  if (name === ".env" || name.startsWith(".env.")) return EXT_MAP["env"] as LanguageDescriptor;
  if (name === "makefile" || name === "gnumakefile")
    return { monacoId: "shell", label: "Makefile", badge: "MK", badgeClass: "text-ink-muted" };
  if (name.endsWith("rc") && name.startsWith(".")) return EXT_MAP["json"] as LanguageDescriptor;
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 ? name.slice(dot + 1) : "";
  return EXT_MAP[ext] ?? PLAIN;
}

let customGrammarsRegistered = false;

export function registerCustomMonacoLanguages(m: typeof monaco) {
  if (customGrammarsRegistered) return;
  customGrammarsRegistered = true;

  const htmlComponent = (id: string, exts: string[], frontmatter = false) => {
    m.languages.register({ id, extensions: exts });
    m.languages.setLanguageConfiguration(id, {
      comments: { blockComment: ["<!--", "-->"] },
      brackets: [
        ["<!--", "-->"],
        ["<", ">"],
        ["{", "}"],
        ["(", ")"],
        ["[", "]"],
      ],
      autoClosingPairs: [
        { open: "{", close: "}" },
        { open: "[", close: "]" },
        { open: "(", close: ")" },
        { open: '"', close: '"' },
        { open: "'", close: "'" },
        { open: "`", close: "`" },
      ],
    });
    m.languages.setMonarchTokensProvider(id, {
      defaultToken: "",
      tokenizer: {
        root: [
          ...(frontmatter
            ? [[/^---/, "delimiter", "@frontmatter"] as [RegExp, string, string]]
            : []),
          [/<!--/, "comment", "@comment"],
          [/<script\b[^>]*>/, { token: "tag", next: "@script", nextEmbedded: "text/javascript" }],
          [/<style\b[^>]*>/, { token: "tag", next: "@style", nextEmbedded: "text/css" }],
          [/<\/?[A-Za-z][\w.-]*/, "tag", "@tag"],
          [/\{/, "delimiter", "@expr"],
        ],
        frontmatter: [
          [/^---/, "delimiter", "@pop"],
          [/\/\/.*$/, "comment"],
          [
            /\b(?:import|export|from|const|let|var|function|async|await|return|if|else|type|interface)\b/,
            "keyword",
          ],
          [/"[^"]*"|'[^']*'|`[^`]*`/, "string"],
          [/\d+/, "number"],
        ],
        comment: [
          [/-->/, "comment", "@pop"],
          [/[^-]+/, "comment"],
          [/./, "comment"],
        ],
        tag: [
          [/\/?>/, "tag", "@pop"],
          [/[A-Za-z_:@][\w.:-]*/, "attribute.name"],
          [/=/, "delimiter"],
          [/"[^"]*"|'[^']*'/, "attribute.value"],
          [/\{[^}]*\}/, "delimiter"],
        ],
        expr: [
          [/\}/, "delimiter", "@pop"],
          [/"[^"]*"|'[^']*'|`[^`]*`/, "string"],
          [/\b(?:const|let|return|if|else|map|true|false|null)\b/, "keyword"],
          [/[^{}"'`]+/, ""],
        ],
        script: [[/<\/script>/, { token: "tag", next: "@pop", nextEmbedded: "@pop" }]],
        style: [[/<\/style>/, { token: "tag", next: "@pop", nextEmbedded: "@pop" }]],
      },
    });
  };

  htmlComponent("astro", [".astro"], true);
  htmlComponent("vue", [".vue"]);
  htmlComponent("svelte", [".svelte"]);

  m.languages.register({ id: "toml", extensions: [".toml"] });
  m.languages.setMonarchTokensProvider("toml", {
    tokenizer: {
      root: [
        [/#.*$/, "comment"],
        [/^\s*\[+[^\]]+\]+/, "type"],
        [/^\s*[A-Za-z0-9_.-]+(?=\s*=)/, "attribute.name"],
        [/"[^"]*"|'[^']*'/, "string"],
        [/\b(?:true|false)\b/, "keyword"],
        [/\b\d+(?:\.\d+)?\b/, "number"],
      ],
    },
  });

  m.languages.register({ id: "dotenv", extensions: [".env"] });
  m.languages.setMonarchTokensProvider("dotenv", {
    tokenizer: {
      root: [
        [/#.*$/, "comment"],
        [/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)(?=\s*=)/, "attribute.name"],
        [/=/, "delimiter"],
        [/"[^"]*"|'[^']*'/, "string"],
        [/[^#]+/, "string"],
      ],
    },
  });

  m.languages.register({ id: "prisma", extensions: [".prisma"] });
  m.languages.setMonarchTokensProvider("prisma", {
    tokenizer: {
      root: [
        [/\/\/.*$/, "comment"],
        [/\b(?:model|enum|datasource|generator|type|view)\b/, "keyword"],
        [/@+[A-Za-z_]\w*/, "attribute.name"],
        [/\b(?:String|Int|Float|Boolean|DateTime|Json|Bytes|BigInt|Decimal)\b/, "type"],
        [/"[^"]*"/, "string"],
      ],
    },
  });

  m.languages.register({ id: "diff", extensions: [".diff", ".patch"] });
  m.languages.setMonarchTokensProvider("diff", {
    tokenizer: {
      root: [
        [/^@@.*@@.*$/, "type"],
        [/^\+.*$/, "string"],
        [/^-.*$/, "keyword"],
        [/^(?:diff|index|---|\+\+\+).*$/, "comment"],
      ],
    },
  });
}

export type FallbackSymbol = {
  readonly name: string;
  readonly kind: "function" | "class" | "interface" | "type" | "const" | "heading";
  readonly line: number;
};

const SYMBOL_PATTERNS: ReadonlyArray<readonly [RegExp, FallbackSymbol["kind"]]> = [
  [/^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/, "function"],
  [/^\s*(?:export\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/, "class"],
  [/^\s*(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/, "interface"],
  [/^\s*(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\s*=/, "type"],
  [
    /^\s*(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/,
    "function",
  ],
  [/^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/, "function"],
  [/^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/, "function"],
  [/^\s*(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)/, "function"],
  [/^\s*(?:pub\s+)?(?:struct|enum|trait|impl)\s+([A-Za-z_]\w*)/, "class"],
  [/^#{1,3}\s+(.+?)\s*$/, "heading"],
];

export function extractFallbackSymbols(content: string): FallbackSymbol[] {
  const out: FallbackSymbol[] = [];
  const lines = content.split("\n");
  for (let i = 0; i < lines.length && out.length < 120; i++) {
    const line = lines[i] ?? "";
    for (const [re, kind] of SYMBOL_PATTERNS) {
      const m = re.exec(line);
      if (m?.[1]) {
        out.push({ name: m[1].trim(), kind, line: i + 1 });
        break;
      }
    }
  }
  return out;
}
