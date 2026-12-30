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

const hl = createLowlight({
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
hl.registerAlias({
  typescript: ["ts", "tsx"],
  javascript: ["js", "jsx"],
  xml: ["html"],
  bash: ["sh", "shell"],
});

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

const plain = (value: string): ReturnType<typeof hl.highlight> => ({
  type: "root",
  children: [{ type: "text", value }],
  data: { language: undefined, relevance: 0 },
});

export const codeBlockHighlighter = {
  ...hl,
  highlight: (...args: Parameters<typeof hl.highlight>) =>
    args[1].length > MAX_HL ? plain(args[1]) : hl.highlight(...args),
  highlightAuto: (...args: Parameters<typeof hl.highlightAuto>) =>
    args[0].length > MAX_HL ? plain(args[0]) : hl.highlightAuto(...args),
};

export const highlightedCode = (text: string, lang: string): string | undefined =>
  text.length > MAX_HL || !hl.registered(lang)
    ? undefined
    : cached(hlCache, `${lang}\0${text}`, () => toHtml(hl.highlight(lang, text)));

const esc = (v: string) =>
  v
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

const renderCodeControls = (language: string) =>
  `<span class="reader-code-controls"><span>${esc(language === "plaintext" ? "Plain text" : language)}</span><button type="button" data-feedback="idle" aria-label="Copy code"><span data-copy-label>Copy</span></button></span>`;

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
              `<a href="#wiki/${esc(String(t["slug"]))}" rel="noopener noreferrer">${esc(String(t["title"]))}</a>`,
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
              `&#8288;<button type="button" class="inline-citation" data-citation="${t["reference"]}" title="${esc(String(t["label"]))}" aria-label="Source ${t["reference"]}: ${esc(String(t["label"]))}"><sup>${t["reference"]}</sup></button>`,
          },
        ]
      : []),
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
  const key = `${codeControls ? "1" : "0"}\0${citations.map((c) => `${c.reference}:${c.label}`).join("\x1f")}\0${wikiPages.map((p) => `${p.slug}:${p.title}`).join("\x1f")}\0${markdown}`;
  return cached(mdCache, key, () => {
    if (!citations.length && !wikiPages.length) return parsePlainMarkdown(markdown, codeControls);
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

export function streamingMarkdownHTML(markdown: string, codeControls = false): string {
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
