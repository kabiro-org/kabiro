import { type TranslationKey, t } from "../../app/i18n/client";

export const documentBlocks = [
  { id: "paragraph", label: "Text" },
  { id: "heading", label: "Heading" },
  { id: "bullet-list", label: "Bullet list" },
  { id: "numbered-list", label: "Numbered list" },
  { id: "checklist", label: "Checklist" },
  { id: "quote", label: "Quote" },
  { id: "code-block", label: "Code block" },
  { id: "table", label: "Table" },
  { id: "divider", label: "Divider" },
  { id: "image", label: "Image" },
  { id: "file", label: "File" },
] as const;
export type DocumentBlock = (typeof documentBlocks)[number]["id"];
export type DocumentFormat = DocumentBlock | "bold" | "italic" | "code";

// Unsupported authored constructs stay in source instead of being dropped on save.
export function supportsDocumentMarkdown(value: string) {
  return !/(!\[|^\s*\[[^\]]+\]:|<\/?[a-z][^>]*>|^---\s*\n[\s\S]+?\n---\s*$)/im.test(
    value
      .replace(/<br\s*\/?>/gi, "")
      .replace(/!\[[^\]]*\]\(\/api\/attachments\/[a-f0-9-]{36}\)/gi, ""),
  );
}

export type DocumentEditor = {
  element: HTMLElement;
  focused(): boolean;
  value(value: string): void;
  editable(value: boolean): void;
  format(command: DocumentFormat, selection?: Range): void;
  link(url: string, selection?: Range): void;
  insertText(text: string, selection?: Range): void;
  removeSlash(): void;
  slash(): { query: string; length: number } | undefined;
  prepareAttachment(): (markdown: string) => void;
  table(command: TableCommand): void;
  language(value: string): void;
  destroy(): void;
};
export type TableCommand =
  | "addColumnBefore"
  | "addColumnAfter"
  | "deleteColumn"
  | "addRowBefore"
  | "addRowAfter"
  | "deleteRow"
  | "toggleHeaderRow"
  | "deleteTable";
export type DocumentBlockState =
  | { kind: "table"; element: HTMLElement }
  | { kind: "code"; element: HTMLElement; text: string; language: string };

const DOCUMENT_BLOCK_KEYS: Record<DocumentBlock, TranslationKey> = {
  paragraph: "tickets.blockParagraph",
  heading: "tickets.blockHeading",
  "bullet-list": "tickets.blockBulletList",
  "numbered-list": "tickets.blockNumberedList",
  checklist: "tickets.blockChecklist",
  quote: "tickets.blockQuote",
  "code-block": "tickets.blockCodeBlock",
  table: "tickets.blockTable",
  divider: "tickets.blockDivider",
  image: "tickets.blockImage",
  file: "tickets.blockFile",
};

const DOCUMENT_BLOCK_KEYWORDS: Record<DocumentBlock, readonly string[]> = {
  paragraph: ["text", "paragraph", "absatz"],
  heading: ["heading", "title", "überschrift", "titel"],
  "bullet-list": ["bullet", "list", "aufzählung", "liste", "stichpunkte"],
  "numbered-list": ["numbered", "ordered", "list", "nummeriert", "liste"],
  checklist: ["checklist", "todo", "tasks", "checkliste", "aufgaben"],
  quote: ["quote", "blockquote", "zitat"],
  "code-block": ["code", "code block", "codeblock", "snippet"],
  table: ["table", "tabelle"],
  divider: ["divider", "separator", "hr", "line", "trennlinie", "linie"],
  image: ["image", "picture", "photo", "bild", "foto"],
  file: ["file", "attachment", "datei", "anhang"],
};

export function localizedDocumentBlocks() {
  return documentBlocks.map((block) => ({
    id: block.id,
    label: t(DOCUMENT_BLOCK_KEYS[block.id]),
    keywords: DOCUMENT_BLOCK_KEYWORDS[block.id],
  }));
}

export const voiceSlashCommand = {
  id: "voice" as const,
  get label(): string {
    return t("voice.slashLabel");
  },
  command: "/voice" as const,
  keywords: [
    "voice",
    "dictate",
    "mic",
    "microphone",
    "speak",
    "speech",
    "sprache",
    "diktieren",
    "mikrofon",
    "sprechen",
    "spracheingabe",
  ] as const,
};

/** Only a slash command at a word boundary, before the caret, opens the block menu. */
export function documentSlash(textBeforeCaret: string) {
  const match = /(?:^|\s)\/([\p{L}\p{N}-]{0,40})$/u.exec(textBeforeCaret);
  if (!match) return;
  const query = match[1] ?? "";
  return { query, length: query.length + 1 };
}

export function filterDocumentBlocks<
  T extends { id: string; label: string; command?: string; keywords?: readonly string[] },
>(blocks: readonly T[], query: string): T[] {
  const search = query.trim().toLocaleLowerCase();
  if (!search) return [...blocks];
  return blocks.filter(
    (block) =>
      block.label.toLocaleLowerCase().includes(search) ||
      block.id.toLocaleLowerCase().includes(search) ||
      block.command?.slice(1).toLocaleLowerCase().includes(search) ||
      block.keywords?.some((keyword) => keyword.toLocaleLowerCase().includes(search)),
  );
}

export type EditorRectangle = { left: number; top: number; right: number; bottom: number };

export function editorCommandHeight(
  anchor: EditorRectangle,
  bounds: EditorRectangle,
  gap: number,
  minimum: number,
) {
  const below = Math.max(0, bounds.bottom - anchor.bottom - gap);
  const above = Math.max(0, anchor.top - bounds.top - gap);
  return below >= minimum ? below : Math.max(above, below);
}

export function editorPopoverPosition(input: {
  anchor: EditorRectangle;
  bounds: EditorRectangle;
  width: number;
  height: number;
  gap: number;
  preferBelow: boolean;
  align?: "start" | "center";
}) {
  const { anchor, bounds, height, gap } = input;
  const width = Math.min(input.width, bounds.right - bounds.left);
  const center = (anchor.left + anchor.right) / 2;
  const left = Math.max(
    bounds.left,
    Math.min(
      (input.align ?? (input.preferBelow ? "start" : "center")) === "start"
        ? anchor.left
        : center - width / 2,
      bounds.right - width,
    ),
  );
  const above = anchor.top - gap - height;
  const below = anchor.bottom + gap;
  const fitsAbove = above >= bounds.top;
  const fitsBelow = below + height <= bounds.bottom;
  const top =
    input.preferBelow && fitsBelow
      ? below
      : fitsAbove
        ? above
        : fitsBelow
          ? below
          : Math.max(bounds.top, Math.min(below, bounds.bottom - height));
  return { left, top };
}
