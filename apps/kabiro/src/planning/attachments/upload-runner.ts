import { createSignal } from "solid-js";
import {
  type AttachmentSummary,
  attachmentIDs,
  attachmentMarkdown,
  attachmentSummary,
  attachmentURL,
  attachmentLimits as defaultAttachmentLimits,
} from "#domain/conversation";
import type { BootstrapAttachmentLimits } from "../../app/bootstrap/contracts";
import { formatPlural, type TranslationKey, t } from "../../app/i18n/client";
import { createLiveQuery } from "../../app/realtime/reads";
import { beginAttachment, getAttachmentMetadata } from "../../platform/server-functions/planning";
import { apiUpload } from "../../shared/api-client";
import { plainErrorMessage } from "../../shared/command-error";
import {
  type AttachmentLimits,
  type AttachmentPrivacy,
  BUSY_UPLOAD_MESSAGE,
  detectAttachmentFileType,
  endSentence,
  type FileTransfer,
  type FileTransferState,
  formatFileSize,
  formatFileUsage,
  type UploadDraftRegistry,
} from "./mention-text";

export const DEFAULT_ATTACHMENT_LIMITS: BootstrapAttachmentLimits = {
  ...defaultAttachmentLimits,
  configured: true,
};
const DROP_OUTLINE_CLASSES = ["outline-2", "outline-dashed", "outline-focus", "outline-offset-1"];
export const PRIVACY_KEYS: Record<AttachmentPrivacy, TranslationKey> = {
  save: "common.attachmentPrivacySave",
  autosave: "common.attachmentPrivacyAutosave",
  send: "common.attachmentPrivacySend",
  personal: "common.attachmentPrivacyPersonal",
  create: "common.attachmentPrivacyCreate",
  feedback: "common.attachmentPrivacyFeedback",
};
export const TRANSFER_KEYS: Record<FileTransferState["kind"], TranslationKey> = {
  queued: "common.chatActivityQueued",
  preparing: "common.attachmentTransferPreparing",
  uploading: "common.attachmentTransferUploading",
  processing: "common.attachmentPreparingFile",
  ready: "common.attachmentReady",
  failed: "common.attachmentTransferFailed",
  waiting: "common.attachmentTransferWaiting",
};

export function formatSizeRestrictions(limits: AttachmentLimits, isMessage: boolean): string {
  const fileSize = formatFileSize(limits.fileBytes);
  return isMessage
    ? t("common.attachmentSizePerFileTotal", {
        fileSize,
        totalSize: formatFileSize(limits.messageBytes),
      })
    : t("common.attachmentSizePerFile", { fileSize });
}

export function localizedSelectionSummary(
  count: number,
  queuedCount: number,
  uploaded: AttachmentSummary[],
  limits: AttachmentLimits,
  sizeRestrictions: string,
): string {
  if (!count)
    return queuedCount
      ? t("common.attachmentReadyToAttach", { count: queuedCount })
      : sizeRestrictions.replace(/^ · /, "");
  const details =
    uploaded.length < count
      ? t("common.attachmentLoadingDetails")
      : formatFileUsage(
          uploaded.reduce((sum, f) => sum + f.bytes, 0),
          limits.messageBytes,
        );
  const countLabel = formatPlural(count, {
    one: "common.attachmentFileOne",
    other: "common.attachmentFileOther",
  });
  return t(queuedCount ? "common.attachmentSummaryWithQueued" : "common.attachmentSummary", {
    countLabel,
    details,
    queuedCount,
  });
}

function validateCandidate(file: File, limits: AttachmentLimits, isMessage: boolean, used: number) {
  if (file.size === 0) return { error: "The file is empty." };
  if (file.size > limits.fileBytes)
    return { error: `Each file must be at most ${formatFileSize(limits.fileBytes)}.` };
  const mediaType = detectAttachmentFileType(file);
  if (!mediaType) return { error: "Use PNG, JPEG, WebP, PDF, DOCX, TXT or Markdown." };
  if (isMessage && used + file.size > limits.messageBytes)
    return {
      error: `Attachments must total at most ${formatFileSize(limits.messageBytes)} per message.`,
    };
  return { mediaType };
}

async function sha256Hex(bytes: ArrayBuffer) {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
    .map((v) => v.toString(16).padStart(2, "0"))
    .join("");
}

