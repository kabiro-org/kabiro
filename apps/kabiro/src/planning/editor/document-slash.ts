import { type TranslationKey, t } from "../../app/i18n/client";
import { type DocumentBlock, documentBlocks } from "./document-model";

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
