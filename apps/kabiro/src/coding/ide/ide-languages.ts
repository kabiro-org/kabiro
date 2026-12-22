import type * as monaco from "monaco-editor";
import { baseName } from "./ide-client";

export type LanguageDescriptor = {
  readonly monacoId: string;
  readonly label: string;
  readonly lspId?: string | undefined;
  readonly lspLanguageId?: string | undefined;
  readonly badge: string;
  readonly badgeClass: string;
};

type LangRow = readonly [
  exts: readonly string[],
  monacoId: string,
  label: string,
  badge: string,
  badgeClass: string,
  lspId?: string,
  lspLanguageId?: string,
];

const LANG_ROWS: readonly LangRow[] = [
  [["ts", "mts", "cts"], "typescript", "TypeScript", "TS", "text-[#3178c6]", "typescript"],
  [
    ["tsx"],
    "typescript",
    "TypeScript JSX",
    "TX",
    "text-[#06b6d4]",
    "typescript",
    "typescriptreact",
  ],
  [["js", "mjs", "cjs"], "javascript", "JavaScript", "JS", "text-[#d99b00]", "typescript"],
  [
    ["jsx"],
    "javascript",
    "JavaScript JSX",
    "JX",
    "text-[#d99b00]",
    "typescript",
    "javascriptreact",
  ],
  [["astro"], "astro", "Astro", "AS", "text-[#ff5d01]", "astro"],
  [["vue"], "vue", "Vue", "VU", "text-[#42b883]", "vue"],
  [["svelte"], "svelte", "Svelte", "SV", "text-[#ff3e00]", "svelte"],
  [["py"], "python", "Python", "PY", "text-[#3776ab]", "python"],
  [["pyi"], "python", "Python Stub", "PY", "text-[#3776ab]", "python"],
  [["go"], "go", "Go", "GO", "text-[#00add8]", "go"],
  [["rs"], "rust", "Rust", "RS", "text-[#ce422b]", "rust"],
  [["html", "htm"], "html", "HTML", "HT", "text-[#e34f26]", "html"],
  [["css"], "css", "CSS", "CS", "text-[#264de4]", "css"],
  [["scss"], "scss", "SCSS", "SC", "text-[#cd6799]", "css"],
  [["less"], "less", "Less", "LS", "text-[#4b83c3]", "css"],
  [["json"], "json", "JSON", "{}", "text-[#c49219]", "json"],
  [["jsonc"], "json", "JSONC", "{}", "text-[#c49219]", "json"],
  [["yaml", "yml"], "yaml", "YAML", "YM", "text-[#d9534f]", "yaml"],
  [["toml"], "toml", "TOML", "TM", "text-[#d97742]"],
  [["md"], "markdown", "Markdown", "MD", "text-ink-muted"],
  [["mdx"], "markdown", "MDX", "MX", "text-[#d99b1e]"],
  [["sql"], "sql", "SQL", "SQ", "text-[#4b8bbe]", "sql"],
  [["sh"], "shell", "Shell", "SH", "text-[#4eaa25]", "bash"],
  [["bash"], "shell", "Bash", "SH", "text-[#4eaa25]", "bash"],
  [["zsh"], "shell", "Zsh", "SH", "text-[#4eaa25]", "bash"],
  [["tf"], "hcl", "Terraform", "TF", "text-[#9264d4]", "terraform"],
  [["tfvars"], "hcl", "Terraform Vars", "TF", "text-[#9264d4]", "terraform"],
  [["hcl"], "hcl", "HCL", "HC", "text-[#9264d4]", "terraform"],
  [["xml"], "xml", "XML", "XM", "text-[#e37933]"],
  [["svg"], "xml", "SVG", "SG", "text-[#d99b1e]"],
  [["c"], "c", "C", "C", "text-ink-soft", "c"],
  [["h"], "c", "C Header", "H", "text-ink-soft", "c"],
  [["cpp", "cc"], "cpp", "C++", "C+", "text-[#4b8bbe]", "cpp"],
  [["hpp"], "cpp", "C++ Header", "H+", "text-[#4b8bbe]", "cpp"],
  [["java"], "java", "Java", "JV", "text-[#d48b35]", "java"],
  [["cs"], "csharp", "C#", "C#", "text-[#3da35d]", "csharp"],
  [["php"], "php", "PHP", "PH", "text-[#8892bf]", "php"],
  [["rb"], "ruby", "Ruby", "RB", "text-[#e05252]", "ruby"],
  [["kt"], "kotlin", "Kotlin", "KT", "text-[#a97bff]"],
  [["swift"], "swift", "Swift", "SW", "text-[#f05138]"],
  [["dart"], "dart", "Dart", "DT", "text-[#00b4ab]"],
  [["graphql", "gql"], "graphql", "GraphQL", "GQ", "text-[#e535ab]"],
  [["proto"], "protobuf", "Protobuf", "PB", "text-ink-muted"],
  [["prisma"], "prisma", "Prisma", "PR", "text-[#5a67d8]"],
  [["ini"], "ini", "INI", "IN", "text-ink-muted"],
  [["env"], "dotenv", "Environment", "EN", "text-[#d99b1e]"],
  [["diff"], "diff", "Diff", "DF", "text-ink-muted"],
  [["patch"], "diff", "Patch", "DF", "text-ink-muted"],
  [["lua"], "lua", "Lua", "LU", "text-[#5677fc]"],
  [["r"], "r", "R", "R", "text-[#4b8bbe]"],
  [["scala"], "scala", "Scala", "SL", "text-[#e05252]"],
  [["ex", "exs"], "elixir", "Elixir", "EX", "text-[#a37acc]"],
  [["ps1"], "powershell", "PowerShell", "PS", "text-[#4b8bbe]"],
  [["dockerfile"], "dockerfile", "Dockerfile", "DK", "text-[#2496ed]", "dockerfile"],
];

const EXT_MAP: Readonly<Record<string, LanguageDescriptor>> = Object.fromEntries(
  LANG_ROWS.flatMap(([exts, monacoId, label, badge, badgeClass, lspId, lspLanguageId]) => {
    const desc: LanguageDescriptor = {
      monacoId,
      label,
      badge,
      badgeClass,
      ...(lspId ? { lspId } : {}),
      ...(lspLanguageId ? { lspLanguageId } : {}),
    };
    return exts.map((ext) => [ext, desc] as const);
  }),
);

const PLAIN: LanguageDescriptor = {
  monacoId: "plaintext",
  label: "Plain Text",
  badge: "··",
  badgeClass: "text-ink-faint",
};

const IMAGE_MIME_MAP: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  ico: "image/x-icon",
  bmp: "image/bmp",
  svg: "image/svg+xml",
};

export function imageMimeType(path: string): string | undefined {
  const name = baseName(path).toLowerCase();
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return undefined;
  return IMAGE_MIME_MAP[name.slice(dot + 1)];
}

export function isSvgPath(path: string): boolean {
  return baseName(path).toLowerCase().endsWith(".svg");
}

export function isMarkdownPath(path: string): boolean {
  const lower = baseName(path).toLowerCase();
  return lower.endsWith(".md") || lower.endsWith(".mdx");
}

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
