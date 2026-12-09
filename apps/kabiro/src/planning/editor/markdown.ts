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
export const codeHighlighter = createLowlight({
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

const maximumHighlightedCharacters = 80_000;

function plainCode(text: string): ReturnType<typeof codeHighlighter.highlight> {
  return {
    type: "root",
    children: [{ type: "text", value: text }],
    data: { language: undefined, relevance: 0 },
  };
}

// Tiptap also auto-detects unknown languages. Bound both grammar paths without
// truncating the authored code or changing its saved language.
export const codeBlockHighlighter = {
  ...codeHighlighter,
  highlight(...args: Parameters<typeof codeHighlighter.highlight>) {
    return args[1].length > maximumHighlightedCharacters
      ? plainCode(args[1])
      : codeHighlighter.highlight(...args);
  },
  highlightAuto(...args: Parameters<typeof codeHighlighter.highlightAuto>) {
    return args[0].length > maximumHighlightedCharacters
      ? plainCode(args[0])
      : codeHighlighter.highlightAuto(...args);
  },
};

export function highlightedCode(text: string, language: string) {
  if (text.length > maximumHighlightedCharacters || !codeHighlighter.registered(language)) return;
  return toHtml(codeHighlighter.highlight(language, text));
}

function escapeHTML(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

// Reader and editor use the same pinned GFM parser. Raw HTML never enters the DOM.
function createReader(codeControls = false) {
  return new Marked({
    gfm: true,
    hooks: {
      // Wide tables scroll sideways, so keyboard users must be able to focus and scroll them.
      postprocess: (html) => html.replaceAll("<table>", '<table tabindex="0">'),
    },
    renderer: {
      code({ text, lang }) {
        const language = lang?.split(/\s+/)[0] ?? "plaintext";
        const content = highlightedCode(text, language) ?? escapeHTML(text);
        const controls = codeControls
          ? `<span class="reader-code-controls"><span>${escapeHTML(language === "plaintext" ? "Plain text" : language)}</span><button type="button" class="copy-feedback" data-feedback="idle" aria-label="Copy code"><span class="feedback-mark" aria-hidden="true"></span><span class="copy-feedback-label" aria-hidden="true"><span class="copy-feedback-reserve">Copy</span><span data-copy-label>Copy</span></span></button></span>`
          : "";
        return `<pre${codeControls ? "" : ' tabindex="0"'}>${controls}<code class="language-${escapeHTML(language)}">${content}</code></pre>\n`;
      },
      html({ text }) {
        return /^<br\s*\/?>$/i.test(text) ? "<br>" : escapeHTML(text);
      },
      image({ text, href }) {
        if (!/^\/api\/attachments\/[a-f0-9-]{36}$/i.test(href)) return escapeHTML(text);
        return `<a class="kabiro-attachment-preview" href="${escapeHTML(href)}" target="_blank" rel="noopener noreferrer" aria-label="Open image ${escapeHTML(text)} in new tab"><img class="kabiro-attachment-image" src="${escapeHTML(href)}/previews/0" alt="${escapeHTML(text)}" loading="lazy"><span class="attachment-image-action">Open image</span></a>`;
      },
      link({ href, title, tokens }) {
        const label = this.parser.parseInline(tokens);
        if (/^kabiro-person:[a-f0-9-]{36}$/i.test(href))
          return `<span class="kabiro-mention">${label}</span>`;
        if (!/^(https?:\/\/|mailto:|#|\/(?!\/))/i.test(href)) return label;
        const attachment = /^\/api\/attachments\/[a-f0-9-]{36}$/i.test(href);
        const attribute =
          (title || attachment
            ? ` title="${escapeHTML(title ?? tokens.map((token) => token.raw).join(""))}"`
            : "") + (attachment ? ' class="kabiro-attachment-file" download' : "");
        return (
          '<a href="' +
          escapeHTML(href) +
          '"' +
          attribute +
          ' rel="noopener noreferrer">' +
          label +
          "</a>"
        );
      },
    },
  });
}
const reader = createReader();
const documentReader = createReader(true);

export function markdownHTML(
  markdown: string,
  codeControls = false,
  citations: readonly { reference: number; label: string }[] = [],
  wikiPages: readonly { slug: string; title: string }[] = [],
): string {
  if (!citations.length && !wikiPages.length)
    return (codeControls ? documentReader : reader).parse(markdown, { async: false });
  // References keep their admitted numbers when an unauthorized source is removed.
  // Ambiguous or unknown numbers remain text, never links to a different source.
  const references = new Map<number, string | undefined>();
  for (const citation of citations)
    references.set(
      citation.reference,
      references.has(citation.reference) ? undefined : citation.label,
    );
  const citedReader = createReader(codeControls);
  if (wikiPages.length) {
    const pages = new Map(wikiPages.map((page) => [page.slug, page.title]));
    citedReader.use({
      extensions: [
        {
          name: "kabiroWikiReference",
          level: "inline",
          start: (source) => source.indexOf("#wiki/"),
          tokenizer(source) {
            if (this.lexer.state.inLink) return;
            const match = /^#wiki\/([a-z0-9]+(?:-[a-z0-9]+)*)(?![\w/-])/.exec(source);
            const title = match?.[1] && pages.get(match[1]);
            if (!match || !title) return;
            return { type: "kabiroWikiReference", raw: match[0], slug: match[1], title };
          },
          renderer(token) {
            return `<a href="#wiki/${escapeHTML(token["slug"])}" rel="noopener noreferrer">${escapeHTML(token["title"])}</a>`;
          },
        },
      ],
    });
  }
  citedReader.use({
    extensions: [
      {
        name: "kabiroCitation",
        level: "inline",
        start: (source) => source.indexOf("[^"),
        tokenizer(source) {
          const match = /^\[\^(\d{1,2})\]/.exec(source);
          const reference = Number(match?.[1]);
          const label = references.get(reference);
          if (!match || !label) return;
          return { type: "kabiroCitation", raw: match[0], reference, label };
        },
        renderer(token) {
          return `&#8288;<button type="button" class="inline-citation" data-citation="${token["reference"]}" title="${escapeHTML(token["label"])}" aria-label="Source ${token["reference"]}: ${escapeHTML(token["label"])}"><sup>${token["reference"]}</sup></button>`;
        },
      },
    ],
  });
  return citedReader.parse(markdown, { async: false });
}

export function documentRepeatsTitle(body: string, title: string) {
  const heading = /^#{1,6}\s+(.+?)[ \t]*#*[ \t]*(?:\n|$)/.exec(body.trimStart());
  return !!title.trim() && heading?.[1]?.trim() === title.trim();
}
