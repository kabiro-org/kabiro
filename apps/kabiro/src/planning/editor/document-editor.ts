import { Editor, Extension } from "@tiptap/core";
import { CodeBlockLowlight } from "@tiptap/extension-code-block-lowlight";
import { Image } from "@tiptap/extension-image";
import { TableKit } from "@tiptap/extension-table";
import { TaskItem } from "@tiptap/extension-task-item";
import { TaskList } from "@tiptap/extension-task-list";
import { Markdown } from "@tiptap/markdown";
import type { Node as DocumentNode } from "@tiptap/pm/model";
import type { SelectionBookmark, Transaction } from "@tiptap/pm/state";
import { Plugin, PluginKey, TextSelection } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { StarterKit } from "@tiptap/starter-kit";
import { t } from "../../app/i18n/client";
import {
  CalloutNode,
  insertSpecBlock,
  SpecBlockNode,
  ToggleNode,
  ToggleSummaryNode,
} from "./document-editor-blocks";
import {
  type DocumentActiveMarks,
  type DocumentBlockState,
  type DocumentEditor,
  type DocumentFormat,
  documentSlash,
} from "./document-model";
import { codeBlockHighlighter } from "./markdown";

const emptyParagraphHintKey = new PluginKey<boolean>("emptyParagraphHint");
const ATTACHMENT_SRC_RE = /^\/api\/attachments\/[a-f0-9-]{36}$/i;

function emptyParagraphHintExtension(getHint: () => string) {
  const setFocused = (view: Editor["view"], focused: boolean) => {
    view.dispatch(
      view.state.tr
        .setMeta(emptyParagraphHintKey, focused)
        .setMeta("addToHistory", false)
        .setMeta("preventUpdate", true),
    );
    return false;
  };
  return Extension.create({
    name: "emptyParagraphHint",
    addProseMirrorPlugins() {
      return [
        new Plugin<boolean>({
          key: emptyParagraphHintKey,
          state: {
            init: () => false,
            apply: (tr, focused) => {
              const meta = tr.getMeta(emptyParagraphHintKey);
              return typeof meta === "boolean" ? meta : focused;
            },
          },
          props: {
            handleDOMEvents: {
              focus: (view) => setFocused(view, true),
              blur: (view) => setFocused(view, false),
            },
            decorations: (state) => {
              if (!emptyParagraphHintKey.getState(state) || !this.editor.isEditable)
                return DecorationSet.empty;
              const hint = getHint();
              const { selection } = state;
              if (!hint || !selection.empty) return DecorationSet.empty;
              const { $from } = selection;
              const node = $from.parent;
              if (
                node.type.name !== "paragraph" ||
                node.content.size !== 0 ||
                (state.doc.childCount === 1 && $from.depth === 1)
              )
                return DecorationSet.empty;
              const pos = $from.before($from.depth);
              return DecorationSet.create(state.doc, [
                Decoration.node(pos, pos + node.nodeSize, {
                  class: "is-empty-focused",
                  "data-empty-hint": hint,
                }),
              ]);
            },
          },
        }),
      ];
    },
  });
}

// Retain positions within an exact unchanged text block; duplicated blocks keep mapped fallback.
export function preserveDocumentSelection(transaction: Transaction, selection: TextSelection) {
  const retain = (position: typeof selection.$anchor) => {
    const matches: number[] = [];
    transaction.doc.descendants((node: DocumentNode, offset: number) => {
      if (node.isTextblock && node.eq(position.parent))
        matches.push(offset + 1 + position.parentOffset);
    });
    return matches.length === 1 ? matches[0] : transaction.mapping.map(position.pos);
  };
  const anchor = retain(selection.$anchor);
  const head = retain(selection.$head);
  if (anchor !== undefined && head !== undefined)
    transaction.setSelection(TextSelection.create(transaction.doc, anchor, head));
  return transaction;
}

