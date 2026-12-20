import {
  type MarkdownLexerConfiguration,
  type MarkdownToken,
  mergeAttributes,
  Node as TipTapNode,
} from "@tiptap/core";
import { CodeBlockLowlight } from "@tiptap/extension-code-block-lowlight";
import { t } from "../../app/i18n/client";
import {
  CALLOUT_START_RE,
  codeBlockHighlighter,
  normalizeCalloutKind,
  TOGGLE_START_RE,
  tokenizeCalloutBlock,
  tokenizeToggleBlock,
} from "./markdown";

const createTokenizer = (
  name: string,
  startRe: RegExp,
  fn: (src: string, lexer: MarkdownLexerConfiguration, type: string) => MarkdownToken | undefined,
) => ({
  name,
  level: "block" as const,
  start: (src: string) => src.search(startRe),
  tokenize: (src: string, _tokens: MarkdownToken[], lexer: MarkdownLexerConfiguration) =>
    fn(src, lexer, name),
});

export const CodeBlockNode = CodeBlockLowlight.configure({
  lowlight: codeBlockHighlighter,
  defaultLanguage: "plaintext",
});

export const CalloutNode = TipTapNode.create({
  name: "callout",
  group: "block",
  content: "block+",
  defining: true,
  addAttributes: () => ({
    kind: {
      default: "note",
      parseHTML: (el) => normalizeCalloutKind(el.getAttribute("data-callout")),
      renderHTML: (attrs) => ({ "data-callout": normalizeCalloutKind(attrs["kind"]) }),
    },
  }),
  parseHTML: () => [{ tag: "div[data-callout]" }],
  renderHTML: ({ node, HTMLAttributes }) => [
    "div",
    mergeAttributes(HTMLAttributes, {
      class: "document-callout",
      "data-callout": normalizeCalloutKind(node.attrs["kind"]),
    }),
    0,
  ],
  markdownTokenizer: createTokenizer("callout", CALLOUT_START_RE, tokenizeCalloutBlock),
  parseMarkdown: (token, h) =>
    h.createNode(
      "callout",
      { kind: normalizeCalloutKind(token["kind"]) },
      token.tokens?.length ? h.parseChildren(token.tokens) : [h.createNode("paragraph")],
    ),
  renderMarkdown(node, h) {
    const kind = normalizeCalloutKind(node.attrs?.["kind"]).toUpperCase();
    const inner = h.renderChildren(node.content ?? [], "\n\n").trimEnd();
    return inner
      ? `> [!${kind}]\n${inner
          .split("\n")
          .map((l) => (l.length ? `> ${l}` : ">"))
          .join("\n")}`
      : `> [!${kind}]`;
  },
});

export const ToggleSummaryNode = TipTapNode.create({
  name: "toggleSummary",
  content: "inline*",
  defining: true,
  isolating: true,
  parseHTML: () => [{ tag: "summary" }],
  renderHTML: ({ HTMLAttributes }) => [
    "summary",
    mergeAttributes(HTMLAttributes, {
      class: "document-toggle-summary",
      "data-placeholder": t("tickets.editorTogglePlaceholder"),
    }),
    0,
  ],
  addKeyboardShortcuts() {
    return {
      Enter: () => {
        const { $from } = this.editor.state.selection;
        return (
          $from.parent.type.name === "toggleSummary" &&
          this.editor.commands.setTextSelection(
            Math.min($from.after($from.depth) + 1, this.editor.state.doc.content.size),
          )
        );
      },
    };
  },
});

export const ToggleNode = TipTapNode.create({
  name: "toggle",
  group: "block",
  content: "toggleSummary block+",
  defining: true,
  addAttributes: () => ({
    open: {
      default: true,
      parseHTML: (el) => el.hasAttribute("open"),
      renderHTML: (attrs) => (attrs["open"] ? { open: "" } : {}),
    },
  }),
  parseHTML: () => [{ tag: "details" }],
  renderHTML: ({ node, HTMLAttributes }) => [
    "details",
    mergeAttributes(HTMLAttributes, {
      class: "document-toggle",
      ...(node.attrs["open"] ? { open: "" } : {}),
    }),
    0,
  ],
  markdownTokenizer: createTokenizer("toggle", TOGGLE_START_RE, tokenizeToggleBlock),
  parseMarkdown(token, h) {
    const summaryTokens = (token["summaryTokens"] as MarkdownToken[] | undefined) ?? [];
    const summary = h.createNode(
      "toggleSummary",
      undefined,
      summaryTokens.length ? h.parseInline(summaryTokens) : [],
    );
    const body = token.tokens?.length ? h.parseChildren(token.tokens) : [h.createNode("paragraph")];
    return h.createNode("toggle", { open: Boolean(token["open"]) }, [summary, ...body]);
  },
  renderMarkdown(node, h) {
    const [summaryNode, ...bodyNodes] = node.content ?? [];
    const summary = summaryNode ? h.renderChildren(summaryNode.content ?? []).trim() : "";
    const body = bodyNodes.length ? h.renderChildren(bodyNodes, "\n\n").trimEnd() : "";
    const openTag = node.attrs?.["open"] ? "<details open>" : "<details>";
    return body
      ? `${openTag}\n<summary>${summary}</summary>\n\n${body}\n</details>`
      : `${openTag}\n<summary>${summary}</summary>\n</details>`;
  },
});
