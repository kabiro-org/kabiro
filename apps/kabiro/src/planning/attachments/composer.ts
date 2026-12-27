import { attachmentIDs } from "#domain/conversation";
import { readableMentions, replaceOutsideCode, serializeMentions } from "./mention-text";

const ATTACHMENT_LINK_RE = /(?:\n\n)?!?\[[^\]\n]*\]\(\/api\/attachments\/[a-f0-9-]{36}\)/gi;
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
