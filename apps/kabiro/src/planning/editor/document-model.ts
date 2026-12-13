import { type TranslationKey, t } from "../../app/i18n/client";

type DocumentBlockSection = "basic" | "structure" | "ticket";

type DocumentBlockDescriptor = {
  readonly id: string;
  readonly label: string;
  readonly labelKey: TranslationKey;
  readonly section: DocumentBlockSection;
  readonly command?: string;
  readonly keywords: readonly string[];
};

const DOCUMENT_BLOCK_DESCRIPTORS = [
  {
    id: "paragraph",
    label: "Text",
    labelKey: "tickets.blockParagraph",
    section: "basic",
    keywords: ["text", "paragraph", "absatz"],
  },
  {
    id: "heading-1",
    label: "Heading 1",
    labelKey: "tickets.blockHeading1",
    section: "basic",
    command: "#",
    keywords: ["h1", "heading", "heading 1", "title", "überschrift", "überschrift 1", "titel"],
  },
  {
    id: "heading-2",
    label: "Heading 2",
    labelKey: "tickets.blockHeading2",
    section: "basic",
    command: "##",
    keywords: ["h2", "heading", "heading 2", "section", "überschrift", "überschrift 2"],
  },
  {
    id: "heading-3",
    label: "Heading 3",
    labelKey: "tickets.blockHeading3",
    section: "basic",
    command: "###",
    keywords: ["h3", "heading", "heading 3", "subheading", "überschrift", "überschrift 3"],
  },
  {
    id: "bullet-list",
    label: "Bullet list",
    labelKey: "tickets.blockBulletList",
    section: "basic",
    command: "-",
    keywords: ["bullet", "list", "aufzählung", "liste", "stichpunkte"],
  },
  {
    id: "numbered-list",
    label: "Numbered list",
    labelKey: "tickets.blockNumberedList",
    section: "basic",
    command: "1.",
    keywords: ["numbered", "ordered", "list", "nummeriert", "liste"],
  },
  {
    id: "checklist",
    label: "Checklist",
    labelKey: "tickets.blockChecklist",
    section: "basic",
    command: "[]",
    keywords: ["checklist", "todo", "tasks", "checkliste", "aufgaben"],
  },
  {
    id: "quote",
    label: "Quote",
    labelKey: "tickets.blockQuote",
    section: "basic",
    command: ">",
    keywords: ["quote", "blockquote", "zitat"],
  },
  {
    id: "callout",
    label: "Callout",
    labelKey: "tickets.blockCallout",
    section: "structure",
    command: "[!]",
    keywords: [
      "callout",
      "note",
      "tip",
      "warning",
      "alert",
      "info",
      "hinweis",
      "hinweisbox",
      "tipp",
      "warnung",
    ],
  },
  {
    id: "toggle",
    label: "Toggle",
    labelKey: "tickets.blockToggle",
    section: "structure",
    command: "▸",
    keywords: [
      "toggle",
      "collapse",
      "collapsible",
      "details",
      "accordion",
      "klappbereich",
      "aufklappen",
      "ausklappbar",
    ],
  },
  {
    id: "code-block",
    label: "Code block",
    labelKey: "tickets.blockCodeBlock",
    section: "structure",
    command: "```",
    keywords: ["code", "code block", "codeblock", "snippet"],
  },
  {
    id: "table",
    label: "Table",
    labelKey: "tickets.blockTable",
    section: "structure",
    keywords: ["table", "tabelle"],
  },
  {
    id: "divider",
    label: "Divider",
    labelKey: "tickets.blockDivider",
    section: "structure",
    command: "---",
    keywords: ["divider", "separator", "hr", "line", "trennlinie", "linie"],
  },
  {
    id: "image",
    label: "Image",
    labelKey: "common.attachmentTypeImage",
    section: "structure",
    keywords: ["image", "picture", "photo", "bild", "foto"],
  },
  {
    id: "file",
    label: "File",
    labelKey: "common.file",
    section: "structure",
    keywords: ["file", "attachment", "datei", "anhang"],
  },
  {
    id: "acceptance",
    label: "Acceptance criteria",
    labelKey: "common.chatAcceptanceCriteria",
    section: "ticket",
    command: "/acceptance",
    keywords: [
      "acceptance",
      "acceptance criteria",
      "acceptance criterion",
      "criteria",
      "criterion",
      "akzeptanz",
      "akzeptanzkriterien",
      "kriterien",
      "kriterium",
    ],
  },
  {
    id: "non-goal",
    label: "Out of scope",
    labelKey: "tickets.outOfScope",
    section: "ticket",
    command: "/out-of-scope",
    keywords: [
      "out-of-scope",
      "out of scope",
      "non-goal",
      "non goal",
      "exclusion",
      "scope",
      "nicht im umfang",
      "ausschluss",
      "nicht-ziel",
      "abgrenzung",
    ],
  },
] as const satisfies readonly DocumentBlockDescriptor[];

