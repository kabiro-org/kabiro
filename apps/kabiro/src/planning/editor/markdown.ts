import { Marked } from "marked";
import { createRoot, createSignal, runWithOwner } from "solid-js";

const grammars = {
  typescript: () => import("highlight.js/lib/languages/typescript"),
  javascript: () => import("highlight.js/lib/languages/javascript"),
  json: () => import("highlight.js/lib/languages/json"),
  bash: () => import("highlight.js/lib/languages/bash"),
  css: () => import("highlight.js/lib/languages/css"),
  xml: () => import("highlight.js/lib/languages/xml"),
  python: () => import("highlight.js/lib/languages/python"),
  go: () => import("highlight.js/lib/languages/go"),
  sql: () => import("highlight.js/lib/languages/sql"),
  yaml: () => import("highlight.js/lib/languages/yaml"),
};
type Language = keyof typeof grammars;
const aliases: Record<string, Language> = {
  ts: "typescript",
  tsx: "typescript",
  js: "javascript",
  jsx: "javascript",
  html: "xml",
  sh: "bash",
  shell: "bash",
  yml: "yaml",
  py: "python",
};
let engine: typeof import("highlight.js/lib/core").default | undefined;
let engineLoading: Promise<NonNullable<typeof engine>> | undefined;
const loading = new Map<Language, Promise<void>>();
const [highlightVersion, setHighlightVersion] = runWithOwner(null, () =>
  createRoot(() => createSignal(0)),
);

function readyLanguage(lang: string): Language | undefined {
  highlightVersion();
  const normalized = lang.toLowerCase();
  const language =
    (Object.hasOwn(aliases, normalized) ? aliases[normalized] : undefined) ??
    (Object.hasOwn(grammars, normalized) ? (normalized as Language) : undefined);
  if (!language || engine?.getLanguage(language)) return language;
  if (!loading.has(language)) {
    engineLoading ??= import("highlight.js/lib/core").then((mod) => (engine = mod.default));
    loading.set(
      language,
      Promise.all([engineLoading, grammars[language]()])
        .then(([hljs, grammar]) => {
          hljs.registerLanguage(language, grammar.default);
          mdCache.clear();
          setHighlightVersion((v) => v + 1);
        })
        .catch(() => {
          /* Plain code remains usable if a lazy chunk cannot load. */
        }),
    );
  }
  return language;
}

const MAX_HL = 80_000;
const ATTACHMENT_RE = /^\/api\/attachments\/[a-f0-9-]{36}$/i;
const hlCache = new Map<string, string>();
const mdCache = new Map<string, string>();

function cached(cache: Map<string, string>, key: string, compute: () => string): string {
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  const val = compute();
  if (cache.size >= 256) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, val);
  return val;
}

export function highlightedCode(text: string, lang: string): string | undefined {
  if (text.length > MAX_HL) return undefined;
  const language = readyLanguage(lang);
  const hljs = engine;
  return language && hljs?.getLanguage(language)
    ? cached(
        hlCache,
        `${language}\0${text}`,
        () => hljs.highlight(text, { language, ignoreIllegals: true }).value,
      )
    : undefined;
}

/** Highlight a whole hunk without polluting the reader's shared snippet cache. */
export function highlightCodeLines(lines: readonly string[], lang: string): string[] {
  if (!lines.length) return [];
  const text = lines.join("\n");
  const language = text.length <= MAX_HL ? readyLanguage(lang) : undefined;
  const hljs = engine;
  if (!language || !hljs?.getLanguage(language)) return lines.map(esc);
  const html = hljs.highlight(text, { language, ignoreIllegals: true }).value;
  const stack: string[] = [];
  return html.split("\n").map((line) => {
    const prefix = stack.join("");
    for (const tag of line.matchAll(/<span\b[^>]*>|<\/span>/g)) {
      if (tag[0] === "</span>") stack.pop();
      else stack.push(tag[0]);
    }
    return prefix + line + "</span>".repeat(stack.length);
  });
}

const esc = (v: string) =>
  v
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

const renderCodeControls = (language: string) =>
  `<span class="reader-code-controls"><span>${esc(language === "plaintext" ? "Plain text" : language)}</span><button type="button" data-feedback="idle" aria-label="Copy code"><span data-copy-label>Copy</span></button></span>`;

