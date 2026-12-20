import { toHtml } from "hast-util-to-html";
import bash from "highlight.js/lib/languages/bash";
import css from "highlight.js/lib/languages/css";
import go from "highlight.js/lib/languages/go";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import python from "highlight.js/lib/languages/python";
import sql from "highlight.js/lib/languages/sql";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";
import { createLowlight } from "lowlight";
import { Marked } from "marked";

export const codeLanguages = [
  "plaintext",
  "typescript",
  "javascript",
  "json",
  "bash",
  "css",
  "html",
  "python",
  "go",
  "sql",
  "yaml",
] as const;

const codeHighlighter = createLowlight({
  typescript,
  javascript,
  json,
  bash,
  css,
  xml,
  python,
  go,
  sql,
  yaml,
  plaintext: () => ({ name: "Plain text", contains: [] }),
});
codeHighlighter.registerAlias({
  typescript: ["ts", "tsx"],
  javascript: ["js", "jsx"],
  xml: ["html"],
  bash: ["sh", "shell"],
});

const MAX_HIGHLIGHT_CHARS = 80_000;
const highlightCache = new Map<string, string>();
const markdownCache = new Map<string, string>();

function cachedString(cache: Map<string, string>, key: string, compute: () => string): string {
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  const value = compute();
  if (cache.size >= 256) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
  return value;
}

const plainCode = (text: string): ReturnType<typeof codeHighlighter.highlight> => ({
  type: "root",
  children: [{ type: "text", value: text }],
  data: { language: undefined, relevance: 0 },
});

export const codeBlockHighlighter = {
  ...codeHighlighter,
  highlight: (...args: Parameters<typeof codeHighlighter.highlight>) =>
    args[1].length > MAX_HIGHLIGHT_CHARS ? plainCode(args[1]) : codeHighlighter.highlight(...args),
  highlightAuto: (...args: Parameters<typeof codeHighlighter.highlightAuto>) =>
    args[0].length > MAX_HIGHLIGHT_CHARS
      ? plainCode(args[0])
      : codeHighlighter.highlightAuto(...args),
};

export const highlightedCode = (text: string, language: string): string | undefined =>
  text.length > MAX_HIGHLIGHT_CHARS || !codeHighlighter.registered(language)
    ? undefined
    : cachedString(highlightCache, `${language}\0${text}`, () =>
        toHtml(codeHighlighter.highlight(language, text)),
      );

const escapeHTML = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

export type CalloutKind = "note" | "tip" | "warning";
export const normalizeCalloutKind = (value: unknown): CalloutKind => {
  const lower = typeof value === "string" ? value.toLowerCase() : "";
  return lower === "tip" || lower === "warning" ? lower : "note";
};

const CALLOUT_LABELS: Readonly<Record<CalloutKind, string>> = {
  note: "Note",
  tip: "Tip",
  warning: "Warning",
};
const ATTACHMENT_URL_RE = /^\/api\/attachments\/[a-f0-9-]{36}$/i;
export const CALLOUT_START_RE = /^>[ \t]*\[!(?:NOTE|TIP|WARNING)\]/im;
const CALLOUT_BLOCK_RE =
  /^(?:>[ \t]*\[!(NOTE|TIP|WARNING)\][ \t]*(?:\n|$))((?:>[ \t]?.*(?:\n|$))*)/i;
export const TOGGLE_START_RE = /^<details(?:\s+open)?>/im;