export function documentExtensions(options?: { emptyLineHint?: (() => string) | undefined }) {
  return [
    StarterKit.configure({ link: { openOnClick: false }, codeBlock: false }),
    CodeBlockLowlight.configure({ lowlight: codeBlockHighlighter, defaultLanguage: "plaintext" }),
    Markdown,
    CalloutNode,
    ToggleSummaryNode,
    ToggleNode,
    SpecBlockNode,
    Image.extend({
      addNodeView() {
        return ({ node }) => {
          const dom = document.createElement("figure");
          dom.className = "document-attachment";
          const img = Object.assign(document.createElement("img"), {
            className: "document-attachment-image",
            loading: "lazy",
          });
          const open = Object.assign(document.createElement("a"), {
            className: "attachment-image-action",
            target: "_blank",
            rel: "noopener noreferrer",
            textContent: "Open image",
          });
          const update = (attrs: Record<string, unknown>) => {
            const src = String(attrs["src"] ?? "");
            if (!ATTACHMENT_SRC_RE.test(src)) return false;
            img.src = `${src}/previews/0`;
            img.alt = String(attrs["alt"] ?? "");
            open.href = src;
            open.setAttribute("aria-label", `Open image ${img.alt} in new tab`);
            return true;
          };
          update(node.attrs);
          dom.append(img, open);
          return {
            dom,
            update: (next) => next.type === node.type && update(next.attrs),
            stopEvent: (e) => e.target instanceof Node && open.contains(e.target),
          };
        };
      },
      parseHTML: () => [
        {
          tag: "img[src]",
          getAttrs: (el) => (ATTACHMENT_SRC_RE.test(el.getAttribute("src") ?? "") ? null : false),
        },
      ],
    }).configure({
      allowBase64: false,
      HTMLAttributes: { class: "document-attachment-image", loading: "lazy" },
    }),
    TableKit.configure({ table: { resizable: true } }),
    TaskList,
    TaskItem.configure({ nested: true }),
    emptyParagraphHintExtension(options?.emptyLineHint ?? (() => t("tickets.editorEmptyLineHint"))),
  ];
}

export function insertDocumentText(
  editor: Editor,
  text: string,
  target?: { from: number; to: number },
): boolean {
  const clean = text.trim();
  if (!editor.isEditable || !clean) return false;
  return editor.commands.command(({ state, tr, dispatch }) => {
    const maxPos = state.doc.content.size;
    const rawFrom = target?.from ?? state.selection.from;
    const rawTo = target?.to ?? state.selection.to;
    const start = Math.max(0, Math.min(Math.min(rawFrom, rawTo), maxPos));
    const end = Math.max(0, Math.min(Math.max(rawFrom, rawTo), maxPos));
    const $s = state.doc.resolve(start);
    const $e = state.doc.resolve(end);
    const before = $s.parent.isTextblock
      ? $s.parent.textBetween(Math.max(0, $s.parentOffset - 1), $s.parentOffset)
      : "";
    const after = $e.parent.isTextblock
      ? $e.parent.textBetween(
          $e.parentOffset,
          Math.min($e.parent.content.size, $e.parentOffset + 1),
        )
      : "";
    const lead = before.length > 0 && !/[\s\n]$/.test(before) ? " " : "";
    const trail = after.length > 0 && !/^[\s\n.,!?;:]/.test(after) ? " " : "";
    if (dispatch) {
      tr.insertText(`${lead}${clean}${trail}`, start, end);
      dispatch(tr.scrollIntoView());
    }
    return true;
  });
}

const ACTIVE_BLOCKS: ReadonlyArray<
  readonly [
    name: string,
    attrs: Record<string, unknown> | undefined,
    block: DocumentActiveMarks["block"],
  ]
> = [
  ["heading", { level: 1 }, "heading-1"],
  ["heading", { level: 2 }, "heading-2"],
  ["heading", { level: 3 }, "heading-3"],
  ["specBlock", { kind: "acceptance" }, "acceptance"],
  ["specBlock", { kind: "non-goal" }, "non-goal"],
  ["taskList", undefined, "checklist"],
  ["bulletList", undefined, "bullet-list"],
  ["orderedList", undefined, "numbered-list"],
  ["callout", undefined, "callout"],
  ["toggle", undefined, "toggle"],
  ["blockquote", undefined, "quote"],
  ["codeBlock", undefined, "code-block"],
];

