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
import { ACCEPTANCE_HEADING_PATTERN, NON_GOAL_HEADING_PATTERN } from "#domain/requirement";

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

const MAX_HIGHLIGHT_CHARS = 80_000;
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

export const highlightedCode = (text: string, language: string) =>
  text.length <= MAX_HIGHLIGHT_CHARS && codeHighlighter.registered(language)
    ? toHtml(codeHighlighter.highlight(language, text))
    : undefined;

const escapeHTML = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

export type CalloutKind = "note" | "tip" | "warning";
export type SpecBlockKind = "acceptance" | "non-goal";

export const normalizeCalloutKind = (value: unknown): CalloutKind => {
  const lower = typeof value === "string" ? value.toLowerCase() : "";
  return lower === "tip" || lower === "warning" ? lower : "note";
};

const CALLOUT_LABELS: Readonly<Record<CalloutKind, string>> = {
  note: "Note",
  tip: "Tip",
  warning: "Warning",
};
const SPEC_LABELS: Readonly<Record<SpecBlockKind, string>> = {
  acceptance: "Acceptance criteria",
  "non-goal": "Out of scope",
};
const ATTACHMENT_URL_RE = /^\/api\/attachments\/[a-f0-9-]{36}$/i;

export const CALLOUT_START_RE = /^>[ \t]*\[!(?:NOTE|TIP|WARNING)\]/im;
const CALLOUT_BLOCK_RE =
  /^(?:>[ \t]*\[!(NOTE|TIP|WARNING)\][ \t]*(?:\n|$))((?:>[ \t]?.*(?:\n|$))*)/i;
export const TOGGLE_START_RE = /^<details(?:\s+open)?>/im;

const SPEC_ACC_RE = new RegExp(
  `^#{1,3}[ \\t]+(?:${ACCEPTANCE_HEADING_PATTERN})[ \\t]*#*[ \\t]*(?:\\r?\\n|$)`,
  "i",
);
const SPEC_NON_GOAL_RE = new RegExp(
  `^#{1,3}[ \\t]+(?:${NON_GOAL_HEADING_PATTERN})[ \\t]*#*[ \\t]*(?:\\r?\\n|$)`,
  "i",
);
export const SPEC_BLOCK_START_RE = new RegExp(
  `^#{1,3}[ \\t]+(?:${ACCEPTANCE_HEADING_PATTERN}|${NON_GOAL_HEADING_PATTERN})[ \\t]*#*[ \\t]*(?:\\r?\\n|$)`,
  "im",
);
const SPEC_LIST_RE = /^[ \t]*(?:[-*+]|\d+[.)])(?:[ \t]+|$)/;
const SPEC_EMPTY_LIST_RE = /^[ \t]*(?:[-*+]\s+\[[ xX]\]|[-*+]|\d+[.)])[ \t]*$/;
const SPEC_CONT_RE = /^(?:[ ]{2,}|\t)\S/;

function matchSpecBlockMarkdown(
  src: string,
): { raw: string; kind: SpecBlockKind; body: string } | undefined {
  const acc = SPEC_ACC_RE.exec(src);
  const heading = acc ?? SPEC_NON_GOAL_RE.exec(src);
  if (!heading) return undefined;
  let cursor = heading[0].length;
  let consumedEnd = cursor;
  let inList = false;
  const bodyLines: string[] = [];
  const blanks: string[] = [];

  while (cursor < src.length) {
    const nl = src.indexOf("\n", cursor);
    const nextCursor = nl === -1 ? src.length : nl + 1;
    const rawLine = src.slice(cursor, nl === -1 ? src.length : nl);
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (!line.trim()) {
      blanks.push("");
      cursor = nextCursor;
      continue;
    }
    const isList = SPEC_LIST_RE.test(line);
    if (!isList && !(inList && !blanks.length && SPEC_CONT_RE.test(line))) break;
    if (isList && inList && blanks.length) bodyLines.push(...blanks);
    blanks.length = 0;
    inList = true;
    bodyLines.push(isList && /^[ \t]*[-*+]\s+\[[ xX]\]$/.test(line) ? `${line} ` : line);
    cursor = consumedEnd = nextCursor;
  }
  const allEmpty =
    bodyLines.length > 0 && bodyLines.every((l) => !l.trim() || SPEC_EMPTY_LIST_RE.test(l));
  return {
    raw: src.slice(0, consumedEnd),
    kind: acc ? "acceptance" : "non-goal",
    body: allEmpty ? "" : bodyLines.join("\n").replace(/\n+$/, ""),
  };
}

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

