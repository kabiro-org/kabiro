import { attachmentIDs } from "#domain/conversation";
import { readableMentions, serializeMentions } from "./mention-text";

// Markdown remains the persisted format. The prose field and file controls edit
// separate parts of that value; callers must retain/submit the complete content.
const references = new WeakMap<HTMLTextAreaElement, string[]>();
export function splitAttachmentContent(content: string) {
  const files: string[] = [];
  const text = content.replace(
    /(?<!`)(?<ticks>`+)(?!`)[\s\S]*?(?<!`)\k<ticks>(?!`)|~~~[\s\S]*?~~~|(?:\n\n)?!?\[[^\]\n]*\]\(\/api\/attachments\/[a-f0-9-]{36}\)/gi,
    (match) => {
      if (match.startsWith("`") || match.startsWith("~") || !attachmentIDs(match).length)
        return match;
      files.push(match.replace(/^\n\n/, ""));
      return "";
    },
  );
  return { text, files };
}
export function attachmentText(content: string) {
  return readableMentions(splitAttachmentContent(content).text);
}
export function readAttachmentContent(input: HTMLTextAreaElement) {
  const files = references.get(input) ?? [];
  const text = serializeMentions(input.value, input);
  return files.length ? [text, ...files].filter(Boolean).join("\n\n") : text;
}
export function restoreAttachmentContent(input: HTMLTextAreaElement, content: string) {
  const draft = splitAttachmentContent(content);
  references.set(input, draft.files);
  const visible = readableMentions(draft.text, input);
  if (input.value !== visible) input.value = visible;
  input.dispatchEvent(new Event("kabiro-attachment-content"));
}
function updateTextarea(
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
  if (!markdown || !target?.isConnected) return;
  const cur = readAttachmentContent(target);
  updateTextarea(target, `${cur ? `${cur}\n\n` : ""}${markdown}`, onChange);
}
export function removeTextareaAttachment(
  target: HTMLTextAreaElement | null | undefined,
  id: string,
  onChange?: (content: string) => void,
) {
  if (!target) return;
  const cur = splitAttachmentContent(readAttachmentContent(target));
  updateTextarea(
    target,
    [cur.text, ...cur.files.filter((f) => !attachmentIDs(f).includes(id))]
      .filter(Boolean)
      .join("\n\n"),
    onChange,
  );
  target.focus({ preventScroll: true });
}
export function bindTextareaAttachments(
  target: HTMLTextAreaElement,
  sync: () => void,
  initial?: string,
) {
  const reset = () => {
    restoreAttachmentContent(target, "");
    queueMicrotask(sync);
  };
  target.addEventListener("input", sync);
  target.addEventListener("kabiro-attachment-content", sync);
  target.form?.addEventListener("reset", reset);
  restoreAttachmentContent(target, initial ?? readAttachmentContent(target));
  sync();
  return () => {
    target.removeEventListener("input", sync);
    target.removeEventListener("kabiro-attachment-content", sync);
    target.form?.removeEventListener("reset", reset);
  };
}