async function uploadOne(
  file: File,
  mediaType: NonNullable<ReturnType<typeof detectAttachmentFileType>>,
  ctx: {
    projectId: string;
    draftId: string | undefined;
    key: string;
    drafts: UploadDraftRegistry;
    attempts: Map<string, string>;
    idx: number;
    setTransfer(idx: number, state: FileTransferState): void;
    setStatus(status: string): void;
    insert(md: string): void;
    isActive(): boolean;
  },
): Promise<number> {
  const { projectId, draftId, key, drafts, attempts, idx } = ctx;
  ctx.setStatus(`Preparing upload for ${file.name}…`);
  const bytes = await file.arrayBuffer();
  const sha256 = await sha256Hex(bytes);
  const attemptKey = `${projectId}:${file.name}:${sha256}`;
  const id = attempts.get(attemptKey) ?? crypto.randomUUID();
  attempts.set(attemptKey, id);
  const initial = await beginAttachment({
    data: [
      {
        id,
        projectId,
        name: file.name,
        mediaType,
        bytes: file.size,
        sha256,
        ...(draftId ? { draftId } : {}),
      },
    ],
  });
  ctx.setTransfer(idx, { kind: "uploading" });
  ctx.setStatus(`Uploading ${file.name}…`);
  const ready =
    initial.state === "ready"
      ? initial
      : await apiUpload(attachmentSummary, attachmentURL(id), {
          body: bytes,
          mediaType,
          onProgress: (loaded, total) => ctx.setTransfer(idx, { kind: "uploading", loaded, total }),
          onTransferred: () => {
            ctx.setTransfer(idx, { kind: "processing" });
            ctx.setStatus(`Preparing ${file.name} for agent context…`);
          },
        });
  if (ready.state !== "ready")
    throw new Error(
      ready.failure ?? "File processing is not confirmed. Retry the same file request.",
    );
  const cur = drafts.get(key);
  const active = ctx.isActive();
  if (active) ctx.insert(attachmentMarkdown(ready));
  attempts.delete(attemptKey);
  ctx.setTransfer(idx, { kind: "ready" });
  drafts.update(key, {
    files: [...cur.files.filter((i) => i.id !== ready.id), ready],
    queued: active ? cur.queued : [...cur.queued, ready],
    phase:
      cur.phase.kind === "uploading"
        ? { ...cur.phase, status: `${file.name} is ready.` }
        : { kind: "uploading", status: `${file.name} is ready.` },
  });
  return ready.bytes;
}

export async function executeAttachmentUpload(input: {
  files: File[];
  retry: boolean;
  projectId: string;
  draftId: string | undefined;
  key: string;
  isMessage: boolean;
  content: string;
  limits: BootstrapAttachmentLimits;
  drafts: UploadDraftRegistry;
  beginScopeUpload?: (() => () => void) | undefined;
  prepare(): (markdown: string) => void;
  isActive(): boolean;
  onFinished(): void;
}): Promise<void> {
  const { files, retry, projectId, draftId, key, isMessage, limits, drafts } = input;
  const insert = input.prepare();
  const finish = input.beginScopeUpload?.();
  const attempts = retry ? new Map(drafts.get(key).attempts) : new Map<string, string>();
  const transfers: FileTransfer[] = files.map((f) => ({
    key: crypto.randomUUID(),
    name: f.name,
    state: { kind: "queued" },
  }));
  const setTransfer = (idx: number, state: FileTransferState) => {
    const cur = transfers[idx];
    if (!cur) return;
    transfers[idx] = { ...cur, state };
    drafts.update(key, { transfers: [...transfers] });
  };
  const setStatus = (status: string) =>
    drafts.patchPhase(key, (p) =>
      p.kind === "uploading" ? { ...p, status } : { kind: "uploading", status },
    );

  let currentFile = 0;
  const rejected: string[] = [];
  drafts.update(key, { phase: { kind: "uploading", status: "" }, attempts, transfers });
  try {
    if (!limits.configured)
      throw new Error(
        "Kabiro file storage is unavailable. Ask your administrator to check the installation's storage service.",
      );
    let messageBytes = isMessage
      ? (
          await Promise.all(
            attachmentIDs(input.content).map(
              (id) =>
                drafts.get(key).files.find((i) => i.id === id) ??
                getAttachmentMetadata({ data: [id] }),
            ),
          )
        ).reduce((sum, i) => sum + i.bytes, 0)
      : 0;
    for (const [idx, file] of files.entries()) {
      currentFile = idx;
      setTransfer(idx, { kind: "preparing" });
      const check = validateCandidate(file, limits, isMessage, messageBytes);
      if ("error" in check) {
        setTransfer(idx, { kind: "failed" });
        rejected.push(`${file.name} was not attached. ${check.error}`);
        drafts.setError(
          key,
          `${rejected.join(" ")} Your text and earlier attachments are unchanged.`,
        );
        continue;
      }
      messageBytes += await uploadOne(file, check.mediaType, {
        projectId,
        draftId,
        key,
        drafts,
        attempts,
        idx,
        setTransfer,
        setStatus,
        insert,
        isActive: input.isActive,
      });
    }
  } catch (cause) {
    for (let i = currentFile; i < transfers.length; i++)
      setTransfer(i, i === currentFile ? { kind: "failed" } : { kind: "waiting" });
    const message = `${files[currentFile]?.name ?? "File"} was not attached. ${endSentence(
      cause instanceof Error
        ? plainErrorMessage(cause.message)
        : "Upload failed. Choose the file again to retry.",
    )} Your text and earlier attachments are unchanged.`;
    drafts.update(key, {
      phase: attempts.size
        ? { kind: "retryable", error: message, retryFiles: files.slice(currentFile) }
        : { kind: "idle", error: message },
    });
  } finally {
    finish?.();
    insert("");
    drafts.patchPhase(key, (p) => {
      const cleaned = p.error === BUSY_UPLOAD_MESSAGE ? "" : p.error;
      if (p.kind === "uploading") return { kind: "idle", status: p.status, error: cleaned };
      return cleaned !== p.error ? { ...p, error: cleaned ?? "" } : p;
    });
    input.onFinished();
  }
}