function matchBalancedDetails(src: string) {
  const open = /^<details(\s+open)?>\s*<summary>([\s\S]*?)<\/summary>/i.exec(src);
  if (!open) return undefined;
  const tagRe =
    /(?:^|\r?\n)[ \t]*(`{3,}|~{3,})[^\r\n]*\r?\n[\s\S]*?(?:\r?\n[ \t]*\1[ \t]*(?=\r?\n|$)|$)|<details(?:\s+open)?>|<\/details>/gi;
  tagRe.lastIndex = open[0].length;
  let depth = 1;
  for (let tag = tagRe.exec(src); tag !== null; tag = tagRe.exec(src)) {
    if (tag[1] !== undefined) continue;
    if (!tag[0].startsWith("</")) {
      depth++;
      continue;
    }
    if (--depth !== 0) continue;
    const closeEnd = tag.index + tag[0].length;
    const trailing = /^[ \t]*(?:\r?\n|$)/.exec(src.slice(closeEnd));
    if (!trailing) return undefined;
    return {
      raw: src.slice(0, closeEnd + trailing[0].length),
      open: Boolean(open[1]),
      summaryText: (open[2] ?? "").trim(),
      bodyText: src.slice(open[0].length, tag.index).trim(),
    };
  }
  return undefined;
}

type BlockLexer<T> = { blockTokens(src: string): T[]; inlineTokens(src: string): T[] };

export function tokenizeCalloutBlock<T>(
  source: string,
  lexer: Pick<BlockLexer<T>, "blockTokens">,
  type: string,
) {
  const m = CALLOUT_BLOCK_RE.exec(source);
  if (!m) return undefined;
  const body = (m[2] ?? "").replace(/^>[ \t]?/gm, "").trimEnd();
  return {
    type,
    raw: m[0],
    kind: normalizeCalloutKind(m[1]),
    tokens: body ? lexer.blockTokens(body) : [],
  };
}

export function tokenizeToggleBlock<T>(source: string, lexer: BlockLexer<T>, type: string) {
  const m = matchBalancedDetails(source);
  return m
    ? {
        type,
        raw: m.raw,
        open: m.open,
        summaryTokens: m.summaryText ? lexer.inlineTokens(m.summaryText) : [],
        tokens: m.bodyText ? lexer.blockTokens(m.bodyText) : [],
      }
    : undefined;
}

function createReader(
  codeControls = false,
  citationMap?: ReadonlyMap<number, string | undefined>,
  wikiPageMap?: ReadonlyMap<string, string>,
) {
  const instance = new Marked({
    gfm: true,
    hooks: { postprocess: (html) => html.replaceAll("<table>", '<table tabindex="0">') },
    renderer: {
      code({ text, lang }) {
        const language = lang?.split(/\s+/)[0] ?? "plaintext";
        const content = highlightedCode(text, language) ?? escapeHTML(text);
        const controls = codeControls
          ? `<span class="reader-code-controls"><span>${escapeHTML(language === "plaintext" ? "Plain text" : language)}</span><button type="button" class="copy-feedback" data-feedback="idle" aria-label="Copy code"><span class="feedback-mark" aria-hidden="true"></span><span class="copy-feedback-label" aria-hidden="true"><span class="copy-feedback-reserve">Copy</span><span data-copy-label>Copy</span></span></button></span>`
          : "";
        return `<pre${codeControls ? "" : ' tabindex="0"'}>${controls}<code class="language-${escapeHTML(language)}">${content}</code></pre>\n`;
      },
      html: ({ text }) => (/^<br\s*\/?>$/i.test(text) ? "<br>" : escapeHTML(text)),
      image: ({ text, href }) =>
        ATTACHMENT_URL_RE.test(href)
          ? `<a class="kabiro-attachment-preview" href="${escapeHTML(href)}" target="_blank" rel="noopener noreferrer" aria-label="Open image ${escapeHTML(text)} in new tab"><img class="kabiro-attachment-image" src="${escapeHTML(href)}/previews/0" alt="${escapeHTML(text)}" loading="lazy"><span class="attachment-image-action">Open image</span></a>`
          : escapeHTML(text),
      link({ href, title, tokens }) {
        const label = this.parser.parseInline(tokens);
        if (/^kabiro-person:[a-f0-9-]{36}$/i.test(href))
          return `<span class="kabiro-mention">${label}</span>`;
        if (!/^(https?:\/\/|mailto:|#|\/(?!\/))/i.test(href)) return label;
        const att = ATTACHMENT_URL_RE.test(href);
        const attr =
          (title || att
            ? ` title="${escapeHTML(title ?? tokens.map((t) => t.raw).join(""))}"`
            : "") + (att ? ' class="kabiro-attachment-file" download' : "");
        return `<a href="${escapeHTML(href)}"${attr} rel="noopener noreferrer">${label}</a>`;
      },
    },
  });
  instance.use({
    extensions: [
      {
        name: "kabiroCallout",
        level: "block",
        start: (s) => s.search(CALLOUT_START_RE),
        tokenizer(s) {
          return tokenizeCalloutBlock(s, this.lexer, "kabiroCallout");
        },
        renderer(tok) {
          const kind = normalizeCalloutKind(tok["kind"]);
          return `<div class="document-callout" data-callout="${kind}"><div class="document-callout-header">${CALLOUT_LABELS[kind]}</div><div class="document-callout-body">${this.parser.parse(tok.tokens ?? [])}</div></div>\n`;
        },
      },
      {
        name: "kabiroToggle",
        level: "block",
        start: (s) => s.search(TOGGLE_START_RE),
        tokenizer(s) {
          return tokenizeToggleBlock(s, this.lexer, "kabiroToggle");
        },
        renderer(tok) {
          const summary = this.parser.parseInline(
            (tok["summaryTokens"] as Parameters<typeof this.parser.parseInline>[0]) ?? [],
          );
          return `<details class="document-toggle"${tok["open"] ? " open" : ""}><summary class="document-toggle-summary">${summary}</summary><div class="document-toggle-body">${this.parser.parse(tok.tokens ?? [])}</div></details>\n`;
        },
      },
      ...(wikiPageMap?.size
        ? [
            {
              name: "kabiroWikiReference",
              level: "inline" as const,
              start: (s: string) => s.indexOf("#wiki/"),
              tokenizer(this: { lexer: { state: { inLink?: boolean } } }, s: string) {
                if (this.lexer.state.inLink) return;
                const m = /^#wiki\/([a-z0-9]+(?:-[a-z0-9]+)*)(?![\w/-])/.exec(s);
                const title = m?.[1] && wikiPageMap.get(m[1]);
                return m && title
                  ? { type: "kabiroWikiReference", raw: m[0], slug: m[1], title }
                  : undefined;
              },
              renderer: (t: Record<string, unknown>) =>
                `<a href="#wiki/${escapeHTML(String(t["slug"]))}" rel="noopener noreferrer">${escapeHTML(String(t["title"]))}</a>`,
            },
          ]
        : []),
      ...(citationMap?.size
        ? [
            {
              name: "kabiroCitation",
              level: "inline" as const,
              start: (s: string) => s.indexOf("[^"),
              tokenizer(s: string) {
                const m = /^\[\^(\d{1,2})\]/.exec(s);
                const reference = Number(m?.[1]);
                const label = citationMap.get(reference);
                return m && label
                  ? { type: "kabiroCitation", raw: m[0], reference, label }
                  : undefined;
              },
              renderer: (t: Record<string, unknown>) =>
                `&#8288;<button type="button" class="inline-citation" data-citation="${t["reference"]}" title="${escapeHTML(String(t["label"]))}" aria-label="Source ${t["reference"]}: ${escapeHTML(String(t["label"]))}"><sup>${t["reference"]}</sup></button>`,
            },
          ]
        : []),
    ],
  });
  return instance;
}

