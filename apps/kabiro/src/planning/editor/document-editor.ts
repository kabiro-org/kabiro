import type { Editor } from "@tiptap/core";
import { CodeBlockLowlight } from "@tiptap/extension-code-block-lowlight";
import { Image } from "@tiptap/extension-image";
import { TableKit } from "@tiptap/extension-table";
import { TaskItem } from "@tiptap/extension-task-item";
import { TaskList } from "@tiptap/extension-task-list";
import { Markdown } from "@tiptap/markdown";
import type { Node as DocumentNode } from "@tiptap/pm/model";
import { TextSelection, type Transaction } from "@tiptap/pm/state";
import { StarterKit } from "@tiptap/starter-kit";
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
import { type TranslationKey, t } from "../../app/i18n/client";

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
const plain = (value: string): ReturnType<typeof hl.highlight> => ({
  type: "root",
  children: [{ type: "text", value }],
  data: { language: undefined, relevance: 0 },
});
export const codeBlockHighlighter = {
  ...hl,
  highlight: (...args: Parameters<typeof hl.highlight>) =>
    args[1].length > 80_000 ? plain(args[1]) : hl.highlight(...args),
  highlightAuto: (...args: Parameters<typeof hl.highlightAuto>) =>
    args[0].length > 80_000 ? plain(args[0]) : hl.highlightAuto(...args),
};

const ATTACHMENT_SRC_RE = /^\/api\/attachments\/[a-f0-9-]{36}$/i;
type DocumentBlockSection = "basic" | "structure" | "ticket";

export type DocumentSlashItem = {
  readonly id: string;
  readonly label: string;
  readonly command?: string | undefined;
  readonly section?: string | undefined;
  readonly keywords?: readonly string[] | undefined;
};

const BLOCKS = [
  ["paragraph", "tickets.blockParagraph", "basic", undefined, ["text"]],
  ["heading-1", "tickets.blockHeading1", "basic", "#", ["h1", "title"]],
  ["heading-2", "tickets.blockHeading2", "basic", "##", ["h2", "section"]],
  ["heading-3", "tickets.blockHeading3", "basic", "###", ["h3"]],
  ["bullet-list", "tickets.blockBulletList", "basic", "-", ["list"]],
  ["numbered-list", "tickets.blockNumberedList", "basic", "1.", ["ordered", "list"]],
  ["checklist", "tickets.blockChecklist", "basic", "[]", ["todo", "tasks"]],
  ["quote", "tickets.blockQuote", "basic", ">", ["blockquote"]],
  ["code-block", "tickets.blockCodeBlock", "structure", "```", ["snippet"]],
  ["table", "tickets.blockTable", "structure", undefined, []],
  ["divider", "tickets.blockDivider", "structure", "---", ["hr", "separator"]],
  ["image", "common.attachmentTypeImage", "structure", undefined, ["photo", "picture"]],
  ["file", "common.file", "structure", undefined, ["attachment"]],
  [
    "acceptance",
    "common.chatAcceptanceCriteria",
    "ticket",
    "/acceptance",
    ["criteria", "akzeptanz"],
  ],
  ["non-goal", "tickets.outOfScope", "ticket", "/out-of-scope", ["exclusion", "scope"]],
] as const satisfies ReadonlyArray<
  readonly [string, TranslationKey, DocumentBlockSection, string | undefined, readonly string[]]
>;

const ACTIVE_BLOCKS = [
  ["heading", { level: 1 }, "heading-1"],
  ["heading", { level: 2 }, "heading-2"],
  ["heading", { level: 3 }, "heading-3"],
  ["taskList", undefined, "checklist"],
  ["bulletList", undefined, "bullet-list"],
  ["orderedList", undefined, "numbered-list"],
  ["blockquote", undefined, "quote"],
  ["codeBlock", undefined, "code-block"],
] as const;

export type DocumentBlock = (typeof BLOCKS)[number][0];
export type DocumentFormat = DocumentBlock | "heading" | "bold" | "italic" | "strike" | "code";
export type EditorSelectionRange = { from: number; to: number };
export type DocumentEditor = {
  element: HTMLElement;
  insertText(text: string, selection?: EditorSelectionRange): void;
};
export type DocumentActiveMarks = {
  block: "paragraph" | (typeof ACTIVE_BLOCKS)[number][2];
  bold: boolean;
  italic: boolean;
  strike: boolean;
  code: boolean;
  linkHref: string | null;
};

export const documentBlocks: readonly { readonly id: DocumentBlock; readonly label: string }[] =
  BLOCKS.map(([id, key]) => ({
    id,
    get label() {
      return t(key);
    },
  }));