export function bindAttachmentFormEvents(input: {
  root: HTMLDivElement;
  target: HTMLElement | undefined;
  onDragging(dragging: boolean): void;
  onFiles(files: File[]): void;
  onSubmit(event: Event): void;
  onReset(): void;
}): () => void {
  const bound = input.target ?? input.root.closest("form")?.querySelector("textarea") ?? undefined;
  const form = input.root.closest("form");
  const host = input.root.closest("form, .rich-editor-host");
  const setDragging = (active: boolean) => {
    for (const cls of DROP_OUTLINE_CLASSES) host?.classList.toggle(cls, active);
    input.onDragging(active);
  };
  const listeners = {
    drop: (e: DragEvent) => {
      const files = [...(e.dataTransfer?.files ?? [])];
      if (!files.length) return;
      e.preventDefault();
      e.stopPropagation();
      setDragging(false);
      input.onFiles(files);
    },
    paste: (e: ClipboardEvent) => {
      const files = [...(e.clipboardData?.files ?? [])];
      if (!files.length) return;
      e.preventDefault();
      input.onFiles(files);
    },
    dragover: (e: DragEvent) => {
      if (e.dataTransfer?.types.includes("Files")) {
        e.preventDefault();
        setDragging(true);
      }
    },
    dragleave: (e: DragEvent) => {
      if (!(e.relatedTarget instanceof Node) || !bound?.contains(e.relatedTarget))
        setDragging(false);
    },
  };
  for (const [ev, fn] of Object.entries(listeners))
    bound?.addEventListener(ev, fn as EventListener);
  form?.addEventListener("submit", input.onSubmit, true);
  form?.addEventListener("reset", input.onReset);
  return () => {
    host?.classList.remove(...DROP_OUTLINE_CLASSES);
    for (const [ev, fn] of Object.entries(listeners))
      bound?.removeEventListener(ev, fn as EventListener);
    form?.removeEventListener("submit", input.onSubmit, true);
    form?.removeEventListener("reset", input.onReset);
  };
}

export function useMissingAttachmentMetadata(
  drafts: UploadDraftRegistry,
  identity: () => string,
  ids: () => string[],
  compact: () => boolean | undefined,
) {
  const [failed, setFailed] = createSignal<ReadonlySet<string>>(new Set());
  createLiveQuery<AttachmentSummary, { key: string; id: string }>({
    scope: () => {
      if (compact()) return undefined;
      const key = identity();
      const known = drafts.get(key).files;
      const id = ids().find((x) => !known.some((f) => f.id === x) && !failed().has(`${key}:${x}`));
      return id ? { key, id } : undefined;
    },
    staleCacheKey: ({ id }) => `attachment:meta:${id}`,
    readSource: () => null,
    fetch: ({ id }, signal) => getAttachmentMetadata({ data: [id], ...(signal ? { signal } : {}) }),
    fallbackError: "unavailable",
    onSuccess: (file, { key, id }) => {
      const cur = drafts.get(key);
      if (!cur.files.some((i) => i.id === id)) drafts.update(key, { files: [...cur.files, file] });
    },
    onError: (_cause, { key, id }) => {
      const req = `${key}:${id}`;
      setFailed((prev) => (prev.has(req) ? prev : new Set([...prev, req])));
      drafts.setError(key, t("common.attachmentDetailsUnavailable"));
    },
  });
}
