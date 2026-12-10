import { type Editor, type MarkdownToken, mergeAttributes, Node as TipTapNode } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import { t } from "../../app/i18n/client";
import {
  matchBalancedDetails,
  matchSpecBlockMarkdown,
  SPEC_BLOCK_START_RE,
  type SpecBlockKind,
} from "./markdown";

type CalloutKind = "note" | "tip" | "warning";
const CALLOUT_KINDS: readonly CalloutKind[] = ["note", "tip", "warning"];

function normalizeCalloutKind(value: unknown): CalloutKind {
  const lower = typeof value === "string" ? value.toLowerCase() : "";
  return lower === "tip" || lower === "warning" ? lower : "note";
}

function calloutKindLabel(kind: CalloutKind): string {
  switch (kind) {
    case "tip":
      return t("tickets.editorCalloutTip");
    case "warning":
      return t("tickets.editorCalloutWarning");
    default:
      return t("tickets.editorCalloutNote");
  }
}

export const CalloutNode = TipTapNode.create({
  name: "callout",
  group: "block",
  content: "block+",
  defining: true,
  addAttributes() {
    return {
      kind: {
        default: "note",
        parseHTML: (element) => normalizeCalloutKind(element.getAttribute("data-callout")),
        renderHTML: (attributes) => ({ "data-callout": normalizeCalloutKind(attributes["kind"]) }),
      },
    };
  },
  parseHTML() {
    return [{ tag: "div[data-callout]" }];
  },
  renderHTML({ node, HTMLAttributes }) {
    return [
      "div",
      mergeAttributes(HTMLAttributes, {
        class: "document-callout",
        "data-callout": normalizeCalloutKind(node.attrs["kind"]),
      }),
      0,
    ];
  },
  addNodeView() {
    return ({ node, editor, getPos }) => {
      let currentNode = node;
      let currentKind = normalizeCalloutKind(currentNode.attrs["kind"]);
      const dom = document.createElement("div");
      dom.className = "document-callout";

      const badge = document.createElement("button");
      badge.type = "button";
      badge.className = "document-callout-badge";
      badge.contentEditable = "false";
      badge.title = "Click to change callout tone";
      const syncCallout = () => {
        currentKind = normalizeCalloutKind(currentNode.attrs["kind"]);
        const label = calloutKindLabel(currentKind);
        dom.setAttribute("data-callout", currentKind);
        badge.textContent = label;
        badge.setAttribute("aria-label", `${label} — Click to change callout tone`);
      };
      syncCallout();
      badge.addEventListener("click", (event) => {
        event.preventDefault();
        if (!editor.isEditable) return;
        const pos = typeof getPos === "function" ? getPos() : undefined;
        if (typeof pos !== "number") return;
        const nextKind =
          CALLOUT_KINDS[(CALLOUT_KINDS.indexOf(currentKind) + 1) % CALLOUT_KINDS.length] ?? "note";
        editor.view.dispatch(
          editor.state.tr.setNodeMarkup(pos, undefined, { ...currentNode.attrs, kind: nextKind }),
        );
      });

      const contentDOM = document.createElement("div");
      contentDOM.className = "document-callout-body";
      dom.append(badge, contentDOM);

      return {
        dom,
        contentDOM,
        update(next) {
          if (next.type !== currentNode.type) return false;
          currentNode = next;
          syncCallout();
          return true;
        },
        stopEvent(event) {
          return event.target instanceof globalThis.Node && badge.contains(event.target);
        },
      };
    };
  },
  markdownTokenizer: {
    name: "callout",
    level: "block",
    start: (src) => src.search(/^>[ \t]*\[!(?:NOTE|TIP|WARNING)\]/im),
    tokenize(src, _tokens, lexer) {
      const match =
        /^(?:>[ \t]*\[!(NOTE|TIP|WARNING)\][ \t]*(?:\n|$))((?:>[ \t]?.*(?:\n|$))*)/i.exec(src);
      if (!match) return undefined;
      const kind = normalizeCalloutKind(match[1]);
      const body = (match[2] ?? "").replace(/^>[ \t]?/gm, "").trimEnd();
      const tokens = body ? lexer.blockTokens(body) : [];
      return { type: "callout", raw: match[0], kind, tokens };
    },
  },
  parseMarkdown(token, helpers) {
    const kind = normalizeCalloutKind(token["kind"]);
    const content = token.tokens?.length
      ? helpers.parseChildren(token.tokens)
      : [helpers.createNode("paragraph")];
    return helpers.createNode("callout", { kind }, content);
  },
  renderMarkdown(node, helpers) {
    const kind = normalizeCalloutKind(node.attrs?.["kind"]).toUpperCase();
    const inner = helpers.renderChildren(node.content ?? [], "\n\n").trimEnd();
    if (!inner) return `> [!${kind}]`;
    const quoted = inner
      .split("\n")
      .map((line) => (line.length > 0 ? `> ${line}` : ">"))
      .join("\n");
    return `> [!${kind}]\n${quoted}`;
  },
});

