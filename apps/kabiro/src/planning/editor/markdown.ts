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

export type CalloutKind = "note" | "tip" | "warning";

export function normalizeCalloutKind(value: unknown): CalloutKind {
  const lower = typeof value === "string" ? value.toLowerCase() : "";
  return lower === "tip" || lower === "warning" ? lower : "note";
}

const CALLOUT_LABELS: Readonly<Record<CalloutKind, string>> = {
  note: "Note",
  tip: "Tip",
  warning: "Warning",
};

export const CALLOUT_START_RE = /^>[ \t]*\[!(?:NOTE|TIP|WARNING)\]/im;
const CALLOUT_BLOCK_RE =
  /^(?:>[ \t]*\[!(NOTE|TIP|WARNING)\][ \t]*(?:\n|$))((?:>[ \t]?.*(?:\n|$))*)/i;
export const TOGGLE_START_RE = /^<details(?:\s+open)?>/im;

export type SpecBlockKind = "acceptance" | "non-goal";

const SPEC_BLOCK_LABELS: Readonly<Record<SpecBlockKind, string>> = {
  acceptance: "Acceptance criteria",
  "non-goal": "Out of scope",
};

const SPEC_ACCEPTANCE_HEADING_RE = new RegExp(
  `^#{1,3}[ \\t]+(?:${ACCEPTANCE_HEADING_PATTERN})[ \\t]*#*[ \\t]*(?:\\r?\\n|$)`,
  "i",
);
const SPEC_NON_GOAL_HEADING_RE = new RegExp(
  `^#{1,3}[ \\t]+(?:${NON_GOAL_HEADING_PATTERN})[ \\t]*#*[ \\t]*(?:\\r?\\n|$)`,
  "i",
);
export const SPEC_BLOCK_START_RE = new RegExp(
  `^#{1,3}[ \\t]+(?:${ACCEPTANCE_HEADING_PATTERN}|${NON_GOAL_HEADING_PATTERN})[ \\t]*#*[ \\t]*(?:\\r?\\n|$)`,
  "im",
);

const SPEC_LIST_LINE_RE = /^[ \t]*(?:[-*+]|\d+[.)])(?:[ \t]+|$)/;
const SPEC_EMPTY_LIST_LINE_RE = /^[ \t]*(?:[-*+]\s+\[[ xX]\]|[-*+]|\d+[.)])[ \t]*$/;
const SPEC_INDENTED_CONTINUATION_RE = /^(?:[ ]{2,}|\t)\S/;

function nextSpecSourceLine(src: string, cursor: number): { line: string; nextCursor: number } {
  const newlineIdx = src.indexOf("\n", cursor);
  const nextCursor = newlineIdx === -1 ? src.length : newlineIdx + 1;
  const rawLine = src.slice(cursor, newlineIdx === -1 ? src.length : newlineIdx);
  return { line: rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine, nextCursor };
}

function normalizeSpecBodyLine(line: string): string {
  return /^[ \t]*[-*+]\s+\[[ xX]\]$/.test(line) ? `${line} ` : line;
}

function matchSpecBlockMarkdown(src: string):
  | {
      raw: string;
      kind: SpecBlockKind;
      body: string;
    }
  | undefined {
  const acceptanceMatch = SPEC_ACCEPTANCE_HEADING_RE.exec(src);
  const headingMatch = acceptanceMatch ?? SPEC_NON_GOAL_HEADING_RE.exec(src);
  if (!headingMatch) return undefined;

  const kind: SpecBlockKind = acceptanceMatch ? "acceptance" : "non-goal";
  let cursor = headingMatch[0].length;
  let consumedEnd = cursor;
  let inList = false;
  const bodyLines: string[] = [];
  const pendingBlanks: string[] = [];

  while (cursor < src.length) {
    const { line, nextCursor } = nextSpecSourceLine(src, cursor);
    if (!line.trim()) {
      pendingBlanks.push("");
      cursor = nextCursor;
      continue;
    }
    const isList = SPEC_LIST_LINE_RE.test(line);
    const isContinuation =
      inList && pendingBlanks.length === 0 && SPEC_INDENTED_CONTINUATION_RE.test(line);
    if (!isList && !isContinuation) break;

    if (isList && inList && pendingBlanks.length > 0) bodyLines.push(...pendingBlanks);
    pendingBlanks.length = 0;
    inList = true;
    bodyLines.push(isList ? normalizeSpecBodyLine(line) : line);
    cursor = nextCursor;
    consumedEnd = nextCursor;
  }

  const allEmptyMarkers =
    bodyLines.length > 0 &&
    bodyLines.every((line) => !line.trim() || SPEC_EMPTY_LIST_LINE_RE.test(line));
  return {
    raw: src.slice(0, consumedEnd),
    kind,
    body: allEmptyMarkers ? "" : bodyLines.join("\n").replace(/\n+$/, ""),
  };
}

