import { type TranslationKey, t } from "../../app/i18n/client";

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
  ["callout", "tickets.blockCallout", "structure", "[!]", ["note", "tip", "warning"]],
  ["toggle", "tickets.blockToggle", "structure", "▸", ["collapse", "details"]],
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

export type DocumentBlock = (typeof BLOCKS)[number][0];
export type DocumentFormat = DocumentBlock | "heading" | "bold" | "italic" | "strike" | "code";

export const documentBlocks: readonly { readonly id: DocumentBlock; readonly label: string }[] =
  BLOCKS.map(([id, labelKey]) => ({
    id,
    get label() {
      return t(labelKey);
    },
  }));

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
    | "code-block";
  bold: boolean;
  italic: boolean;
  strike: boolean;
  code: boolean;
  linkHref: string | null;
};

export type EditorRectangle = { left: number; top: number; right: number; bottom: number };
export type EditorSelectionRange = { from: number; to: number };
export type TableCommand =
  | "addColumnBefore"
  | "addColumnAfter"
  | "deleteColumn"
  | "addRowBefore"
  | "addRowAfter"
  | "deleteRow"
  | "toggleHeaderRow"
  | "deleteTable";

export type BlockHandleInfo = {
  readonly index: number;
  readonly pos: number;
  readonly top: number;
  readonly count: number;
  readonly canTurnInto?: boolean | undefined;
  readonly rect: EditorRectangle;
};
export type BlockAction =
  "duplicate" | "delete" | "move-up" | "move-down" | { readonly turnInto: DocumentBlock };

export type DocumentEditor = {
  element: HTMLElement;
  focused(): boolean;
  value(value: string): void;
  editable(value: boolean): void;
  activeMarks(): DocumentActiveMarks;
  selectionInfo():
    | { empty: boolean; from: number; to: number; text: string; rect: EditorRectangle }
    | undefined;
  inTable(): boolean;
  hoveredBlock(target: EventTarget | null): BlockHandleInfo | undefined;
  prepareInsertAt(pos: number): { range: EditorSelectionRange; rect: EditorRectangle } | undefined;
  blockAction(pos: number, action: BlockAction): void;
  format(command: DocumentFormat, selection?: EditorSelectionRange): void;
  link(url: string, selection?: EditorSelectionRange): void;
  unlink(selection?: EditorSelectionRange): void;
  insertText(text: string, selection?: EditorSelectionRange): void;
  removeSlash(fallbackLength?: number): void;
  slash(): { query: string; length: number } | undefined;
  prepareAttachment(): (markdown: string) => void;
  table(command: TableCommand): void;
  focusSelection(selection?: EditorSelectionRange): void;
  destroy(): void;
};

export const localizedDocumentBlocks = (section?: DocumentBlockSection) =>
  (section ? BLOCKS.filter((b) => b[2] === section) : BLOCKS).map(
    ([id, labelKey, sec, command, keywords]) => ({
      id,
      label: t(labelKey),
      command,
      keywords,
      section: sec,
    }),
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
    (b) =>
      b.label.toLocaleLowerCase().includes(search) ||
      b.id.toLocaleLowerCase().includes(search) ||
      (b.command?.startsWith("/") ? b.command.slice(1) : b.command)
        ?.toLocaleLowerCase()
        .includes(search) ||
      b.keywords?.some((k) => k.toLocaleLowerCase().includes(search)),
  );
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
  const startAlign = (input.align ?? (input.preferBelow ? "start" : "center")) === "start";
  const left = Math.max(
    bounds.left,
    Math.min(
      startAlign ? anchor.left : (anchor.left + anchor.right) / 2 - width / 2,
      bounds.right - width,
    ),
  );
  const [above, below] = [anchor.top - gap - height, anchor.bottom + gap];
  const [fitsAbove, fitsBelow] = [above >= bounds.top, below + height <= bounds.bottom];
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