export function readDocumentActiveMarks(editor: Editor): DocumentActiveMarks {
  const block =
    ACTIVE_BLOCKS.find(([name, attrs]) =>
      attrs ? editor.isActive(name, attrs) : editor.isActive(name),
    )?.[2] ?? "paragraph";
  const href = editor.isActive("link") ? editor.getAttributes("link")["href"] : undefined;
  return {
    block,
    bold: editor.isActive("bold"),
    italic: editor.isActive("italic"),
    strike: editor.isActive("strike"),
    code: editor.isActive("code"),
    linkHref: typeof href === "string" && href.length > 0 ? href : null,
  };
}

function readVisibleDomTextSelection(
  view: Editor["view"],
  composing = false,
): TextSelection | undefined {
  if (composing || view.composing || !(view.state.selection instanceof TextSelection))
    return undefined;
  const sel = view.dom.ownerDocument.getSelection();
  if (
    !sel?.anchorNode ||
    !sel.focusNode ||
    !view.dom.contains(sel.anchorNode) ||
    !view.dom.contains(sel.focusNode)
  )
    return undefined;
  return TextSelection.create(
    view.state.doc,
    view.posAtDOM(sel.anchorNode, sel.anchorOffset),
    view.posAtDOM(sel.focusNode, sel.focusOffset),
  );
}

function resolveDomRange(editor: Editor, range: Range): { from: number; to: number } | undefined {
  if (
    !editor.view.dom.contains(range.startContainer) ||
    !editor.view.dom.contains(range.endContainer)
  )
    return undefined;
  return {
    from: editor.view.posAtDOM(range.startContainer, range.startOffset),
    to: editor.view.posAtDOM(range.endContainer, range.endOffset),
  };
}