export const ToggleSummaryNode = TipTapNode.create({
  name: "toggleSummary",
  content: "inline*",
  defining: true,
  isolating: true,
  parseHTML() {
    return [{ tag: "summary" }];
  },
  renderHTML({ HTMLAttributes }) {
    return [
      "summary",
      mergeAttributes(HTMLAttributes, {
        class: "document-toggle-summary",
        "data-placeholder": t("tickets.editorTogglePlaceholder"),
      }),
      0,
    ];
  },
  addKeyboardShortcuts() {
    return {
      Enter: () => {
        const { $from } = this.editor.state.selection;
        if ($from.parent.type.name !== "toggleSummary") return false;
        const afterSummary = $from.after($from.depth);
        const target = Math.min(afterSummary + 1, this.editor.state.doc.content.size);
        return this.editor.commands.setTextSelection(target);
      },
    };
  },
});

export const ToggleNode = TipTapNode.create({
  name: "toggle",
  group: "block",
  content: "toggleSummary block+",
  defining: true,
  addAttributes() {
    return {
      open: {
        default: true,
        parseHTML: (element) => element.hasAttribute("open"),
        renderHTML: (attributes) => (attributes["open"] ? { open: "" } : {}),
      },
    };
  },
  parseHTML() {
    return [{ tag: "details" }];
  },
  renderHTML({ node, HTMLAttributes }) {
    return [
      "details",
      mergeAttributes(HTMLAttributes, {
        class: "document-toggle",
        ...(node.attrs["open"] ? { open: "" } : {}),
      }),
      0,
    ];
  },
  addNodeView() {
    return ({ node, editor, getPos }) => {
      let currentNode = node;
      let isOpen = Boolean(currentNode.attrs["open"]);
      const dom = document.createElement("div");
      dom.className = "document-toggle";
      dom.setAttribute("data-open", isOpen ? "true" : "false");

      const trigger = document.createElement("button");
      trigger.type = "button";
      trigger.className = "document-toggle-trigger";
      trigger.contentEditable = "false";
      trigger.setAttribute("aria-label", t("tickets.editorToggleExpandAria"));
      trigger.setAttribute("aria-expanded", isOpen ? "true" : "false");
      trigger.innerHTML =
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 7 6 5-6 5V7Z"/></svg>';
      const syncOpen = (nextOpen: boolean) => {
        isOpen = nextOpen;
        dom.setAttribute("data-open", isOpen ? "true" : "false");
        trigger.setAttribute("aria-expanded", isOpen ? "true" : "false");
      };
      trigger.addEventListener("click", (event) => {
        event.preventDefault();
        const nextOpen = !isOpen;
        if (editor.isEditable) {
          const pos = typeof getPos === "function" ? getPos() : undefined;
          if (typeof pos === "number") {
            editor.view.dispatch(
              editor.state.tr.setNodeMarkup(pos, undefined, {
                ...currentNode.attrs,
                open: nextOpen,
              }),
            );
            return;
          }
        }
        syncOpen(nextOpen);
      });

      const contentDOM = document.createElement("div");
      contentDOM.className = "document-toggle-inner";
      dom.append(trigger, contentDOM);

      return {
        dom,
        contentDOM,
        update(next) {
          if (next.type !== currentNode.type) return false;
          currentNode = next;
          syncOpen(Boolean(currentNode.attrs["open"]));
          return true;
        },
        stopEvent(event) {
          return event.target instanceof globalThis.Node && trigger.contains(event.target);
        },
      };
    };
  },
  markdownTokenizer: {
    name: "toggle",
    level: "block",
    start: (src) => src.search(/^<details(?:\s+open)?>/im),
    tokenize(src, _tokens, lexer) {
      const match = matchBalancedDetails(src);
      if (!match) return undefined;
      const summaryTokens = match.summaryText ? lexer.inlineTokens(match.summaryText) : [];
      const bodyTokens = match.bodyText ? lexer.blockTokens(match.bodyText) : [];
      return {
        type: "toggle",
        raw: match.raw,
        open: match.open,
        summaryTokens,
        tokens: bodyTokens,
      };
    },
  },
  parseMarkdown(token, helpers) {
    const open = Boolean(token["open"]);
    const summaryTokens = (token["summaryTokens"] as MarkdownToken[] | undefined) ?? [];
    const summaryContent = summaryTokens.length ? helpers.parseInline(summaryTokens) : [];
    const summaryNode = helpers.createNode("toggleSummary", undefined, summaryContent);
    const bodyContent = token.tokens?.length
      ? helpers.parseChildren(token.tokens)
      : [helpers.createNode("paragraph")];
    return helpers.createNode("toggle", { open }, [summaryNode, ...bodyContent]);
  },
  renderMarkdown(node, helpers) {
    const children = node.content ?? [];
    const [summaryNode, ...bodyNodes] = children;
    const summary = summaryNode ? helpers.renderChildren(summaryNode.content ?? []).trim() : "";
    const body = bodyNodes.length ? helpers.renderChildren(bodyNodes, "\n\n").trimEnd() : "";
    const openTag = node.attrs?.["open"] ? "<details open>" : "<details>";
    return body
      ? `${openTag}\n<summary>${summary}</summary>\n\n${body}\n</details>`
      : `${openTag}\n<summary>${summary}</summary>\n</details>`;
  },
});