function matchBalancedDetails(src: string):
  | {
      raw: string;
      open: boolean;
      summaryText: string;
      bodyText: string;
    }
  | undefined {
  const openMatch = /^<details(\s+open)?>\s*<summary>([\s\S]*?)<\/summary>/i.exec(src);
  if (!openMatch) return undefined;
  const tagRe =
    /(?:^|\r?\n)[ \t]*(`{3,}|~{3,})[^\r\n]*\r?\n[\s\S]*?(?:\r?\n[ \t]*\1[ \t]*(?=\r?\n|$)|$)|<details(?:\s+open)?>|<\/details>/gi;
  tagRe.lastIndex = openMatch[0].length;
  let depth = 1;
  for (let tag = tagRe.exec(src); tag !== null; tag = tagRe.exec(src)) {
    const token = tag[0];
    if (tag[1] !== undefined) continue;
    if (token.startsWith("</")) {
      depth -= 1;
      if (depth === 0) {
        const closeEnd = tag.index + token.length;
        const trailing = /^[ \t]*(?:\r?\n|$)/.exec(src.slice(closeEnd));
        if (!trailing) return undefined;
        return {
          raw: src.slice(0, closeEnd + trailing[0].length),
          open: Boolean(openMatch[1]),
          summaryText: (openMatch[2] ?? "").trim(),
          bodyText: src.slice(openMatch[0].length, tag.index).trim(),
        };
      }
    } else {
      depth += 1;
    }
  }
  return undefined;
}

type BlockLexer<TToken> = {
  blockTokens(src: string): TToken[];
  inlineTokens(src: string): TToken[];
};

export function tokenizeSpecBlock<TToken>(
  source: string,
  lexer: Pick<BlockLexer<TToken>, "blockTokens">,
  type: string,
) {
  const match = matchSpecBlockMarkdown(source);
  if (!match) return undefined;
  return {
    type,
    raw: match.raw,
    kind: match.kind,
    tokens: match.body ? lexer.blockTokens(match.body) : [],
  };
}

export function tokenizeCalloutBlock<TToken>(
  source: string,
  lexer: Pick<BlockLexer<TToken>, "blockTokens">,
  type: string,
) {
  const match = CALLOUT_BLOCK_RE.exec(source);
  if (!match) return undefined;
  const kind = normalizeCalloutKind(match[1]);
  const body = (match[2] ?? "").replace(/^>[ \t]?/gm, "").trimEnd();
  return {
    type,
    raw: match[0],
    kind,
    tokens: body ? lexer.blockTokens(body) : [],
  };
}

export function tokenizeToggleBlock<TToken>(
  source: string,
  lexer: BlockLexer<TToken>,
  type: string,
) {
  const match = matchBalancedDetails(source);
  if (!match) return undefined;
  return {
    type,
    raw: match.raw,
    open: match.open,
    summaryTokens: match.summaryText ? lexer.inlineTokens(match.summaryText) : [],
    tokens: match.bodyText ? lexer.blockTokens(match.bodyText) : [],
  };
}

// Reader and editor use the same pinned GFM parser. Raw HTML never enters the DOM.
function createReader(codeControls = false) {
  const instance = new Marked({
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
  instance.use({
    extensions: [
      {
        name: "kabiroSpecBlock",
        level: "block",
        start: (source) => source.search(SPEC_BLOCK_START_RE),
        tokenizer(source) {
          return tokenizeSpecBlock(source, this.lexer, "kabiroSpecBlock");
        },
        renderer(token) {
          const kind: SpecBlockKind = token["kind"] === "non-goal" ? "non-goal" : "acceptance";
          const inner = this.parser.parse(token.tokens ?? []);
          const titleClass =
            kind === "acceptance"
              ? "font-sans text-xs font-semibold tracking-[0.01em] text-ink-soft"
              : "font-sans text-xs font-medium tracking-[0.01em] text-ink-muted";
          return `<section class="document-spec-block my-3 rounded-sm border border-line-subtle bg-[color-mix(in_srgb,var(--material-card)_55%,transparent)] px-3.5 py-2.5" data-spec-block="${kind}"><div class="document-spec-block-header mb-2 flex items-center gap-1.5"><span class="${titleClass}">${SPEC_BLOCK_LABELS[kind]}</span></div><div class="document-spec-block-body [&>:first-child]:mt-0 [&>:last-child]:mb-0">${inner}</div></section>\n`;
        },
      },
      {
        name: "kabiroCallout",
        level: "block",
        start: (source) => source.search(CALLOUT_START_RE),
        tokenizer(source) {
          return tokenizeCalloutBlock(source, this.lexer, "kabiroCallout");
        },
        renderer(token) {
          const kind = normalizeCalloutKind(token["kind"]);
          const inner = this.parser.parse(token.tokens ?? []);
          return `<div class="document-callout" data-callout="${kind}"><div class="document-callout-header">${CALLOUT_LABELS[kind]}</div><div class="document-callout-body">${inner}</div></div>\n`;
        },
      },
      {
        name: "kabiroToggle",
        level: "block",
        start: (source) => source.search(TOGGLE_START_RE),
        tokenizer(source) {
          return tokenizeToggleBlock(source, this.lexer, "kabiroToggle");
        },
        renderer(token) {
          const openAttr = token["open"] ? " open" : "";
          const summary = this.parser.parseInline(
            (token["summaryTokens"] as Parameters<typeof this.parser.parseInline>[0]) ?? [],
          );
          const body = this.parser.parse(token.tokens ?? []);
          return `<details class="document-toggle"${openAttr}><summary class="document-toggle-summary">${summary}</summary><div class="document-toggle-body">${body}</div></details>\n`;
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
        start: (source) => (activeWikiPageMap?.size ? source.indexOf("#wiki/") : -1),
        tokenizer(source) {
          if (!activeWikiPageMap?.size || this.lexer.state.inLink) return;
          const match = /^#wiki\/([a-z0-9]+(?:-[a-z0-9]+)*)(?![\w/-])/.exec(source);
          const title = match?.[1] && activeWikiPageMap.get(match[1]);
          if (!match || !title) return;
          return { type: "kabiroWikiReference", raw: match[0], slug: match[1], title };
        },
        renderer(token) {
          return `<a href="#wiki/${escapeHTML(token["slug"])}" rel="noopener noreferrer">${escapeHTML(token["title"])}</a>`;
        },
      },
      {
        name: "kabiroCitation",
        level: "inline",
        start: (source) => (activeCitationMap?.size ? source.indexOf("[^") : -1),
        tokenizer(source) {
          if (!activeCitationMap?.size) return;
          const match = /^\[\^(\d{1,2})\]/.exec(source);
          const reference = Number(match?.[1]);
          const label = activeCitationMap.get(reference);
          if (!match || !label) return;
          return { type: "kabiroCitation", raw: match[0], reference, label };
        },
        renderer(token) {
          return `&#8288;<button type="button" class="inline-citation" data-citation="${token["reference"]}" title="${escapeHTML(token["label"])}" aria-label="Source ${token["reference"]}: ${escapeHTML(token["label"])}"><sup>${token["reference"]}</sup></button>`;
        },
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
  // References keep their admitted numbers when an unauthorized source is removed.
  // Ambiguous or unknown numbers remain text, never links to a different source.
  const references = new Map<number, string | undefined>();
  for (const citation of citations)
    references.set(
      citation.reference,
      references.has(citation.reference) ? undefined : citation.label,
    );
  const previousCitations = activeCitationMap;
  const previousPages = activeWikiPageMap;
  activeCitationMap = references;
  activeWikiPageMap = wikiPages.length
    ? new Map(wikiPages.map((page) => [page.slug, page.title]))
    : undefined;
  try {
    return (codeControls ? citedDocumentReader : citedReader).parse(markdown, { async: false });
  } finally {
    activeCitationMap = previousCitations;
    activeWikiPageMap = previousPages;
  }
}
