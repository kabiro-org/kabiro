import {
  type Editor,
  type MarkdownLexerConfiguration,
  type MarkdownToken,
  mergeAttributes,
  Node as TipTapNode,
} from "@tiptap/core";
import { CodeBlockLowlight } from "@tiptap/extension-code-block-lowlight";
import type { Node as PMNode } from "@tiptap/pm/model";
import { type TranslationKey, t } from "../../app/i18n/client";
import { iconSvgMarkup } from "../../app/ui/icon-glyphs";
import {
  CALLOUT_START_RE,
  type CalloutKind,
  codeBlockHighlighter,
  codeLanguages,
  normalizeCalloutKind,
  TOGGLE_START_RE,
  tokenizeCalloutBlock,
  tokenizeToggleBlock,
} from "./markdown";

const CALLOUT_KINDS: readonly CalloutKind[] = ["note", "tip", "warning"];
const CALLOUT_LABEL_KEYS: Record<CalloutKind, TranslationKey> = {
  note: "tickets.editorCalloutNote",
  tip: "tickets.editorCalloutTip",
  warning: "tickets.editorCalloutWarning",
};

const mkEl = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  attrs?: Record<string, string>,
) => {
  const el = document.createElement(tag);
  el.className = className;
  if (attrs) for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
};

const createBlockTokenizer = (
  name: string,
  startRe: RegExp,
  tokenizeBlock: (
    src: string,
    lexer: MarkdownLexerConfiguration,
    type: string,
  ) => MarkdownToken | undefined,
) => ({
  name,
  level: "block" as const,
  start: (src: string) => src.search(startRe),
  tokenize: (src: string, _tokens: MarkdownToken[], lexer: MarkdownLexerConfiguration) =>
    tokenizeBlock(src, lexer, name),
});

function setNodeAttrs(
  editor: Editor,
  getPos: unknown,
  node: PMNode,
  patch: Record<string, unknown>,
) {
  const pos = typeof getPos === "function" ? (getPos as () => number | undefined)() : undefined;
  if (typeof pos !== "number") return false;
  editor.view.dispatch(editor.state.tr.setNodeMarkup(pos, undefined, { ...node.attrs, ...patch }));
  return true;
}

function makeWrapperView(
  initial: PMNode,
  dom: HTMLElement,
  contentDOM: HTMLElement,
  stopTarget: HTMLElement,
  sync: (node: PMNode) => void,
) {
  let current = initial;
  sync(current);
  return {
    dom,
    contentDOM,
    update(next: PMNode) {
      if (next.type !== current.type) return false;
      current = next;
      sync(current);
      return true;
    },
    stopEvent: (e: Event) => e.target instanceof globalThis.Node && stopTarget.contains(e.target),
  };
}