let citationMap: ReadonlyMap<number, string | undefined> | undefined;
let wikiPageMap: ReadonlyMap<string, string> | undefined;
function createReader(codeControls = false) {
  const instance = new Marked({
    gfm: true,
    hooks: { postprocess: (html) => html.replaceAll("<table>", '<table tabindex="0">') },
    renderer: {
      text(token) {
        return "tokens" in token && token.tokens
          ? this.parser.parseInline(token.tokens)
          : esc(token.text);
      },
      code({ text, lang }) {
        const language = lang?.split(/\s+/)[0] ?? "plaintext";
        const content = highlightedCode(text, language) ?? esc(text);
        const controls = codeControls ? renderCodeControls(language) : "";
        return `<pre${codeControls ? "" : ' tabindex="0"'}>${controls}<code class="language-${esc(language)}">${content}</code></pre>\n`;
      },
      html: ({ text }) => (/^<br\s*\/?>$/i.test(text) ? "<br>" : esc(text)),
      image: ({ text, href }) =>
        ATTACHMENT_RE.test(href)
          ? `<a class="kabiro-attachment-preview" href="${esc(href)}" target="_blank" rel="noopener noreferrer" aria-label="Open image ${esc(text)} in new tab"><img class="kabiro-attachment-image" src="${esc(href)}/previews/0" alt="${esc(text)}" loading="lazy"><span class="attachment-image-action">Open image</span></a>`
          : esc(text),
      link({ href, title, tokens }) {
        const label = this.parser.parseInline(tokens);
        if (/^kabiro-person:[a-f0-9-]{36}$/i.test(href))
          return `<span class="kabiro-mention">${label}</span>`;
        if (!/^(https?:\/\/|mailto:|#|\/(?!\/))/i.test(href)) return label;
        const att = ATTACHMENT_RE.test(href);
        const attr =
          (title || att ? ` title="${esc(title ?? tokens.map((t) => t.raw).join(""))}"` : "") +
          (att ? ' class="kabiro-attachment-file" download' : "");
        return `<a href="${esc(href)}"${attr} rel="noopener noreferrer">${label}</a>`;
      },
    },
  });
  const extensions = [
    ...[
      {
        name: "kabiroWikiReference",
        level: "inline" as const,
        start: (s: string) => s.indexOf("#wiki/"),
        tokenizer(this: { lexer: { state: { inLink?: boolean } } }, s: string) {
          if (this.lexer.state.inLink) return;
          const m = /^#wiki\/([a-z0-9]+(?:-[a-z0-9]+)*)(?![\w/-])/.exec(s);
          const title = m?.[1] && wikiPageMap?.get(m[1]);
          return m && title
            ? { type: "kabiroWikiReference", raw: m[0], slug: m[1], title }
            : undefined;
        },
        renderer: (t: Record<string, unknown>) =>
          `<a href="#wiki/${esc(String(t["slug"]))}" rel="noopener noreferrer">${esc(String(t["title"]))}</a>`,
      },
    ],
    ...[
      {
        name: "kabiroCitation",
        level: "inline" as const,
        start: (s: string) => s.indexOf("[^"),
        tokenizer(s: string) {
          const m = /^\[\^(\d{1,2})\]/.exec(s);
          const reference = Number(m?.[1]);
          const label = citationMap?.get(reference);
          return m && label ? { type: "kabiroCitation", raw: m[0], reference, label } : undefined;
        },
        renderer: (t: Record<string, unknown>) =>
          `&#8288;<button type="button" class="inline-citation" data-citation="${t["reference"]}" title="${esc(String(t["label"]))}" aria-label="Source ${t["reference"]}: ${esc(String(t["label"]))}"><sup>${t["reference"]}</sup></button>`,
      },
    ],
  ];
  if (extensions.length) instance.use({ extensions });
  return instance;
}

const [reader, documentReader] = [createReader(), createReader(true)];

function parsePlainMarkdown(markdown: string, codeControls: boolean): string {
  return (codeControls ? documentReader : reader).parse(markdown, { async: false });
}

export function markdownHTML(
  markdown: string,
  codeControls = false,
  citations: readonly { reference: number; label: string }[] = [],
  wikiPages: readonly { slug: string; title: string }[] = [],
): string {
  highlightVersion();
  const compute = () => {
    const refs = new Map<number, string | undefined>();
    for (const c of citations) refs.set(c.reference, refs.has(c.reference) ? undefined : c.label);
    citationMap = refs;
    wikiPageMap = new Map(wikiPages.map((p) => [p.slug, p.title]));
    try {
      return parsePlainMarkdown(markdown, codeControls);
    } finally {
      citationMap = wikiPageMap = undefined;
    }
  };
  if (markdown.length > 16_000) return compute();
  const key = `${codeControls ? "1" : "0"}\0${compactKey(citations)}\0${compactKey(wikiPages)}\0${markdown}`;
  return cached(mdCache, key, compute);
}

function compactKey(value: readonly unknown[]): string {
  let a = 2166136261,
    b = 5381;
  const json = JSON.stringify(value);
  for (let i = 0; i < json.length; i++) {
    a = Math.imul(a ^ json.charCodeAt(i), 16777619);
    b = Math.imul(b, 33) ^ json.charCodeAt(i);
  }
  return `${json.length}:${a >>> 0}:${b >>> 0}`;
}

const STREAM_FENCE_RE = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/gm;

const REF_DEF_RE = /^ {0,3}\[[^\]\n]+\]:/m;
const REF_LINK_RE = /\[(?!\^)[^\]\n]+\](?!\()/;

function collectSettledTail(
  tail: string,
  baseOffset: number,
): { blocks: { key: number; text: string }[]; consumed: number } {
  const blocks: { key: number; text: string }[] = [];
  let localStart = 0;
  let localEnd = 0;
  for (const token of reader.lexer(tail)) {
    localEnd += token.raw.length;
    if (token.type !== "code" && REF_LINK_RE.test(token.raw)) break;
    if (
      token.type !== "code" &&
      token.raw.endsWith("\n\n") &&
      tail.slice(localStart, localEnd).trim()
    ) {
      blocks.push({ key: baseOffset + localStart, text: tail.slice(localStart, localEnd) });
      localStart = localEnd;
    }
  }
  return { blocks, consumed: localStart };
}

/** Incremental tail-only streaming block splitter. O(N) across the full stream. */
export function createStreamingMarkdownBlocks() {
  let prev = "";
  let settledOffset = 0;
  let settled: { key: number; text: string }[] = [];
  let hasRefDef = false;

  const reset = () => {
    prev = "";
    settledOffset = 0;
    settled = [];
    hasRefDef = false;
  };

  const push = (raw: string): { settled: { key: number; text: string }[]; active: string } => {
    const markdown = raw.includes("\r") ? raw.replace(/\r\n?/g, "\n") : raw;
    if (!markdown) {
      reset();
      return { settled: [], active: "" };
    }
    if (!prev || !markdown.startsWith(prev)) {
      reset();
      hasRefDef = REF_DEF_RE.test(markdown);
    } else if (!hasRefDef && markdown.length > prev.length) {
      const lineStart = markdown.lastIndexOf("\n", Math.max(0, prev.length - 1)) + 1;
      hasRefDef = REF_DEF_RE.test(markdown.slice(lineStart));
    }
    prev = markdown;
    if (hasRefDef) return { settled: [], active: markdown };

    const { blocks, consumed } = collectSettledTail(markdown.slice(settledOffset), settledOffset);
    if (blocks.length > 0) {
      settled = [...settled, ...blocks];
      settledOffset += consumed;
    }
    return { settled, active: markdown.slice(settledOffset) };
  };

  return { push, reset };
}

/** Only settle blank-line boundaries outside fenced code. Offsets are stable stream keys. */
export function streamingMarkdownBlocks(markdown: string): {
  settled: { key: number; text: string }[];
  active: string;
} {
  return createStreamingMarkdownBlocks().push(markdown);
}

export function streamingMarkdownHTML(markdown: string, codeControls = false): string {
  highlightVersion();
  if (!markdown) return "";
  let open:
    | { char: string; len: number; start: number; lang: string; bodyStart: number }
    | undefined;
  for (const m of markdown.matchAll(STREAM_FENCE_RE)) {
    const [marker = "", info = ""] = [m[1], m[2]];
    if (!open) {
      if (marker[0] === "`" && info.includes("`")) continue;
      const lineEnd = m.index + m[0].length;
      open = {
        char: marker[0] ?? "`",
        len: marker.length,
        start: m.index,
        lang: info.trim().split(/\s+/)[0] || "plaintext",
        bodyStart: lineEnd + (markdown[lineEnd] === "\n" ? 1 : 0),
      };
    } else if (marker[0] === open.char && marker.length >= open.len && !info.trim())
      open = undefined;
  }
  // Never store unstable streaming prefixes in mdCache; completed messages render via markdownHTML().
  if (!open) return parsePlainMarkdown(markdown, codeControls);
  const prefix =
    open.start > 0 ? parsePlainMarkdown(markdown.slice(0, open.start), codeControls) : "";
  const controls = codeControls ? renderCodeControls(open.lang) : "";
  return `${prefix}<pre${codeControls ? "" : ' tabindex="0"'}>${controls}<code class="language-${esc(open.lang)}">${esc(markdown.slice(open.bodyStart))}</code></pre>\n`;
}
