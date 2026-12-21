import { attachmentIDs } from "#domain/conversation";
import { readableMentions, replaceOutsideCode, serializeMentions } from "./mention-text";

const references = new WeakMap<HTMLTextAreaElement, string[]>();
const listeners = new WeakMap<HTMLTextAreaElement, () => void>();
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

export const onAttachmentContentChange = (input: HTMLTextAreaElement, listener: () => void) => {
  listeners.set(input, listener);
  return () => {
    if (listeners.get(input) === listener) listeners.delete(input);
  };
};

export const attachmentText = (content: string) =>
  readableMentions(splitAttachmentContent(content).text);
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
export const readAttachmentContent = (input: HTMLTextAreaElement) =>
  joinParts(serializeMentions(input.value, input), references.get(input) ?? []);

export function restoreAttachmentContent(input: HTMLTextAreaElement, content: string) {
  const draft = splitAttachmentContent(content);
  references.set(input, draft.files);
  const visible = readableMentions(draft.text, input);
  if (input.value !== visible) input.value = visible;
  listeners.get(input)?.();
}

function writeAttachment(
  target: HTMLTextAreaElement,
  next: string,
  onChange?: (content: string) => void,
) {
  restoreAttachmentContent(target, next);
  onChange?.(readAttachmentContent(target));
  target.dispatchEvent(new Event("input", { bubbles: true }));
}

export function appendTextareaAttachment(
  target: HTMLTextAreaElement | null | undefined,
  markdown: string,
  onChange?: (content: string) => void,
) {
  if (markdown && target?.isConnected)
    writeAttachment(
      target,
      appendAttachmentMarkdown(readAttachmentContent(target), markdown),
      onChange,
    );
}

export function removeTextareaAttachment(
  target: HTMLTextAreaElement | null | undefined,
  id: string,
  onChange?: (content: string) => void,
) {
  if (!target) return;
  writeAttachment(target, removeAttachmentMarkdown(readAttachmentContent(target), id), onChange);
  target.focus({ preventScroll: true });
}