export const localizedDocumentBlocks = (section?: DocumentBlockSection) =>
  (section ? BLOCKS.filter((b) => b[2] === section) : BLOCKS).map(
    ([id, key, sec, command, keywords]) => ({ id, label: t(key), command, keywords, section: sec }),
  );

export const voiceSlashCommand = {
  id: "voice" as const,
  get label(): string {
    return t("voice.slashLabel");
  },
  command: "/voice" as const,
  section: "structure" as const,
  keywords: ["dictate", "mic"] as const,
};

/** Only a slash command at a word boundary, before the caret, opens the block menu. */
export function documentSlash(textBeforeCaret: string) {
  const m = /(?:^|\s)\/([\p{L}\p{N}-]{0,40})$/u.exec(textBeforeCaret);
  return m ? { query: m[1] ?? "", length: (m[1]?.length ?? 0) + 1 } : undefined;
}

export function filterDocumentBlocks<T extends DocumentSlashItem>(
  blocks: readonly T[],
  query: string,
): T[] {
  const q = query.trim().toLocaleLowerCase();
  if (!q) return [...blocks];
  return blocks.filter((b) =>
    [b.label, b.id, b.command?.replace(/^\//, ""), ...(b.keywords ?? [])].some((v) =>
      v?.toLocaleLowerCase().includes(q),
    ),
  );
}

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

export function documentExtensions() {
  return [
    StarterKit.configure({ link: { openOnClick: false }, codeBlock: false }),
    CodeBlockLowlight.configure({ lowlight: codeBlockHighlighter, defaultLanguage: "plaintext" }),
    Markdown,
    Image.extend({
      addNodeView:
        () =>
        ({ node }) => {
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
          const sync = (attrs: Record<string, unknown>) => {
            const src = String(attrs["src"] ?? "");
            if (!ATTACHMENT_SRC_RE.test(src)) return false;
            img.src = `${src}/previews/0`;
            img.alt = String(attrs["alt"] ?? "");
            open.href = src;
            open.setAttribute("aria-label", `Open image ${img.alt} in new tab`);
            return true;
          };
          sync(node.attrs);
          dom.append(img, open);
          return {
            dom,
            update: (next) => next.type === node.type && sync(next.attrs),
            stopEvent: (e) => e.target instanceof Node && open.contains(e.target),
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
    const clamp = (n: number) => Math.max(0, Math.min(n, state.doc.content.size));
    const [a, b] = [target?.from ?? state.selection.from, target?.to ?? state.selection.to];
    const [start, end] = [clamp(Math.min(a, b)), clamp(Math.max(a, b))];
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
    const lead = before && !/[\s\n]$/.test(before) ? " " : "";
    const trail = after && !/^[\s\n.,!?;:]/.test(after) ? " " : "";
    if (dispatch) dispatch(tr.insertText(`${lead}${clean}${trail}`, start, end).scrollIntoView());
    return true;
  });
}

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

export function selectedChain(editor: Editor, range?: EditorSelectionRange) {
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

export function syncEditorMarkdown(editor: Editor, value: string, host?: HTMLElement) {
  if (editor.getMarkdown() !== value) {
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
  }
  if (host) markTableScroll(host);
}

export function markTableScroll(host: HTMLElement) {
  for (const w of host.querySelectorAll<HTMLElement>(".tableWrapper:not([tabindex])")) {
    w.setAttribute("tabindex", "0");
    w.setAttribute("role", "group");
    w.setAttribute("aria-label", t("tickets.blockTable"));
  }
}

type Chain = ReturnType<typeof selectedChain>;
const sectionContent = (heading: string, checklist: boolean) => [
  { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: heading }] },
  checklist
    ? {
        type: "taskList",
        content: [
          { type: "taskItem", attrs: { checked: false }, content: [{ type: "paragraph" }] },
        ],
      }
    : { type: "bulletList", content: [{ type: "listItem", content: [{ type: "paragraph" }] }] },
];

const FORMAT_COMMANDS: Record<Exclude<DocumentFormat, "image" | "file">, (c: Chain) => void> = {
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
  "code-block": (c) => void c.toggleCodeBlock().run(),
  table: (c) => void c.insertTable({ rows: 3, cols: 2, withHeaderRow: true }).run(),
  divider: (c) => void c.setHorizontalRule().run(),
  acceptance: (c) => void c.insertContent(sectionContent("Acceptance criteria", true)).run(),
  "non-goal": (c) => void c.insertContent(sectionContent("Out of scope", false)).run(),
};

export function applyDocumentFormat(
  editor: Editor,
  command: DocumentFormat,
  selection?: EditorSelectionRange,
  onChooseAttachment?: (imagesOnly: boolean) => void,
) {
  if (command === "image" || command === "file") return onChooseAttachment?.(command === "image");
  FORMAT_COMMANDS[command](selectedChain(editor, selection));
}
