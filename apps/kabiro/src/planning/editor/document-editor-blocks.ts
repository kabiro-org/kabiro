import {
  type Editor,
  type MarkdownLexerConfiguration,
  type MarkdownToken,
  mergeAttributes,
  Node as TipTapNode,
} from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { TextSelection } from "@tiptap/pm/state";
import { type TranslationKey, t } from "../../app/i18n/client";
import { iconSvgMarkup } from "../../app/ui/icon-glyphs";
import {
  CALLOUT_START_RE,
  type CalloutKind,
  normalizeCalloutKind,
  SPEC_BLOCK_START_RE,
  type SpecBlockKind,
  TOGGLE_START_RE,
  tokenizeCalloutBlock,
  tokenizeSpecBlock,
  tokenizeToggleBlock,
} from "./markdown";

const CALLOUT_KINDS: readonly CalloutKind[] = ["note", "tip", "warning"];
const CALLOUT_LABEL_KEYS: Record<CalloutKind, TranslationKey> = {
  note: "tickets.editorCalloutNote",
  tip: "tickets.editorCalloutTip",
  warning: "tickets.editorCalloutWarning",
};

const mkEl = <K extends keyof HTMLElementTagNameMap>(tag: K, className: string) => {
  const el = document.createElement(tag);
  el.className = className;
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
    stopEvent(event: Event) {
      return event.target instanceof globalThis.Node && stopTarget.contains(event.target);
    },
  };
}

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
  addNodeView() {
    return ({ node, editor, getPos }) => {
      let current = node;
      let kind = normalizeCalloutKind(node.attrs["kind"]);
      const dom = mkEl("div", "document-callout");
      const badge = mkEl("button", "document-callout-badge");
      badge.type = "button";
      badge.contentEditable = "false";
      badge.title = "Click to change callout tone";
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
    };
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
    if (!inner) return `> [!${kind}]`;
    const quoted = inner
      .split("\n")
      .map((l) => (l.length > 0 ? `> ${l}` : ">"))
      .join("\n");
    return `> [!${kind}]\n${quoted}`;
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
        if ($from.parent.type.name !== "toggleSummary") return false;
        return this.editor.commands.setTextSelection(
          Math.min($from.after($from.depth) + 1, this.editor.state.doc.content.size),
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
  addNodeView() {
    return ({ node, editor, getPos }) => {
      let current = node;
      let isOpen = Boolean(node.attrs["open"]);
      const dom = mkEl("div", "document-toggle");
      const trigger = mkEl("button", "document-toggle-trigger");
      trigger.type = "button";
      trigger.contentEditable = "false";
      trigger.setAttribute("aria-label", t("tickets.editorToggleExpandAria"));
      trigger.innerHTML = iconSvgMarkup("toggle");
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
    };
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

const normalizeSpecKind = (v: unknown): SpecBlockKind => {
  const s = typeof v === "string" ? v.toLowerCase() : "";
  return s === "non-goal" || s === "out-of-scope" ? "non-goal" : "acceptance";
};
const defaultSpecContent = (kind: SpecBlockKind) =>
  kind === "non-goal"
    ? { type: "bulletList", content: [{ type: "listItem", content: [{ type: "paragraph" }] }] }
    : {
        type: "taskList",
        content: [
          { type: "taskItem", attrs: { checked: false }, content: [{ type: "paragraph" }] },
        ],
      };

function replaceSpecWithParagraph(editor: Editor, pos: number, size: number) {
  const p = editor.state.schema.nodes["paragraph"];
  if (!p) return false;
  const tr = editor.state.tr.replaceWith(pos, pos + size, p.create());
  tr.setSelection(TextSelection.create(tr.doc, pos + 1));
  editor.view.dispatch(tr.scrollIntoView());
  return true;
}

export const SpecBlockNode = TipTapNode.create({
  name: "specBlock",
  group: "block",
  content: "(taskList | bulletList | orderedList | paragraph)+",
  defining: true,
  addAttributes: () => ({
    kind: {
      default: "acceptance",
      parseHTML: (el) => normalizeSpecKind(el.getAttribute("data-spec-block")),
      renderHTML: (attrs) => ({ "data-spec-block": normalizeSpecKind(attrs["kind"]) }),
    },
  }),
  parseHTML: () => [{ tag: "div[data-spec-block]" }, { tag: "section[data-spec-block]" }],
  renderHTML: ({ node, HTMLAttributes }) => [
    "div",
    mergeAttributes(HTMLAttributes, {
      class: "document-spec-block",
      "data-spec-block": normalizeSpecKind(node.attrs["kind"]),
    }),
    0,
  ],
  addKeyboardShortcuts() {
    return {
      Enter: () => {
        const { state } = this.editor;
        const { selection } = state;
        if (!selection.empty) return false;
        const { $from } = selection;
        if (
          $from.parent.type.name !== "paragraph" ||
          $from.parent.content.size !== 0 ||
          $from.depth < 2
        )
          return false;
        const specDepth = $from.depth - 1;
        const spec = $from.node(specDepth);
        if (spec.type.name !== "specBlock" || $from.index(specDepth) !== spec.childCount - 1)
          return false;
        const specPos = $from.before(specDepth);
        if (spec.childCount === 1)
          return replaceSpecWithParagraph(this.editor, specPos, spec.nodeSize);
        const p = state.schema.nodes["paragraph"];
        if (!p) return false;
        const tr = state.tr.delete($from.before($from.depth), $from.after($from.depth));
        const after = tr.mapping.map(specPos + spec.nodeSize);
        tr.insert(after, p.create());
        tr.setSelection(TextSelection.create(tr.doc, after + 1));
        this.editor.view.dispatch(tr.scrollIntoView());
        return true;
      },
      Backspace: () => {
        const { selection } = this.editor.state;
        if (!selection.empty || selection.$from.parentOffset !== 0) return false;
        const { $from } = selection;
        for (let d = $from.depth; d > 0; d--) {
          const node = $from.node(d);
          if (node.type.name !== "specBlock") continue;
          if (node.textContent.trim().length > 0) return false;
          return replaceSpecWithParagraph(this.editor, $from.before(d), node.nodeSize);
        }
        return false;
      },
    };
  },
  addNodeView() {
    return ({ node }) => {
      const dom = mkEl(
        "div",
        "document-spec-block group/spec my-3 rounded-sm border border-line-subtle bg-[color-mix(in_srgb,var(--material-card)_55%,transparent)] px-3.5 py-2.5",
      );
      const header = mkEl(
        "div",
        "document-spec-block-header mb-2 flex items-center justify-between gap-2 select-none",
      );
      header.contentEditable = "false";
      const titleGroup = mkEl("div", "flex min-w-0 items-center gap-1.5");
      const icon = document.createElement("span");
      icon.setAttribute("aria-hidden", "true");
      const title = document.createElement("span");
      titleGroup.append(icon, title);
      header.append(titleGroup);
      const contentDOM = mkEl(
        "div",
        "document-spec-block-body min-w-0 [&>:first-child]:mt-0 [&>:last-child]:mb-0 [&_ul[data-type='taskList']]:my-0 [&_ul]:my-0 [&_ol]:my-0",
      );
      dom.append(header, contentDOM);
      return makeWrapperView(node, dom, contentDOM, header, (n) => {
        const kind = normalizeSpecKind(n.attrs["kind"]);
        const isAcc = kind === "acceptance";
        dom.setAttribute("data-spec-block", kind);
        icon.className = `inline-grid size-5 flex-none place-items-center rounded-xs [&_svg]:size-3 ${isAcc ? "bg-accent text-river-deep" : "bg-metadata text-ink-muted"}`;
        icon.innerHTML = iconSvgMarkup(isAcc ? "check" : "minus-circle");
        title.className = `font-sans text-xs tracking-[0.01em] ${isAcc ? "font-semibold text-ink-soft" : "font-medium text-ink-muted"}`;
        title.textContent = t(isAcc ? "common.chatAcceptanceCriteria" : "tickets.outOfScope");
      });
    };
  },
  markdownTokenizer: createBlockTokenizer("specBlock", SPEC_BLOCK_START_RE, tokenizeSpecBlock),
  parseMarkdown(token, h) {
    const kind = normalizeSpecKind(token["kind"]);
    return h.createNode(
      "specBlock",
      { kind },
      token.tokens?.length ? h.parseChildren(token.tokens) : [defaultSpecContent(kind)],
    );
  },
  renderMarkdown(node, h) {
    const kind = normalizeSpecKind(node.attrs?.["kind"]);
    const heading = kind === "non-goal" ? "## Out of scope" : "## Acceptance criteria";
    const parts: string[] = [];
    for (const child of node.content ?? []) {
      if (child.type === "paragraph") {
        const inline = h.renderChildren(child.content ?? []).trim();
        if (inline) parts.push(kind === "non-goal" ? `- ${inline}` : `- [ ] ${inline}`);
      } else {
        const chunk = h.renderChildren([child]).replace(/\n+$/, "");
        if (chunk) parts.push(chunk);
      }
    }
    const body = parts.join("\n\n").replace(/\n+$/, "");
    return body ? `${heading}\n\n${body}` : heading;
  },
});

export function insertSpecBlock(
  editor: Editor,
  kind: SpecBlockKind,
  chain: ReturnType<Editor["chain"]>,
) {
  const nodeJSON = { type: "specBlock", attrs: { kind }, content: [defaultSpecContent(kind)] };
  const { $from } = editor.state.selection;
  const focusAt = (pos: number) =>
    editor.commands.setTextSelection(Math.min(pos + 4, editor.state.doc.content.size));
  for (let d = $from.depth; d > 0; d--) {
    if ($from.node(d).type.name === "specBlock") {
      const after = $from.after(d);
      editor.chain().focus().insertContentAt(after, nodeJSON).run();
      return focusAt(after);
    }
  }
  if (
    $from.depth === 1 &&
    $from.parent.type.name === "paragraph" &&
    $from.parent.content.size === 0
  ) {
    const from = $from.before(1);
    editor
      .chain()
      .focus()
      .insertContentAt({ from, to: $from.after(1) }, nodeJSON)
      .run();
    return focusAt(from);
  }
  const insertPos = editor.state.selection.from;
  chain.insertContent(nodeJSON).run();
  let target: number | undefined;
  editor.state.doc.nodesBetween(
    Math.max(0, insertPos - 2),
    editor.state.doc.content.size,
    (node, pos) => {
      if (target !== undefined) return false;
      if (node.type.name === "specBlock" && node.attrs["kind"] === kind && pos >= insertPos - 2) {
        target = pos;
        return false;
      }
      return true;
    },
  );
  if (target !== undefined) focusAt(target);
}