function normalizeSpecBlockKind(value: unknown): SpecBlockKind {
  const lower = typeof value === "string" ? value.toLowerCase() : "";
  return lower === "non-goal" || lower === "out-of-scope" ? "non-goal" : "acceptance";
}

function specBlockLabel(kind: SpecBlockKind): string {
  return kind === "non-goal" ? t("tickets.outOfScope") : t("tickets.acceptanceCriteria");
}

function defaultSpecBlockContent(kind: SpecBlockKind) {
  return kind === "non-goal"
    ? {
        type: "bulletList",
        content: [{ type: "listItem", content: [{ type: "paragraph" }] }],
      }
    : {
        type: "taskList",
        content: [
          {
            type: "taskItem",
            attrs: { checked: false },
            content: [{ type: "paragraph" }],
          },
        ],
      };
}

export const SpecBlockNode = TipTapNode.create({
  name: "specBlock",
  group: "block",
  content: "(taskList | bulletList | orderedList | paragraph)+",
  defining: true,
  addAttributes() {
    return {
      kind: {
        default: "acceptance",
        parseHTML: (element) => normalizeSpecBlockKind(element.getAttribute("data-spec-block")),
        renderHTML: (attributes) => ({
          "data-spec-block": normalizeSpecBlockKind(attributes["kind"]),
        }),
      },
    };
  },
  parseHTML() {
    return [{ tag: "div[data-spec-block]" }, { tag: "section[data-spec-block]" }];
  },
  renderHTML({ node, HTMLAttributes }) {
    return [
      "div",
      mergeAttributes(HTMLAttributes, {
        class: "document-spec-block",
        "data-spec-block": normalizeSpecBlockKind(node.attrs["kind"]),
      }),
      0,
    ];
  },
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
        ) {
          return false;
        }
        const specDepth = $from.depth - 1;
        const specNode = $from.node(specDepth);
        if (specNode.type.name !== "specBlock") return false;
        if ($from.index(specDepth) !== specNode.childCount - 1) return false;

        const specPos = $from.before(specDepth);
        const paragraphType = state.schema.nodes["paragraph"];
        if (!paragraphType) return false;
        const tr = state.tr;
        if (specNode.childCount === 1) {
          tr.replaceWith(specPos, specPos + specNode.nodeSize, paragraphType.create());
          tr.setSelection(TextSelection.create(tr.doc, specPos + 1));
        } else {
          const paraPos = $from.before($from.depth);
          const paraEnd = $from.after($from.depth);
          tr.delete(paraPos, paraEnd);
          const afterSpec = tr.mapping.map(specPos + specNode.nodeSize);
          tr.insert(afterSpec, paragraphType.create());
          tr.setSelection(TextSelection.create(tr.doc, afterSpec + 1));
        }
        this.editor.view.dispatch(tr.scrollIntoView());
        return true;
      },
      Backspace: () => {
        const { state } = this.editor;
        const { selection } = state;
        if (!selection.empty) return false;
        const { $from } = selection;
        if ($from.parentOffset !== 0) return false;
        for (let depth = $from.depth; depth > 0; depth--) {
          const node = $from.node(depth);
          if (node.type.name !== "specBlock") continue;
          if (node.textContent.trim().length > 0) return false;
          const pos = $from.before(depth);
          const paragraphType = state.schema.nodes["paragraph"];
          if (!paragraphType) return false;
          const tr = state.tr.replaceWith(pos, pos + node.nodeSize, paragraphType.create());
          tr.setSelection(TextSelection.create(tr.doc, pos + 1));
          this.editor.view.dispatch(tr.scrollIntoView());
          return true;
        }
        return false;
      },
    };
  },
  addNodeView() {
    return ({ node, editor, getPos }) => {
      let currentNode = node;
      let currentKind = normalizeSpecBlockKind(currentNode.attrs["kind"]);

      const dom = document.createElement("div");
      dom.className =
        "document-spec-block group/spec my-3 rounded-sm border border-line-subtle bg-[color-mix(in_srgb,var(--material-card)_55%,transparent)] px-3.5 py-2.5";

      const header = document.createElement("div");
      header.className =
        "document-spec-block-header mb-2 flex items-center justify-between gap-2 select-none";
      header.contentEditable = "false";

      const titleGroup = document.createElement("div");
      titleGroup.className = "flex min-w-0 items-center gap-1.5";

      const icon = document.createElement("span");
      icon.setAttribute("aria-hidden", "true");

      const title = document.createElement("span");

      titleGroup.append(icon, title);

      const remove = document.createElement("button");
      remove.type = "button";
      remove.className =
        "document-spec-block-remove hidden size-5 flex-none cursor-pointer place-items-center rounded-xs border-0 bg-transparent p-0 text-ink-faint opacity-0 transition-opacity duration-[var(--duration-fast)] hover:bg-accent hover:text-ink group-hover/spec:opacity-100 focus-visible:opacity-100 in-[.inline-editor-surface]:inline-grid";
      remove.contentEditable = "false";
      remove.innerHTML =
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="size-3.5" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>';

      const syncKind = () => {
        currentKind = normalizeSpecBlockKind(currentNode.attrs["kind"]);
        const isAcceptance = currentKind === "acceptance";
        dom.setAttribute("data-spec-block", currentKind);
        icon.className = isAcceptance
          ? "inline-grid size-5 flex-none place-items-center rounded-xs bg-accent text-river-deep [&_svg]:size-3"
          : "inline-grid size-5 flex-none place-items-center rounded-xs bg-metadata text-ink-muted [&_svg]:size-3";
        icon.innerHTML = isAcceptance
          ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>'
          : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M8 12h8"/></svg>';
        title.className = isAcceptance
          ? "font-sans text-xs font-semibold tracking-[0.01em] text-ink-soft"
          : "font-sans text-xs font-medium tracking-[0.01em] text-ink-muted";
        const label = specBlockLabel(currentKind);
        title.textContent = label;
        const removeLabel = t("tickets.editorSpecBlockRemoveAria", { label });
        remove.title = removeLabel;
        remove.setAttribute("aria-label", removeLabel);
      };
      syncKind();

      remove.addEventListener("click", (event) => {
        event.preventDefault();
        if (!editor.isEditable) return;
        const pos = typeof getPos === "function" ? getPos() : undefined;
        if (typeof pos !== "number") return;
        editor.view.dispatch(editor.state.tr.delete(pos, pos + currentNode.nodeSize));
        editor.view.focus();
      });

      header.append(titleGroup, remove);

      const contentDOM = document.createElement("div");
      contentDOM.className =
        "document-spec-block-body min-w-0 [&>:first-child]:mt-0 [&>:last-child]:mb-0 [&_ul[data-type='taskList']]:my-0 [&_ul]:my-0 [&_ol]:my-0";

      dom.append(header, contentDOM);

      return {
        dom,
        contentDOM,
        update(next) {
          if (next.type !== currentNode.type) return false;
          currentNode = next;
          syncKind();
          return true;
        },
        stopEvent(event) {
          return event.target instanceof globalThis.Node && header.contains(event.target);
        },
      };
    };
  },
  markdownTokenizer: {
    name: "specBlock",
    level: "block",
    start: (src) => src.search(SPEC_BLOCK_START_RE),
    tokenize(src, _tokens, lexer) {
      const match = matchSpecBlockMarkdown(src);
      if (!match) return undefined;
      const tokens = match.body ? lexer.blockTokens(match.body) : [];
      return { type: "specBlock", raw: match.raw, kind: match.kind, tokens };
    },
  },
  parseMarkdown(token, helpers) {
    const kind = normalizeSpecBlockKind(token["kind"]);
    const content = token.tokens?.length
      ? helpers.parseChildren(token.tokens)
      : [defaultSpecBlockContent(kind)];
    return helpers.createNode("specBlock", { kind }, content);
  },
  renderMarkdown(node, helpers) {
    const kind = normalizeSpecBlockKind(node.attrs?.["kind"]);
    const heading = kind === "non-goal" ? "## Out of scope" : "## Acceptance criteria";
    const children = node.content ?? [];
    const parts: string[] = [];
    for (const child of children) {
      if (child.type === "paragraph") {
        const inline = helpers.renderChildren(child.content ?? []).trim();
        if (inline) {
          parts.push(kind === "non-goal" ? `- ${inline}` : `- [ ] ${inline}`);
        }
      } else {
        const chunk = helpers.renderChildren([child]).replace(/\n+$/, "");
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
  const nodeJSON = {
    type: "specBlock",
    attrs: { kind },
    content: [defaultSpecBlockContent(kind)],
  };
  const { $from } = editor.state.selection;
  for (let depth = $from.depth; depth > 0; depth--) {
    if ($from.node(depth).type.name === "specBlock") {
      const afterPos = $from.after(depth);
      editor.chain().focus().insertContentAt(afterPos, nodeJSON).run();
      editor.commands.setTextSelection(Math.min(afterPos + 4, editor.state.doc.content.size));
      return;
    }
  }
  if (
    $from.depth === 1 &&
    $from.parent.type.name === "paragraph" &&
    $from.parent.content.size === 0
  ) {
    const from = $from.before(1);
    const to = $from.after(1);
    editor.chain().focus().insertContentAt({ from, to }, nodeJSON).run();
    editor.commands.setTextSelection(Math.min(from + 4, editor.state.doc.content.size));
    return;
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
        target = Math.min(pos + 4, editor.state.doc.content.size);
        return false;
      }
      return true;
    },
  );
  if (target !== undefined) {
    editor.commands.setTextSelection(target);
  }
}
