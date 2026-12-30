import { baseName } from "./ide-client";

export type LanguageDescriptor = {
  readonly monacoId: string;
  readonly label: string;
  readonly lspId?: string | undefined;
  readonly lspLanguageId?: string | undefined;
  readonly badge: string;
  readonly badgeClass: string;
};

// Format: "exts|monacoId|label|badge|colorClass|lspId|lspLanguageId"
const SPEC = [
  "ts,mts,cts|typescript|TypeScript|TS|text-[#3178c6]|typescript",
  "tsx|typescript|TypeScript JSX|TX|text-[#06b6d4]|typescript|typescriptreact",
  "js,mjs,cjs|javascript|JavaScript|JS|text-[#d99b00]|typescript",
  "jsx|javascript|JavaScript JSX|JX|text-[#d99b00]|typescript|javascriptreact",
  "astro|html|Astro|AS|text-[#ff5d01]|astro|astro",
  "vue|html|Vue|VU|text-[#42b883]|vue|vue",
  "svelte|html|Svelte|SV|text-[#ff3e00]|svelte|svelte",
  "py,pyi|python|Python|PY|text-[#3776ab]|python",
  "go|go|Go|GO|text-[#00add8]|go",
  "rs|rust|Rust|RS|text-[#ce422b]|rust",
  "html,htm|html|HTML|HT|text-[#e34f26]|html",
  "css|css|CSS|CS|text-[#264de4]|css",
  "scss|scss|SCSS|SC|text-[#cd6799]|css",
  "less|less|Less|LS|text-[#4b83c3]|css",
  "json,jsonc|json|JSON|{}|text-[#c49219]|json",
  "yaml,yml|yaml|YAML|YM|text-[#d9534f]|yaml",
  "toml|ini|TOML|TM|text-[#d97742]",
  "md|markdown|Markdown|MD|text-ink-muted",
  "mdx|markdown|MDX|MX|text-[#d99b1e]",
  "sql|sql|SQL|SQ|text-[#4b8bbe]|sql",
  "sh,bash,zsh|shell|Shell|SH|text-[#4eaa25]|shell|shellscript",
  "tf,tfvars,hcl|hcl|Terraform|TF|text-[#9264d4]|terraform|terraform",
  "xml,svg|xml|XML|XM|text-[#e37933]",
  "c,h|c|C|C|text-ink-soft|cpp|c",
  "cpp,cc,cxx,hpp,hh,hxx|cpp|C++|C+|text-[#4b8bbe]|cpp",
  "java|java|Java|JV|text-[#d48b35]|java",
  "cs,csx|csharp|C#|C#|text-[#3da35d]|csharp",
  "php|php|PHP|PH|text-[#8892bf]|php",
  "rb,rake,gemspec|ruby|Ruby|RB|text-[#e05252]|ruby",
  "kt,kts|kotlin|Kotlin|KT|text-[#a97bff]|kotlin",
  "swift|swift|Swift|SW|text-[#f05138]",
  "dart|dart|Dart|DT|text-[#00b4ab]",
  "graphql,gql|graphql|GraphQL|GQ|text-[#e535ab]",
  "proto|protobuf|Protobuf|PB|text-ink-muted",
  "prisma|graphql|Prisma|PR|text-[#5a67d8]",
  "ini,env|ini|Environment|EN|text-[#d99b1e]",
  "diff,patch|plaintext|Diff|DF|text-ink-muted",
  "lua|lua|Lua|LU|text-[#5677fc]",
  "r|r|R|R|text-[#4b8bbe]",
  "scala|scala|Scala|SL|text-[#e05252]",
  "ex,exs|elixir|Elixir|EX|text-[#a37acc]",
  "ps1|powershell|PowerShell|PS|text-[#4b8bbe]",
  "dockerfile|dockerfile|Dockerfile|DK|text-[#2496ed]",
];

const EXT_MAP: Record<string, LanguageDescriptor> = {};
for (const row of SPEC) {
  const [
    exts = "",
    monacoId = "plaintext",
    label = "",
    badge = "··",
    badgeClass = "text-ink-muted",
    lspId,
    lspLanguageId,
  ] = row.split("|");
  const desc: LanguageDescriptor = { monacoId, label, badge, badgeClass, lspId, lspLanguageId };
  for (const ext of exts.split(",")) EXT_MAP[ext] = desc;
}

const PLAIN: LanguageDescriptor = {
  monacoId: "plaintext",
  label: "Plain Text",
  badge: "··",
  badgeClass: "text-ink-faint",
};
const IMG_MIME: Record<string, string> = {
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

const extOf = (path: string) => {
  const n = baseName(path).toLowerCase();
  const d = n.lastIndexOf(".");
  return d > 0 ? n.slice(d + 1) : "";
};

export const imageMimeType = (path: string) => IMG_MIME[extOf(path)];
export const isSvgPath = (path: string) => extOf(path) === "svg";
export const isMarkdownPath = (path: string) => /^(?:md|mdx)$/.test(extOf(path));

export function detectLanguage(
  path: string,
  overrides?: Readonly<Record<string, readonly string[]>>,
): LanguageDescriptor {
  if (overrides) {
    const extension = `.${extOf(path)}`;
    for (const [lspId, extensions] of Object.entries(overrides)) {
      if (extensions.includes(extension)) {
        const detected = detectLanguage(path);
        return {
          ...detected,
          lspId,
          lspLanguageId: detected === PLAIN ? lspId : (detected.lspLanguageId ?? detected.monacoId),
        };
      }
    }
  }
  const name = baseName(path).toLowerCase();
  if (name === "dockerfile" || name.startsWith("dockerfile.") || name.endsWith(".dockerfile"))
    return EXT_MAP["dockerfile"] ?? PLAIN;
  if (name === ".env" || name.startsWith(".env.")) return EXT_MAP["env"] ?? PLAIN;
  if (name === "makefile" || name === "gnumakefile")
    return { monacoId: "shell", label: "Makefile", badge: "MK", badgeClass: "text-ink-muted" };
  if (name.endsWith("rc") && name.startsWith(".")) return EXT_MAP["json"] ?? PLAIN;
  const ext = extOf(path);
  return EXT_MAP[ext] ?? PLAIN;
}
