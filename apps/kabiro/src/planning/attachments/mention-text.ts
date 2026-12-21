import { createSignal } from "solid-js";
import type { AttachmentInput, AttachmentSummary } from "#domain/conversation";
import { mentionText } from "#domain/ticket";

const CODE_SPAN_OR_FENCE =
  /(?<!`)(?<ticks>`+)(?!`)[\s\S]*?(?<!`)\k<ticks>(?!`)|(?:^|\n)[ \t]*(?<fence>`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]*\k<fence>[ \t]*(?=\n|$)|$)/g;
const PERSON_LINK_RE =
  /\[@(?<label>[^\]\n]+)\]\(kabiro-person:(?<id>[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\)/gi;
const known = new Map<string, Set<string>>();
const chosen = new WeakMap<object, Array<{ label: string; id: string }>>();
const WORD_CLASS = "\\p{L}\\p{N}_";
const WORD_OR_AT = new RegExp(`[${WORD_CLASS}@]`, "u");

export function replaceOutsideCode(text: string, transform: (segment: string) => string): string {
  let [result, index] = ["", 0];
  for (const code of text.matchAll(CODE_SPAN_OR_FENCE)) {
    result += transform(text.slice(index, code.index)) + code[0];
    index = code.index + code[0].length;
  }
  return result + transform(text.slice(index));
}

function remember(label: string, id: string, owner?: object) {
  const ids = known.get(label) ?? new Set<string>();
  ids.add(id);
  known.set(label, ids);
  if (known.size > 500) {
    const oldest = known.keys().next().value;
    if (oldest !== undefined) known.delete(oldest);
  }
  if (owner) chosen.set(owner, [...(chosen.get(owner) ?? []), { label, id }].slice(-50));
}

export function chooseMention(person: { id: string; name: string }, owner: object) {
  const label = /^\[@([^\]]*)\]/.exec(mentionText(person))?.[1] ?? "Member";
  remember(label, person.id, owner);
  return `@${label}`;
}

export const readableMentions = (content: string, owner?: object) => {
  const found: Array<{ label: string; id: string }> = [];
  const next = replaceOutsideCode(content, (segment) =>
    segment.replace(PERSON_LINK_RE, (match, ...rest) => {
      const { label, id } = rest.at(-1) as { label?: string; id?: string };
      if (!label || !id) return match;
      remember(label, id);
      found.push({ label, id });
      return `@${label}`;
    }),
  );
  if (owner) {
    if (found.length) chosen.set(owner, found.slice(-50));
    else chosen.delete(owner);
  }
  return next;
};

export function serializeMentions(text: string, owner?: object) {
  if (!text.includes("@") || !known.size) return text;
  const labels = [...known.keys()]
    .filter((label) => text.includes(`@${label}`))
    .sort((a, b) => b.length - a.length);
  if (!labels.length) return text;
  const escaped = labels.map((v) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const pattern = new RegExp(`(?<![${WORD_CLASS}@])@(${escaped})(?![${WORD_CLASS}])`, "gu");
  const picks = new Map<string, string[]>();
  for (const entry of chosen.get(owner ?? {}) ?? [])
    picks.set(entry.label, [...(picks.get(entry.label) ?? []), entry.id]);
  const used = new Map<string, number>();
  return replaceOutsideCode(text, (segment) =>
    segment.replace(pattern, (match, label: string) => {
      const ids = [...(known.get(label) ?? [])];
      const count = used.get(label) ?? 0;
      used.set(label, count + 1);
      const id = ids.length === 1 ? ids[0] : (picks.get(label)?.[count] ?? "");
      return id ? `[@${label}](kabiro-person:${id})` : match;
    }),
  );
}

export function mentionEndingAt(text: string, caret: number) {
  const before = text.slice(0, caret);
  let longest = 0;
  for (const label of known.keys()) {
    const token = `@${label}`;
    if (token.length <= longest || !before.endsWith(token)) continue;
    const start = before.length - token.length;
    if (start === 0 || !WORD_OR_AT.test(before[start - 1] ?? "")) longest = token.length;
  }
  return longest;
}

export const ACCEPTED_ATTACHMENTS = ".png,.jpg,.jpeg,.webp,.pdf,.docx,.txt,.md,.markdown";
export const ACCEPTED_IMAGES = ".png,.jpg,.jpeg,.webp";

export type AttachmentPrivacy = "save" | "autosave" | "send" | "personal" | "create" | "feedback";
export type UploadDraft = {
  busy: boolean;
  status: string;
  error: string;
  files: AttachmentSummary[];
};

const emptyDraft = (): UploadDraft => ({ busy: false, status: "", error: "", files: [] });
export type UploadDraftRegistry = ReturnType<typeof createUploadDraftRegistry>;

export function createUploadDraftRegistry() {
  const [drafts, setDrafts] = createSignal<Record<string, UploadDraft>>({});
  return {
    get: (key: string) => drafts()[key] ?? emptyDraft(),
    update: (key: string, patch: Partial<UploadDraft>) =>
      setDrafts((cur) => ({ ...cur, [key]: { ...(cur[key] ?? emptyDraft()), ...patch } })),
    clear: (key: string) =>
      setDrafts((cur) => {
        const { [key]: _, ...rest } = cur;
        return rest;
      }),
  };
}

export const formatFileSize = (bytes: number): string =>
  bytes < 1024
    ? `${bytes} B`
    : bytes >= 1024 * 1024
      ? `${+(bytes / 1024 / 1024).toFixed(1)} MiB`
      : `${Math.max(1, Math.ceil(bytes / 1024))} KiB`;

const FILE_TYPES: Record<string, AttachmentInput["mediaType"]> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  txt: "text/plain",
  md: "text/markdown",
  markdown: "text/markdown",
};

export const detectAttachmentFileType = (file: File) =>
  FILE_TYPES[file.name.split(".").at(-1)?.toLowerCase() ?? ""];