export type DocumentBlock = (typeof DOCUMENT_BLOCK_DESCRIPTORS)[number]["id"];
export type DocumentFormat = DocumentBlock | "heading" | "bold" | "italic" | "strike" | "code";

export const documentBlocks: readonly { readonly id: DocumentBlock; readonly label: string }[] =
  DOCUMENT_BLOCK_DESCRIPTORS.map(({ id, label }) => ({ id, label }));

export type DocumentActiveMarks = {
  block:
    | "paragraph"
    | "heading-1"
    | "heading-2"
    | "heading-3"
    | "bullet-list"
    | "numbered-list"
    | "checklist"
    | "quote"
    | "callout"
    | "toggle"
    | "code-block"
    | "acceptance"
    | "non-goal";
  bold: boolean;
  italic: boolean;
  strike: boolean;
  code: boolean;
  linkHref: string | null;
};

// Unsupported authored constructs stay in source instead of being dropped on save.
export function supportsDocumentMarkdown(value: string) {
  return !/(!\[|^\s*\[[^\]]+\]:|<\/?[a-z][^>]*>|^---\s*\n[\s\S]+?\n---\s*$)/im.test(
    value
      .replace(/^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?^[ \t]*\1[ \t]*$/gm, "")
      .replace(/(`+)[^`\n]*?\1/g, "")
      .replace(/<br\s*\/?>/gi, "")
      .replace(/<\/?(?:details(?:\s+open)?|summary)\s*>/gi, "")
      .replace(/!\[[^\]]*\]\(\/api\/attachments\/[a-f0-9-]{36}\)/gi, ""),
  );
}

export type DocumentEditor = {
  element: HTMLElement;
  focused(): boolean;
  value(value: string): void;
  editable(value: boolean): void;
  activeMarks(): DocumentActiveMarks;
  format(command: DocumentFormat, selection?: Range): void;
  link(url: string, selection?: Range): void;
  unlink(selection?: Range): void;
  insertText(text: string, selection?: Range): void;
  removeSlash(fallbackLength?: number): void;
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

export function localizedDocumentBlocks(section?: DocumentBlockSection) {
  const entries = section
    ? DOCUMENT_BLOCK_DESCRIPTORS.filter((block) => block.section === section)
    : DOCUMENT_BLOCK_DESCRIPTORS;
  return entries.map((block) => ({
    id: block.id,
    label: t(block.labelKey),
    command: "command" in block ? block.command : undefined,
    keywords: block.keywords,
    section: block.section,
  }));
}

export function findScrollContainer(
  element: HTMLElement,
  axis: "y" | "both" = "both",
): HTMLElement | null {
  let current = element.parentElement;
  while (current && current !== document.documentElement) {
    const style = getComputedStyle(current);
    const overflow =
      axis === "y"
        ? style.overflowY || style.overflow
        : `${style.overflowY} ${style.overflowX} ${style.overflow}`;
    if (/(?:auto|scroll|overlay)/.test(overflow)) return current;
    current = current.parentElement;
  }
  return null;
}

export const voiceSlashCommand = {
  id: "voice" as const,
  get label(): string {
    return t("voice.slashLabel");
  },
  command: "/voice" as const,
  section: "structure" as const,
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
  T extends {
    id: string;
    label: string;
    command?: string | undefined;
    keywords?: readonly string[] | undefined;
  },
>(blocks: readonly T[], query: string): T[] {
  const search = query.trim().toLocaleLowerCase();
  if (!search) return [...blocks];
  return blocks.filter(
    (block) =>
      block.label.toLocaleLowerCase().includes(search) ||
      block.id.toLocaleLowerCase().includes(search) ||
      (block.command?.startsWith("/")
        ? block.command.slice(1).toLocaleLowerCase().includes(search)
        : block.command?.toLocaleLowerCase().includes(search)) ||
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