export const CodeBlockNode = CodeBlockLowlight.extend({
  addNodeView:
    () =>
    ({ node, editor, getPos }) => {
      let current = node;
      let resetTimer: ReturnType<typeof setTimeout> | undefined;
      const dom = mkEl(
        "div",
        "document-code-block relative my-2 overflow-hidden rounded-sm border border-line-subtle bg-code",
      );
      const header = mkEl(
        "div",
        "document-code-header flex h-7 items-center justify-between gap-2 border-b border-line-subtle bg-subpane px-2 text-xs text-ink-muted",
        { contenteditable: "false" },
      );
      const select = mkEl(
        "select",
        "h-6 cursor-pointer rounded-xs border-0 bg-transparent px-1 text-xs text-ink-muted focus-visible:outline-2 focus-visible:outline-focus",
        { "aria-label": t("tickets.editorCodeLanguageAria") },
      );
      const opt = (value: string, textContent: string) =>
        Object.assign(document.createElement("option"), { value, textContent });
      for (const lang of codeLanguages)
        select.append(opt(lang, lang === "plaintext" ? t("tickets.editorPlainText") : lang));
      select.addEventListener("change", () => {
        if (editor.isEditable) setNodeAttrs(editor, getPos, current, { language: select.value });
      });
      const copyBtn = Object.assign(
        mkEl(
          "button",
          "cursor-pointer rounded-xs border-0 bg-transparent px-1.5 py-0.5 text-xs text-ink-muted hover:bg-accent hover:text-ink",
          { type: "button", "aria-label": t("tickets.editorCopyCode") },
        ),
        { textContent: t("common.copy") },
      );
      copyBtn.addEventListener("click", (e) => {
        e.preventDefault();
        void navigator.clipboard?.writeText(current.textContent).then(
          () => {
            copyBtn.textContent = t("common.copied");
            clearTimeout(resetTimer);
            resetTimer = setTimeout(() => {
              copyBtn.textContent = t("common.copy");
            }, 1500);
          },
          () => {
            copyBtn.textContent = t("tickets.editorCopyCodeError");
          },
        );
      });
      header.append(select, copyBtn);
      const pre = document.createElement("pre");
      const contentDOM = document.createElement("code");
      pre.append(contentDOM);
      dom.append(header, pre);
      return {
        ...makeWrapperView(node, dom, contentDOM, header, (n) => {
          current = n;
          const lang = String(n.attrs["language"] ?? "plaintext") || "plaintext";
          if (![...select.options].some((o) => o.value === lang)) select.append(opt(lang, lang));
          select.value = lang;
          select.disabled = !editor.isEditable;
          contentDOM.className = `language-${lang}`;
        }),
        destroy: () => clearTimeout(resetTimer),
      };
    },
}).configure({ lowlight: codeBlockHighlighter, defaultLanguage: "plaintext" });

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
  addNodeView:
    () =>
    ({ node, editor, getPos }) => {
      let current = node;
      let kind = normalizeCalloutKind(node.attrs["kind"]);
      const dom = mkEl("div", "document-callout");
      const badge = Object.assign(mkEl("button", "document-callout-badge"), {
        type: "button",
        contentEditable: "false",
        title: "Click to change callout tone",
      });
      badge.addEventListener("click", (e) => {
        e.preventDefault();
        if (!editor.isEditable) return;
        const nextKind =
          CALLOUT_KINDS[(CALLOUT_KINDS.indexOf(kind) + 1) % CALLOUT_KINDS.length] ?? "note";
        setNodeAttrs(editor, getPos, current, { kind: nextKind });
      });
      const contentDOM = mkEl("div", "document-callout-body");
      dom.append(badge, contentDOM);
      return makeWrapperView(node, dom, contentDOM, badge, (n) => {
        current = n;
        kind = normalizeCalloutKind(n.attrs["kind"]);
        const label = t(CALLOUT_LABEL_KEYS[kind]);
        dom.setAttribute("data-callout", kind);
        badge.textContent = label;
        badge.setAttribute("aria-label", `${label} — Click to change callout tone`);
      });
    },
  markdownTokenizer: createBlockTokenizer("callout", CALLOUT_START_RE, tokenizeCalloutBlock),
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
  addNodeView:
    () =>
    ({ node, editor, getPos }) => {
      let current = node;
      let isOpen = Boolean(node.attrs["open"]);
      const dom = mkEl("div", "document-toggle");
      const trigger = Object.assign(
        mkEl("button", "document-toggle-trigger", {
          "aria-label": t("tickets.editorToggleExpandAria"),
        }),
        { type: "button", contentEditable: "false", innerHTML: iconSvgMarkup("toggle") },
      );
      const syncOpen = (open: boolean) => {
        isOpen = open;
        dom.setAttribute("data-open", String(open));
        trigger.setAttribute("aria-expanded", String(open));
      };
      trigger.addEventListener("click", (e) => {
        e.preventDefault();
        if (!editor.isEditable || !setNodeAttrs(editor, getPos, current, { open: !isOpen }))
          syncOpen(!isOpen);
      });
      const contentDOM = mkEl("div", "document-toggle-inner");
      dom.append(trigger, contentDOM);
      return makeWrapperView(node, dom, contentDOM, trigger, (n) => {
        current = n;
        syncOpen(Boolean(n.attrs["open"]));
      });
    },
  markdownTokenizer: createBlockTokenizer("toggle", TOGGLE_START_RE, tokenizeToggleBlock),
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
