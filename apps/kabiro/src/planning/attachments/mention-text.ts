import { createSignal } from "solid-js";
import type { AttachmentInput, AttachmentSummary } from "#domain/conversation";
import { mentionText } from "#domain/ticket";
import type { getAttachmentUsage } from "../../platform/server-functions/attachments";
import type { ServerValue } from "../../platform/server-functions/result";

// Composers show "@Name" while the stored Markdown keeps the exact person link.
// Mentions the person chose (or restored from saved content) are remembered by
// label so the visible text can be turned back into the link form on send.
const codeOrLink =
  /(?<!`)(?<ticks>`+)(?!`)[\s\S]*?(?<!`)\k<ticks>(?!`)|(?:^|\n)[ \t]*(?<fence>`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]*\k<fence>[ \t]*(?=\n|$)|$)|\[@(?<label>[^\]\n]+)\]\(kabiro-person:(?<id>[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\)/gi;
const known = new Map<string, Set<string>>();
const chosen = new WeakMap<object, Array<{ label: string; id: string }>>();
const word = "\\p{L}\\p{N}_";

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

function mentionLabel(person: { id: string; name: string }) {
  return /^\[@([^\]]*)\]/.exec(mentionText(person))?.[1] ?? "Member";
}

/** Records a person the user picked in a composer and returns the visible text to insert. */
export function chooseMention(person: { id: string; name: string }, owner: object) {
  const label = mentionLabel(person);
  remember(label, person.id, owner);
  return `@${label}`;
}

/** Visible composer text for stored Markdown. Links in code stay literal. */
export function readableMentions(content: string, owner?: object) {
  return content.replace(codeOrLink, (match, ...rest) => {
    const groups = rest.at(-1) as { label?: string; id?: string };
    if (!groups.label || !groups.id) return match;
    remember(groups.label, groups.id, owner);
    return `@${groups.label}`;
  });
}

function escapeLabel(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Stored Markdown for visible composer text. Only remembered, unambiguous names become links. */
export function serializeMentions(text: string, owner?: object) {
  if (!text.includes("@") || !known.size) return text;
  const labels = [...known.keys()].filter((label) => text.includes(`@${label}`));
  if (!labels.length) return text;
  labels.sort((a, b) => b.length - a.length);
  const pattern = new RegExp(
    `(?<![${word}@])@(${labels.map(escapeLabel).join("|")})(?![${word}])`,
    "gu",
  );
  const picks = new Map<string, string[]>();
  for (const entry of chosen.get(owner ?? {}) ?? [])
    picks.set(entry.label, [...(picks.get(entry.label) ?? []), entry.id]);
  const used = new Map<string, number>();
  const plain =
    /(?<!`)(?<ticks>`+)(?!`)[\s\S]*?(?<!`)\k<ticks>(?!`)|(?:^|\n)[ \t]*(?<fence>`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]*\k<fence>[ \t]*(?=\n|$)|$)/g;
  let result = "";
  let index = 0;
  const convert = (segment: string) =>
    segment.replace(pattern, (match, label: string) => {
      const ids = [...(known.get(label) ?? [])];
      const count = used.get(label) ?? 0;
      used.set(label, count + 1);
      const id = ids.length === 1 ? ids[0] : (picks.get(label)?.[count] ?? "");
      return id ? `[@${label}](kabiro-person:${id})` : match;
    });
  for (const code of text.matchAll(plain)) {
    result += convert(text.slice(index, code.index)) + code[0];
    index = code.index + code[0].length;
  }
  return result + convert(text.slice(index));
}

/** Length of a whole mention that ends exactly at the caret, for atomic deletion. */
export function mentionEndingAt(text: string, caret: number) {
  const before = text.slice(0, caret);
  let longest = 0;
  for (const label of known.keys()) {
    const token = `@${label}`;
    if (token.length <= longest || !before.endsWith(token)) continue;
    const start = before.length - token.length;
    if (start === 0 || !new RegExp(`[${word}@]`, "u").test(before[start - 1] ?? ""))
      longest = token.length;
  }
  return longest;
}

export const ACCEPTED_ATTACHMENTS = ".png,.jpg,.jpeg,.webp,.pdf,.docx,.txt,.md,.markdown";
export const ACCEPTED_IMAGES = ".png,.jpg,.jpeg,.webp";
export const BUSY_UPLOAD_MESSAGE = "A file is still uploading. Add the next file when it finishes.";

export type AttachmentPrivacy = "save" | "autosave" | "send" | "personal" | "create" | "feedback";
export type AttachmentLimits = ServerValue<ReturnType<typeof getAttachmentUsage>>["limits"];

export type LimitsState =
  | { kind: "loading" }
  | { kind: "ready"; limits: AttachmentLimits }
  | { kind: "unavailable" };

export type FileTransferState =
  | { kind: "queued" }
  | { kind: "preparing" }
  | { kind: "uploading"; loaded?: number | undefined; total?: number | undefined }
  | { kind: "processing" }
  | { kind: "ready" }
  | { kind: "failed" }
  | { kind: "waiting" };

export type FileTransfer = {
  key: string;
  name: string;
  state: FileTransferState;
};

export type UploadPhase =
  | { kind: "idle"; status?: string | undefined; error?: string | undefined }
  | { kind: "uploading"; status: string; error?: string | undefined }
  | { kind: "retryable"; error: string; retryFiles: File[] };

export type UploadDraft = {
  phase: UploadPhase;
  files: AttachmentSummary[];
  queued: AttachmentSummary[];
  attempts: Map<string, string>;
  transfers: FileTransfer[];
};

function emptyUploadDraft(): UploadDraft {
  return {
    phase: { kind: "idle" },
    files: [],
    queued: [],
    attempts: new Map(),
    transfers: [],
  };
}

export function isDraftBusy(draft: UploadDraft): boolean {
  return draft.phase.kind === "uploading";
}

export function draftStatus(draft: UploadDraft, hasPreparedFiles: boolean): string {
  if (!isDraftBusy(draft) && !hasPreparedFiles) return "";
  if (draft.phase.kind === "uploading") return draft.phase.status;
  if (draft.phase.kind === "idle") return draft.phase.status ?? "";
  return "";
}

export function draftError(draft: UploadDraft): string {
  return draft.phase.error ?? "";
}

export function draftRetryFiles(draft: UploadDraft): File[] {
  return draft.phase.kind === "retryable" ? draft.phase.retryFiles : [];
}

export type UploadDraftRegistry = ReturnType<typeof createUploadDraftRegistry>;

export function createUploadDraftRegistry() {
  const [drafts, setDrafts] = createSignal<Record<string, UploadDraft>>({});
  return {
    get: (key: string) => drafts()[key] ?? emptyUploadDraft(),
    update(key: string, patch: Partial<UploadDraft>) {
      setDrafts((current) => ({
        ...current,
        [key]: { ...(current[key] ?? emptyUploadDraft()), ...patch },
      }));
    },
    patchPhase(key: string, updater: (phase: UploadPhase) => UploadPhase) {
      setDrafts((current) => {
        const draft = current[key] ?? emptyUploadDraft();
        return { ...current, [key]: { ...draft, phase: updater(draft.phase) } };
      });
    },
    setError(key: string, error: string) {
      this.patchPhase(key, (phase) => ({ ...phase, error }));
    },
    clear(key: string) {
      setDrafts((current) => {
        const next = { ...current };
        delete next[key];
        return next;
      });
    },
  };
}

export function endSentence(text: string): string {
  return /[.!?]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`;
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return bytes >= 1024 * 1024
    ? `${+(bytes / 1024 / 1024).toFixed(1)} MiB`
    : `${Math.max(1, Math.ceil(bytes / 1024))} KiB`;
}

export function formatFileUsage(bytes: number, maximum: number): string {
  const mib = 1024 * 1024;
  if (maximum < mib) return `${formatFileSize(bytes)} / ${formatFileSize(maximum)}`;
  const used = bytes > 0 && bytes < mib / 10 ? "<0.1" : `${+(bytes / mib).toFixed(1)}`;
  return `${used} / ${formatFileSize(maximum)}`;
}

export function detectAttachmentFileType(file: File): AttachmentInput["mediaType"] | undefined {
  const extension = file.name.split(".").at(-1)?.toLowerCase();
  return (
    {
      png: "image/png",
      jpg: "image/jpeg",
      jpeg: "image/jpeg",
      webp: "image/webp",
      pdf: "application/pdf",
      docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      txt: "text/plain",
      md: "text/markdown",
      markdown: "text/markdown",
    } as Record<string, AttachmentInput["mediaType"]>
  )[extension ?? ""];
}

export function formatSizeRestrictions(state: LimitsState, isMessage: boolean): string {
  if (state.kind === "ready")
    return ` · ${formatFileSize(state.limits.fileBytes)} per file${isMessage ? ` · ${formatFileSize(state.limits.messageBytes)} total` : ""}`;
  return state.kind === "unavailable" ? " · Size limits unavailable" : " · Loading size limits…";
}

export function formatPrivacyNotice(
  privacy: AttachmentPrivacy | undefined,
  draftId: string | undefined,
): string {
  const boundary = privacy ?? (draftId ? "create" : "save");
  return {
    save: "Saving this document shares its files with the Project.",
    autosave: "Changes save automatically and share files with the Project.",
    send: "New files stay private until this message is sent.",
    personal: "Only you can access these files, including after sending.",
    create: "New files stay private until this Ticket is created.",
    feedback: "New files stay private until this feedback is saved.",
  }[boundary];
}

export function formatSelectionSummary(input: {
  count: number;
  queuedCount: number;
  uploaded: AttachmentSummary[];
  limitsState: LimitsState;
  sizeRestrictions: string;
}): string {
  if (!input.count)
    return input.queuedCount
      ? `${input.queuedCount} ready to attach`
      : input.sizeRestrictions.replace(/^ · /, "");
  const bytes = input.uploaded.reduce((sum, file) => sum + file.bytes, 0);
  const maximum = input.limitsState.kind === "ready" ? input.limitsState.limits : undefined;
  const details =
    input.uploaded.length < input.count
      ? "Loading details…"
      : maximum
        ? formatFileUsage(bytes, maximum.messageBytes)
        : formatFileSize(bytes);
  return `${input.count} ${input.count === 1 ? "file" : "files"} · ${details}${input.queuedCount ? ` · ${input.queuedCount} ready to attach` : ""}`;
}