export function tokenizeSpecBlock<T>(
  source: string,
  lexer: Pick<BlockLexer<T>, "blockTokens">,
  type: string,
) {
  const m = matchSpecBlockMarkdown(source);
  return m
    ? { type, raw: m.raw, kind: m.kind, tokens: m.body ? lexer.blockTokens(m.body) : [] }
    : undefined;
}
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

function createReader(codeControls = false) {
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
        name: "kabiroSpecBlock",
        level: "block",
        start: (s) => s.search(SPEC_BLOCK_START_RE),
        tokenizer(s) {
          return tokenizeSpecBlock(s, this.lexer, "kabiroSpecBlock");
        },
        renderer(tok) {
          const kind: SpecBlockKind = tok["kind"] === "non-goal" ? "non-goal" : "acceptance";
          const cls =
            kind === "acceptance"
              ? "font-sans text-xs font-semibold tracking-[0.01em] text-ink-soft"
              : "font-sans text-xs font-medium tracking-[0.01em] text-ink-muted";
          return `<section class="document-spec-block my-3 rounded-sm border border-line-subtle bg-[color-mix(in_srgb,var(--material-card)_55%,transparent)] px-3.5 py-2.5" data-spec-block="${kind}"><div class="document-spec-block-header mb-2 flex items-center gap-1.5"><span class="${cls}">${SPEC_LABELS[kind]}</span></div><div class="document-spec-block-body [&>:first-child]:mt-0 [&>:last-child]:mb-0">${this.parser.parse(tok.tokens ?? [])}</div></section>\n`;
        },
      },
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
    ],
  });
  return instance;
}

const reader = createReader();
const documentReader = createReader(true);
let activeCitationMap: Map<number, string | undefined> | undefined;
let activeWikiPageMap: Map<string, string> | undefined;

function createAnnotatedReader(codeControls: boolean) {
  const instance = createReader(codeControls);
  instance.use({
    extensions: [
      {
        name: "kabiroWikiReference",
        level: "inline",
        start: (s) => (activeWikiPageMap?.size ? s.indexOf("#wiki/") : -1),
        tokenizer(s) {
          if (!activeWikiPageMap?.size || this.lexer.state.inLink) return;
          const m = /^#wiki\/([a-z0-9]+(?:-[a-z0-9]+)*)(?![\w/-])/.exec(s);
          const title = m?.[1] && activeWikiPageMap.get(m[1]);
          return m && title
            ? { type: "kabiroWikiReference", raw: m[0], slug: m[1], title }
            : undefined;
        },
        renderer: (t) =>
          `<a href="#wiki/${escapeHTML(t["slug"])}" rel="noopener noreferrer">${escapeHTML(t["title"])}</a>`,
      },
      {
        name: "kabiroCitation",
        level: "inline",
        start: (s) => (activeCitationMap?.size ? s.indexOf("[^") : -1),
        tokenizer(s) {
          if (!activeCitationMap?.size) return;
          const m = /^\[\^(\d{1,2})\]/.exec(s);
          const reference = Number(m?.[1]);
          const label = activeCitationMap.get(reference);
          return m && label ? { type: "kabiroCitation", raw: m[0], reference, label } : undefined;
        },
        renderer: (t) =>
          `&#8288;<button type="button" class="inline-citation" data-citation="${t["reference"]}" title="${escapeHTML(t["label"])}" aria-label="Source ${t["reference"]}: ${escapeHTML(t["label"])}"><sup>${t["reference"]}</sup></button>`,
      },
    ],
  });
  return instance;
}

const citedReader = createAnnotatedReader(false);
const citedDocumentReader = createAnnotatedReader(true);

export function markdownHTML(
  markdown: string,
  codeControls = false,
  citations: readonly { reference: number; label: string }[] = [],
  wikiPages: readonly { slug: string; title: string }[] = [],
): string {
  if (!citations.length && !wikiPages.length)
    return (codeControls ? documentReader : reader).parse(markdown, { async: false });
  const refs = new Map<number, string | undefined>();
  for (const c of citations) refs.set(c.reference, refs.has(c.reference) ? undefined : c.label);
  const prevC = activeCitationMap;
  const prevP = activeWikiPageMap;
  activeCitationMap = refs;
  activeWikiPageMap = wikiPages.length
    ? new Map(wikiPages.map((p) => [p.slug, p.title]))
    : undefined;
  try {
    return (codeControls ? citedDocumentReader : citedReader).parse(markdown, { async: false });
  } finally {
    activeCitationMap = prevC;
    activeWikiPageMap = prevP;
  }
}
