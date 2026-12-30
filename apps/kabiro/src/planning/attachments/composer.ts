import { type AttachmentSummary, attachmentIDs } from "#domain/conversation";
import { readableMentions, replaceOutsideCode, serializeMentions } from "./mention-text";

const ATTACHMENT_LINK_RE = /(?:\n\n)?!?\[[^\]\n]*\]\(\/api\/attachments\/[a-f0-9-]{36}\)/gi;
const ATTACHMENT_PARTS_RE = /^(!?)\[([^\]\n]*)\]\(\/api\/attachments\/([a-f0-9-]{36})\)$/i;
const joinParts = (text: string, files: readonly string[]) =>
  [text, ...files].filter(Boolean).join("\n\n");

function splitAttachmentContent(content: string) {
  const files: string[] = [];
  const text = replaceOutsideCode(content, (segment) =>
    segment.replace(ATTACHMENT_LINK_RE, (match) => {
      if (!attachmentIDs(match).length) return match;
      files.push(match.replace(/^\n\n/, ""));
      return "";
    }),
  );
  return { text, files };
}

export type AttachmentChip = Pick<AttachmentSummary, "id" | "name" | "mediaType" | "bytes">;

export function parseContentAttachments(content: string): AttachmentChip[] {
  const seen = new Set<string>();
  const out: AttachmentChip[] = [];
  for (const raw of splitAttachmentContent(content).files) {
    const match = ATTACHMENT_PARTS_RE.exec(raw.trim());
    if (!match) continue;
    const [, bang, label, id] = match;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const isImage = bang === "!";
    const name = label?.trim() || (isImage ? "image" : "attachment");
    out.push({
      id,
      name,
      mediaType: isImage ? "image/png" : "application/octet-stream",
      bytes: 0,
    });
  }
  return out;
}

export const attachmentText = (content: string, input?: HTMLTextAreaElement) =>
  readableMentions(splitAttachmentContent(content).text, input);
export const attachmentCount = (content: string) => splitAttachmentContent(content).files.length;
export const replaceAttachmentText = (content: string, input: HTMLTextAreaElement) =>
  joinParts(serializeMentions(input.value, input), splitAttachmentContent(content).files);
export const appendAttachmentMarkdown = (content: string, markdown: string) =>
  !markdown ? content : content ? `${content}\n\n${markdown}` : markdown;
export const removeAttachmentMarkdown = (content: string, id: string) => {
  const { text, files } = splitAttachmentContent(content);
  return joinParts(
    text,
    files.filter((f) => !attachmentIDs(f).includes(id)),
  );
};