export function createDocumentEditor(input: {
  host: HTMLElement;
  value: string;
  editable: boolean;
  label: string;
  className: string;
  placeholder?: string;
  emptyLineHint?: (() => string) | undefined;
  field: string;
  onFocus(element: HTMLElement): void;
  onInput(value: string, element: HTMLElement): void;
  onSelection(element: HTMLElement): void;
  onKeyDown(event: KeyboardEvent, element: HTMLElement): void;
  onBlock?(state: DocumentBlockState | undefined): void;
  onChooseAttachment?(imagesOnly: boolean): void;
}): DocumentEditor {
  let disposed = false;
  let publishedValue = input.value;
  let selectingWithPointer = false;
  const pendingAttachments = new Set<{ bookmark: SelectionBookmark }>();
  const DOC_POINTER_END = ["pointerup", "pointercancel", "mouseup"] as const;
  const togglePointerListeners = (add: boolean) => {
    const m = add ? "addEventListener" : "removeEventListener";
    for (const ev of DOC_POINTER_END) document[m](ev, finishPointerSelection);
    window[m]("blur", finishPointerSelection);
  };
  const finishPointerSelection = () => {
    if (!selectingWithPointer) return;
    selectingWithPointer = false;
    togglePointerListeners(false);
    queueMicrotask(() => !disposed && input.onSelection(editor.view.dom));
  };
  const startPointerSelection = () => {
    if (selectingWithPointer) return false;
    selectingWithPointer = true;
    togglePointerListeners(true);
    return false;
  };

  const editor: Editor = new Editor({
    element: input.host,
    content: input.value,
    contentType: "markdown",
    extensions: documentExtensions({ emptyLineHint: input.emptyLineHint }),
    editable: input.editable,
    injectCSS: false,
    editorProps: {
      attributes: {
        class: input.className,
        role: "textbox",
        tabindex: "0",
        "aria-label": input.label,
        "aria-multiline": "true",
        "aria-readonly": input.editable ? "false" : "true",
        "data-field": input.field,
        "data-placeholder": input.placeholder ?? "",
      },
      // "- " at the start of a later list item nests a list.
      handleTextInput: (view, from, to, text): boolean => {
        if (text !== " " || from !== to) return false;
        const { $from } = view.state.selection;
        if (
          $from.parentOffset !== 1 ||
          $from.parent.type.name !== "paragraph" ||
          ($from.parent.textContent !== "-" && $from.parent.textContent !== "*") ||
          $from.node($from.depth - 1).type.name !== "listItem"
        )
          return false;
        return editor
          .chain()
          .deleteRange({ from: from - 1, to: from })
          .sinkListItem("listItem")
          .run();
      },
      handleDOMEvents: {
        pointerdown: startPointerSelection,
        mousedown: startPointerSelection,
        keydown: (view, event) => {
          const visible = readVisibleDomTextSelection(view, event.isComposing);
          if (
            visible &&
            (visible.anchor !== view.state.selection.anchor ||
              visible.head !== view.state.selection.head)
          )
            view.dispatch(view.state.tr.setSelection(visible));
          input.onKeyDown(event, editor.view.dom);
          return event.defaultPrevented;
        },
      },
    },
    onFocus: () => input.onFocus(editor.view.dom),
    onUpdate: () => {
      editor.view.dom.setAttribute("data-empty", String(editor.isEmpty));
      publishedValue = editor.getMarkdown();
      input.onInput(publishedValue, editor.view.dom);
      notifyBlock();
    },
    onSelectionUpdate: () => {
      if (!selectingWithPointer) input.onSelection(editor.view.dom);
      notifyBlock();
    },
    onTransaction: ({ transaction }) => {
      for (const pending of pendingAttachments)
        pending.bookmark = pending.bookmark.map(transaction.mapping);
    },
  });

  editor.view.dispatch(
    editor.state.tr.setMeta("preventUpdate", true).setMeta("addToHistory", false),
  );
  const markTableScroll = () => {
    for (const w of input.host.querySelectorAll<HTMLElement>(".tableWrapper")) {
      if (w.hasAttribute("tabindex")) continue;
      w.setAttribute("tabindex", "0");
      w.setAttribute("role", "group");
      w.setAttribute("aria-label", t("tickets.blockTable"));
    }
  };
  const tableObserver = new MutationObserver(markTableScroll);
  tableObserver.observe(input.host, { childList: true, subtree: true });
  markTableScroll();

  function notifyBlock() {
    const { $from } = editor.state.selection;
    for (let d = $from.depth; d > 0; d--) {
      const node = $from.node(d);
      if (node.type.name !== "table" && node.type.name !== "codeBlock") continue;
      const element = editor.view.nodeDOM($from.before(d));
      if (!(element instanceof HTMLElement)) break;
      input.onBlock?.(
        node.type.name === "table"
          ? { kind: "table", element }
          : {
              kind: "code",
              element,
              text: node.textContent,
              language: node.attrs["language"] ?? "plaintext",
            },
      );
      return;
    }
    input.onBlock?.(undefined);
  }
  editor.view.dom.setAttribute("data-empty", String(editor.isEmpty));

  function selectedChain(range?: Range) {
    const chain = editor.chain();
    if (range) {
      const target = resolveDomRange(editor, range);
      if (!target) return;
      chain.setTextSelection(target);
    }
    return chain.focus(undefined, { scrollIntoView: !range });
  }
  type FormatChain = NonNullable<ReturnType<typeof selectedChain>>;
  const formatHandlers: Record<DocumentFormat, (c: FormatChain) => void> = {
    paragraph: (c) => void c.setParagraph().run(),
    "heading-1": (c) => void c.toggleHeading({ level: 1 }).run(),
    "heading-2": (c) => void c.toggleHeading({ level: 2 }).run(),
    heading: (c) => void c.toggleHeading({ level: 2 }).run(),
    "heading-3": (c) => void c.toggleHeading({ level: 3 }).run(),
    bold: (c) => void c.toggleBold().run(),
    italic: (c) => void c.toggleItalic().run(),
    strike: (c) => void c.toggleStrike().run(),
    code: (c) => void c.toggleCode().run(),
    "bullet-list": (c) => void c.toggleBulletList().run(),
    "numbered-list": (c) => void c.toggleOrderedList().run(),
    checklist: (c) => void c.toggleTaskList().run(),
    quote: (c) => void c.toggleBlockquote().run(),
    callout: (c) => {
      if (editor.isActive("callout")) c.lift("callout").run();
      else if (!c.wrapIn("callout", { kind: "note" }).run())
        editor
          .chain()
          .focus()
          .insertContent({
            type: "callout",
            attrs: { kind: "note" },
            content: [{ type: "paragraph" }],
          })
          .run();
    },
    toggle: (c) => {
      const pos = editor.state.selection.from;
      c.insertContent({
        type: "toggle",
        attrs: { open: true },
        content: [{ type: "toggleSummary" }, { type: "paragraph" }],
      }).run();
      editor.commands.setTextSelection(Math.min(pos + 1, editor.state.doc.content.size));
    },
    "code-block": (c) => void c.toggleCodeBlock().run(),
    table: (c) => void c.insertTable({ rows: 3, cols: 2, withHeaderRow: true }).run(),
    divider: (c) => void c.setHorizontalRule().run(),
    acceptance: (c) => insertSpecBlock(editor, "acceptance", c),
    "non-goal": (c) => insertSpecBlock(editor, "non-goal", c),
    image: () => input.onChooseAttachment?.(true),
    file: () => input.onChooseAttachment?.(false),
  };
  const slash = () => {
    const { from, to } = editor.state.selection;
    return from === to
      ? documentSlash(editor.state.doc.textBetween(Math.max(0, from - 42), from, "\n"))
      : undefined;
  };

  return {
    element: editor.view.dom,
    focused: () => editor.isFocused,
    value: (value) => {
      if (value === publishedValue) return;
      publishedValue = value;
      if (editor.getMarkdown() === value) return;
      const next = editor.schema.nodeFromJSON(editor.storage.markdown.manager.parse(value));
      const cur = editor.state.doc.content;
      const start = cur.findDiffStart(next.content);
      const end = start !== null ? cur.findDiffEnd(next.content) : null;
      if (start !== null && end) {
        const sel = readVisibleDomTextSelection(editor.view) ?? editor.state.selection;
        const pad = Math.max(0, start - Math.min(end.a, end.b));
        const tr = editor.state.tr.replace(start, end.a + pad, next.slice(start, end.b + pad));
        if (sel instanceof TextSelection) preserveDocumentSelection(tr, sel);
        editor.view.dispatch(tr.setMeta("addToHistory", false).setMeta("preventUpdate", true));
      }
      editor.view.dom.setAttribute("data-empty", String(editor.isEmpty));
    },
    editable: (value) => {
      editor.setEditable(value, false);
      editor.view.dom.setAttribute("aria-readonly", value ? "false" : "true");
      editor.view.dom.classList.toggle("inline-editor-surface", value);
    },
    activeMarks: () => readDocumentActiveMarks(editor),
    format: (command, selection) => {
      const chain = selectedChain(selection);
      if (chain) formatHandlers[command](chain);
    },
    prepareAttachment: () => {
      const pending = { bookmark: editor.state.selection.getBookmark() };
      pendingAttachments.add(pending);
      return (markdown) => {
        if (!markdown) return void pendingAttachments.delete(pending);
        if (disposed) return;
        const sel = pending.bookmark.resolve(editor.state.doc);
        const content = editor.storage.markdown.manager.parse(markdown);
        editor
          .chain()
          .focus()
          .setTextSelection({ from: sel.to, to: sel.to })
          .insertContent(content.content ?? [])
          .run();
        pending.bookmark = editor.state.selection.getBookmark();
      };
    },
    table: (cmd) => {
      editor.chain()[cmd]().run();
      editor.view.focus();
    },
    language: (language) => {
      editor.commands.updateAttributes("codeBlock", { language });
      editor.view.focus();
    },
    link: (href, sel) => {
      const clean = href.trim();
      if (!clean) selectedChain(sel)?.extendMarkRange("link").unsetLink().run();
      else selectedChain(sel)?.setLink({ href: clean }).run();
    },
    unlink: (sel) => void selectedChain(sel)?.extendMarkRange("link").unsetLink().run(),
    insertText: (text, sel) => {
      if (!editor.isEditable) return;
      const target = sel ? resolveDomRange(editor, sel) : undefined;
      if (sel && !target) return;
      if (insertDocumentText(editor, text, target)) editor.view.focus();
    },
    removeSlash: (fallbackLength) => {
      const { from } = editor.state.selection;
      const len = slash()?.length ?? fallbackLength ?? 0;
      if (len > 0 && from >= len)
        editor
          .chain()
          .focus()
          .deleteRange({ from: from - len, to: from })
          .run();
    },
    slash,
    destroy: () => {
      disposed = true;
      selectingWithPointer = false;
      togglePointerListeners(false);
      tableObserver.disconnect();
      editor.destroy();
    },
  };
}
