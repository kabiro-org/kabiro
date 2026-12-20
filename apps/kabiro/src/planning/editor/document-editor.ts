import { Editor, Extension } from "@tiptap/core";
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
  CodeBlockNode,
  ToggleNode,
  ToggleSummaryNode,
} from "./document-editor-blocks";
import {
  type BlockAction,
  type BlockHandleInfo,
  type DocumentActiveMarks,
  type DocumentEditor,
  type DocumentFormat,
  documentSlash,
  type EditorSelectionRange,
} from "./document-model";

const emptyParagraphHintKey = new PluginKey<boolean>("emptyParagraphHint");
const ATTACHMENT_SRC_RE = /^\/api\/attachments\/[a-f0-9-]{36}$/i;
const NON_CONVERTIBLE_BLOCKS = new Set(["table", "horizontalRule", "image"]);

function taskPlaceholderFor(doc: DocumentNode, taskListPos: number): string {
  const $list = doc.resolve(taskListPos);
  const idx = $list.index(0);
  const prev = idx > 0 ? doc.child(idx - 1) : undefined;
  const heading = prev?.type.name === "heading" ? prev.textContent.trim().toLowerCase() : "";
  return heading.includes("acceptance") || heading.includes("akzeptanz")
    ? t("tickets.editorCriterionPlaceholder")
    : t("tickets.editorTaskPlaceholder");
}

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
              focus: (v) => setFocused(v, true),
              blur: (v) => setFocused(v, false),
            },
            decorations: (state) => {
              if (!this.editor.isEditable) return DecorationSet.empty;
              const decos: Decoration[] = [];
              state.doc.descendants((node, pos, parent) => {
                if (
                  node.type.name === "paragraph" &&
                  node.content.size === 0 &&
                  parent?.type.name === "taskItem"
                ) {
                  const $pos = state.doc.resolve(pos);
                  const listDepth = $pos.depth >= 2 ? 1 : 0;
                  decos.push(
                    Decoration.node(pos, pos + node.nodeSize, {
                      class: "is-empty-task",
                      "data-empty-hint": taskPlaceholderFor(state.doc, $pos.before(listDepth)),
                    }),
                  );
                }
              });
              if (emptyParagraphHintKey.getState(state)) {
                const hint = getHint();
                const { selection } = state;
                const { $from } = selection;
                const node = $from.parent;
                if (
                  hint &&
                  selection.empty &&
                  node.type.name === "paragraph" &&
                  node.content.size === 0 &&
                  $from.depth === 1 &&
                  state.doc.childCount > 1
                ) {
                  const pos = $from.before(1);
                  decos.push(
                    Decoration.node(pos, pos + node.nodeSize, {
                      class: "is-empty-focused",
                      "data-empty-hint": hint,
                    }),
                  );
                }
              }
              return decos.length ? DecorationSet.create(state.doc, decos) : DecorationSet.empty;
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
  const [anchor, head] = [retain(selection.$anchor), retain(selection.$head)];
  if (anchor !== undefined && head !== undefined)
    transaction.setSelection(TextSelection.create(transaction.doc, anchor, head));
  return transaction;
}