const [reader, documentReader] = [createReader(), createReader(true)];

export function markdownHTML(
  markdown: string,
  codeControls = false,
  citations: readonly { reference: number; label: string }[] = [],
  wikiPages: readonly { slug: string; title: string }[] = [],
): string {
  const cacheKey = `${codeControls ? "1" : "0"}\0${citations.map((c) => `${c.reference}:${c.label}`).join("\x1f")}\0${wikiPages.map((p) => `${p.slug}:${p.title}`).join("\x1f")}\0${markdown}`;
  return cachedString(markdownCache, cacheKey, () => {
    if (!citations.length && !wikiPages.length)
      return (codeControls ? documentReader : reader).parse(markdown, { async: false });
    const refs = new Map<number, string | undefined>();
    for (const c of citations) refs.set(c.reference, refs.has(c.reference) ? undefined : c.label);
    return createReader(
      codeControls,
      refs,
      wikiPages.length ? new Map(wikiPages.map((p) => [p.slug, p.title])) : undefined,
    ).parse(markdown, { async: false });
  });
}

const STREAM_FENCE_RE = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/gm;

export function streamingMarkdownHTML(markdown: string): string {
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
  if (!open) return markdownHTML(markdown);
  const prefix = open.start > 0 ? markdownHTML(markdown.slice(0, open.start)) : "";
  return `${prefix}<pre tabindex="0"><code class="language-${escapeHTML(open.lang)}">${escapeHTML(markdown.slice(open.bodyStart))}</code></pre>\n`;
}