export function documentExtensions(options?: { emptyLineHint?: (() => string) | undefined }) {
  return [
    StarterKit.configure({ link: { openOnClick: false }, codeBlock: false }),
    CodeBlockNode,
    Markdown,
    CalloutNode,
    ToggleSummaryNode,
    ToggleNode,
    Image.extend({
      addNodeView() {
        return ({ node }) => {
          const dom = Object.assign(document.createElement("figure"), {
            className: "document-attachment",
          });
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
  target?: EditorSelectionRange,
): boolean {
  const clean = text.trim();
  if (!editor.isEditable || !clean) return false;
  return editor.commands.command(({ state, tr, dispatch }) => {
    const max = state.doc.content.size;
    const [rawFrom, rawTo] = [
      target?.from ?? state.selection.from,
      target?.to ?? state.selection.to,
    ];
    const [start, end] = [
      Math.max(0, Math.min(Math.min(rawFrom, rawTo), max)),
      Math.max(0, Math.min(Math.max(rawFrom, rawTo), max)),
    ];
    const [$s, $e] = [state.doc.resolve(start), state.doc.resolve(end)];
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
    if (dispatch) dispatch(tr.insertText(`${lead}${clean}${trail}`, start, end).scrollIntoView());
    return true;
  });
}

const ACTIVE_BLOCKS: ReadonlyArray<
  readonly [string, Record<string, unknown> | undefined, DocumentActiveMarks["block"]]
> = [
  ["heading", { level: 1 }, "heading-1"],
  ["heading", { level: 2 }, "heading-2"],
  ["heading", { level: 3 }, "heading-3"],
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
  onChooseAttachment?(imagesOnly: boolean): void;
}): DocumentEditor {
  let disposed = false;
  let publishedValue = input.value;
  const pendingAttachments = new Set<{ bookmark: SelectionBookmark }>();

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
        const { $from } = view.state.selection;
        if (
          text !== " " ||
          from !== to ||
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
        keydown: (_view, event) => {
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
      markTableScroll();
    },
    onSelectionUpdate: () => input.onSelection(editor.view.dom),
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
  markTableScroll();
  editor.view.dom.setAttribute("data-empty", String(editor.isEmpty));

  function selectedChain(range?: EditorSelectionRange) {
    const chain = editor.chain();
    if (range) {
      const max = editor.state.doc.content.size;
      chain.setTextSelection({
        from: Math.max(0, Math.min(range.from, max)),
        to: Math.max(0, Math.min(range.to, max)),
      });
    }
    return chain.focus(undefined, { scrollIntoView: !range });
  }
  type FormatChain = ReturnType<typeof selectedChain>;

  const insertSection = (c: FormatChain, heading: string, checklist: boolean) =>
    void c
      .insertContent([
        { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: heading }] },
        checklist
          ? {
              type: "taskList",
              content: [
                { type: "taskItem", attrs: { checked: false }, content: [{ type: "paragraph" }] },
              ],
            }
          : {
              type: "bulletList",
              content: [{ type: "listItem", content: [{ type: "paragraph" }] }],
            },
      ])
      .run();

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
    acceptance: (c) => insertSection(c, "Acceptance criteria", true),
    "non-goal": (c) => insertSection(c, "Out of scope", false),
    image: () => input.onChooseAttachment?.(true),
    file: () => input.onChooseAttachment?.(false),
  };

  const slash = () => {
    const { from, to } = editor.state.selection;
    return from === to
      ? documentSlash(editor.state.doc.textBetween(Math.max(0, from - 42), from, "\n"))
      : undefined;
  };

  const topLevelBlocks = () => {
    const blocks: Array<{ index: number; pos: number; node: DocumentNode }> = [];
    editor.state.doc.forEach((node, offset, index) => {
      blocks.push({ index, pos: offset, node });
    });
    return blocks;
  };

  const hoveredBlock = (target: EventTarget | null): BlockHandleInfo | undefined => {
    if (disposed || !editor.view.dom.isConnected || !(target instanceof Node)) return undefined;
    let node: Node | null = target;
    while (node && node.parentNode !== editor.view.dom) node = node.parentNode;
    if (!node || !(node instanceof HTMLElement)) return undefined;
    let rawPos: number;
    try {
      rawPos = editor.view.posAtDOM(node, 0);
    } catch {
      return undefined;
    }
    const blocks = topLevelBlocks();
    const match = blocks.find((b) => rawPos >= b.pos && rawPos < b.pos + b.node.nodeSize);
    if (!match) return undefined;
    const hostRect = editor.view.dom.getBoundingClientRect();
    const rect = node.getBoundingClientRect();
    return {
      index: match.index,
      pos: match.pos,
      top: Math.max(0, rect.top - hostRect.top),
      count: blocks.length,
      canTurnInto: !NON_CONVERTIBLE_BLOCKS.has(match.node.type.name),
      rect: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom },
    };
  };

  const prepareInsertAt = (pos: number) => {
    if (disposed || !editor.isEditable) return undefined;
    const cur = topLevelBlocks().find((b) => b.pos === pos);
    if (!cur) return undefined;
    const emptyPara = cur.node.type.name === "paragraph" && cur.node.content.size === 0;
    const schema = editor.state.schema;
    if (!emptyPara) {
      const para = schema.nodes["paragraph"]?.create(null, schema.text("/"));
      if (!para) return undefined;
      const insertAt = cur.pos + cur.node.nodeSize;
      const tr = editor.state.tr.insert(insertAt, para);
      tr.setSelection(TextSelection.near(tr.doc.resolve(insertAt + 2)));
      editor.view.dispatch(tr);
    } else {
      const tr = editor.state.tr.insertText("/", cur.pos + 1);
      tr.setSelection(TextSelection.near(tr.doc.resolve(cur.pos + 2)));
      editor.view.dispatch(tr);
    }
    editor.view.focus();
    const coords = editor.view.coordsAtPos(editor.state.selection.from);
    return {
      range: { from: editor.state.selection.from, to: editor.state.selection.to },
      rect: { left: coords.left, right: coords.right, top: coords.top, bottom: coords.bottom },
    };
  };

  const extractBlockLines = (node: DocumentNode): string[] => {
    const lines: string[] = [];
    if (node.isTextblock) {
      const text = node.textContent;
      if (text) lines.push(text);
      return lines;
    }
    node.descendants((child) => {
      if (child.isTextblock) {
        lines.push(child.textContent);
        return false;
      }
      return true;
    });
    return lines;
  };

  const convertBlockNode = (
    cur: { pos: number; node: DocumentNode },
    target: Exclude<BlockAction, string>["turnInto"],
  ): DocumentNode | undefined => {
    const { nodes, text } = editor.state.schema;
    const pNode = nodes["paragraph"];
    if (!pNode) return undefined;
    const makeInline = (s: string) => (s ? text(s) : undefined);
    const lines = extractBlockLines(cur.node);
    const firstInline =
      cur.node.isTextblock && cur.node.type.name !== "codeBlock"
        ? cur.node.content
        : makeInline(lines.join(" "));
    const itemParas = () =>
      (lines.length ? lines : [""]).map((l) => pNode.create(null, makeInline(l)));
    const builders: Partial<
      Record<Exclude<BlockAction, string>["turnInto"], () => DocumentNode | undefined>
    > = {
      paragraph: () => pNode.create(null, firstInline),
      "heading-1": () => nodes["heading"]?.create({ level: 1 }, firstInline),
      "heading-2": () => nodes["heading"]?.create({ level: 2 }, firstInline),
      "heading-3": () => nodes["heading"]?.create({ level: 3 }, firstInline),
      "code-block": () => nodes["codeBlock"]?.create(null, makeInline(lines.join("\n"))),
      "bullet-list": () => {
        const li = nodes["listItem"];
        return li
          ? nodes["bulletList"]?.create(
              null,
              itemParas().map((p) => li.create(null, [p])),
            )
          : undefined;
      },
      checklist: () => {
        const ti = nodes["taskItem"];
        return ti
          ? nodes["taskList"]?.create(
              null,
              itemParas().map((p) => ti.create({ checked: false }, [p])),
            )
          : undefined;
      },
      callout: () => nodes["callout"]?.create({ kind: "note" }, itemParas()),
      toggle: () => {
        const summary = nodes["toggleSummary"]?.create(null, makeInline(lines[0] ?? ""));
        const body = lines.slice(1).map((l) => pNode.create(null, makeInline(l)));
        return summary
          ? nodes["toggle"]?.create({ open: true }, [
              summary,
              ...(body.length ? body : [pNode.create()]),
            ])
          : undefined;
      },
    };
    return builders[target]?.();
  };

  const moveBlock = (
    blocks: ReturnType<typeof topLevelBlocks>,
    idx: number,
    direction: "move-up" | "move-down",
  ) => {
    const cur = blocks[idx];
    const target = blocks[direction === "move-up" ? idx - 1 : idx + 1];
    if (!cur || !target) return;
    const insertAt =
      direction === "move-up" ? target.pos : target.pos + target.node.nodeSize - cur.node.nodeSize;
    editor.view.dispatch(
      editor.state.tr.delete(cur.pos, cur.pos + cur.node.nodeSize).insert(insertAt, cur.node),
    );
  };

  const collapseCursor = (pos: number) => {
    const clamped = Math.max(0, Math.min(pos, editor.state.doc.content.size));
    const tr = editor.state.tr.setSelection(TextSelection.near(editor.state.doc.resolve(clamped)));
    editor.view.dispatch(tr);
  };

  const blockAction = (pos: number, action: BlockAction) => {
    if (disposed || !editor.isEditable) return;
    const blocks = topLevelBlocks();
    const idx = blocks.findIndex((b) => b.pos === pos);
    const cur = blocks[idx];
    if (!cur) return;
    if (typeof action === "object") {
      if (NON_CONVERTIBLE_BLOCKS.has(cur.node.type.name)) return;
      const replacement = convertBlockNode(cur, action.turnInto);
      if (!replacement) return;
      const tr = editor.state.tr.replaceWith(cur.pos, cur.pos + cur.node.nodeSize, replacement);
      tr.setSelection(
        TextSelection.near(tr.doc.resolve(Math.min(cur.pos + 1, tr.doc.content.size))),
      );
      editor.view.dispatch(tr);
      editor.view.focus();
      return;
    }
    if (action === "move-up" || action === "move-down") moveBlock(blocks, idx, action);
    else if (action === "duplicate")
      editor.view.dispatch(
        editor.state.tr.insert(cur.pos + cur.node.nodeSize, cur.node.copy(cur.node.content)),
      );
    else if (blocks.length === 1) {
      const para = editor.state.schema.nodes["paragraph"]?.create();
      if (para)
        editor.view.dispatch(editor.state.tr.replaceWith(0, editor.state.doc.content.size, para));
    } else editor.view.dispatch(editor.state.tr.delete(cur.pos, cur.pos + cur.node.nodeSize));
    collapseCursor(editor.state.selection.from);
    editor.view.focus();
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
        const sel = editor.state.selection;
        const pad = Math.max(0, start - Math.min(end.a, end.b));
        const tr = editor.state.tr.replace(start, end.a + pad, next.slice(start, end.b + pad));
        if (sel instanceof TextSelection) preserveDocumentSelection(tr, sel);
        editor.view.dispatch(tr.setMeta("addToHistory", false).setMeta("preventUpdate", true));
      }
      editor.view.dom.setAttribute("data-empty", String(editor.isEmpty));
      markTableScroll();
    },
    editable: (value) => {
      editor.setEditable(value, false);
      editor.view.dom.setAttribute("aria-readonly", value ? "false" : "true");
      editor.view.dom.classList.toggle("inline-editor-surface", value);
    },
    activeMarks: () => readDocumentActiveMarks(editor),
    selectionInfo: () => {
      if (disposed || !editor.view.dom.isConnected) return undefined;
      const { from, to, empty } = editor.state.selection;
      const start = editor.view.coordsAtPos(from);
      const end = empty ? start : editor.view.coordsAtPos(to);
      return {
        empty,
        from,
        to,
        text: empty ? "" : editor.state.doc.textBetween(from, to, " ").trim(),
        rect: {
          left: Math.min(start.left, end.left),
          right: Math.max(start.right, end.right),
          top: Math.min(start.top, end.top),
          bottom: Math.max(start.bottom, end.bottom),
        },
      };
    },
    inTable: () => editor.isActive("table"),
    hoveredBlock,
    prepareInsertAt,
    blockAction,
    format: (command, selection) => formatHandlers[command](selectedChain(selection)),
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
    link: (href, sel) => {
      const clean = href.trim();
      if (!clean) selectedChain(sel).extendMarkRange("link").unsetLink().run();
      else selectedChain(sel).setLink({ href: clean }).run();
    },
    unlink: (sel) => void selectedChain(sel).extendMarkRange("link").unsetLink().run(),
    insertText: (text, sel) => {
      if (editor.isEditable && insertDocumentText(editor, text, sel)) editor.view.focus();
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
    focusSelection: (sel) => void selectedChain(sel).run(),
    destroy: () => {
      disposed = true;
      editor.destroy();
    },
  };
}
