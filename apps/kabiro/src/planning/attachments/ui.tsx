import type { JSX } from "@solidjs/web";
import {
  createContext,
  createSignal,
  createUniqueId,
  For,
  onCleanup,
  onSettled,
  Show,
  useContext,
} from "solid-js";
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
import { createAsyncRead } from "../../app/realtime/reads";
import { Feedback } from "../../app/ui/feedback";
import { Icon } from "../../app/ui/icon";
import { AttachmentPendingProvider } from "../../app/ui/workspace-actions";
import { beginAttachment, getAttachmentMetadata } from "../../platform/server-functions/planning";
import { apiUpload } from "../../shared/api-client";
import { plainErrorMessage } from "../../shared/command-error";
import { endSentence } from "../local-draft";
import {
  appendAttachmentMarkdown,
  appendTextareaAttachment,
  readAttachmentContent,
  removeAttachmentMarkdown,
  removeTextareaAttachment,
  restoreAttachmentContent,
} from "./composer";
import {
  ACCEPTED_ATTACHMENTS,
  ACCEPTED_IMAGES,
  type AttachmentLimits,
  type AttachmentPrivacy,
  createUploadDraftRegistry,
  detectAttachmentFileType,
  draftError,
  draftRetryFiles,
  draftStatus,
  type FileTransfer,
  type FileTransferState,
  formatFileSize,
  formatFileUsage,
  isDraftBusy,
  type UploadDraftRegistry,
} from "./mention-text";

const DEFAULT_ATTACHMENT_LIMITS: BootstrapAttachmentLimits = {
  ...defaultAttachmentLimits,
  configured: true,
};
const DROP_OUTLINE_CLASSES = ["outline-2", "outline-dashed", "outline-focus", "outline-offset-1"];
const PRIVACY_KEYS: Record<AttachmentPrivacy, TranslationKey> = {
  save: "common.attachmentPrivacySave",
  autosave: "common.attachmentPrivacyAutosave",
  send: "common.attachmentPrivacySend",
  personal: "common.attachmentPrivacyPersonal",
  create: "common.attachmentPrivacyCreate",
  feedback: "common.attachmentPrivacyFeedback",
};
const TRANSFER_KEYS: Record<FileTransferState["kind"], TranslationKey> = {
  queued: "common.chatActivityQueued",
  preparing: "common.attachmentTransferPreparing",
  uploading: "common.attachmentTransferUploading",
  processing: "common.attachmentPreparingFile",
  ready: "common.attachmentReady",
  failed: "common.attachmentTransferFailed",
  waiting: "common.attachmentTransferWaiting",
};

const sha256Hex = async (bytes: ArrayBuffer) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
    .map((v) => v.toString(16).padStart(2, "0"))
    .join("");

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

function localizedSelectionSummary(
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

async function runUploadBatch(input: {
  files: File[];
  retry: boolean;
  projectId: string;
  draftId: string | undefined;
  key: string;
  isMessage: boolean;
  content: string;
  limits: BootstrapAttachmentLimits;
  drafts: UploadDraftRegistry;
  beginScopeUpload: () => () => void;
  prepare(): (markdown: string) => void;
  isActive(): boolean;
  onFinished(): void;
}): Promise<void> {
  const { files, retry, projectId, draftId, key, isMessage, limits, drafts } = input;
  const insert = input.prepare();
  const finish = input.beginScopeUpload();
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

  async function uploadOne(
    file: File,
    mediaType: NonNullable<ReturnType<typeof detectAttachmentFileType>>,
    idx: number,
  ) {
    setStatus(`Preparing upload for ${file.name}…`);
    const bytes = await file.arrayBuffer();
    const sha256 = await sha256Hex(bytes);
    const attemptKey = `${projectId}:${file.name}:${sha256}`;
    const id = attempts.get(attemptKey) ?? crypto.randomUUID();
    attempts.set(attemptKey, id);
    const initial = await beginAttachment({
      data: {
        id,
        projectId,
        name: file.name,
        mediaType,
        bytes: file.size,
        sha256,
        ...(draftId ? { draftId } : {}),
      },
    });
    setTransfer(idx, { kind: "uploading" });
    setStatus(`Uploading ${file.name}…`);
    const ready =
      initial.state === "ready"
        ? initial
        : await apiUpload(attachmentSummary, attachmentURL(id), {
            body: bytes,
            mediaType,
            onProgress: (loaded, total) => setTransfer(idx, { kind: "uploading", loaded, total }),
            onTransferred: () => {
              setTransfer(idx, { kind: "processing" });
              setStatus(`Preparing ${file.name} for agent context…`);
            },
          });
    if (ready.state !== "ready")
      throw new Error(
        ready.failure ?? "File processing is not confirmed. Retry the same file request.",
      );
    const cur = drafts.get(key);
    const active = input.isActive();
    if (active) insert(attachmentMarkdown(ready));
    attempts.delete(attemptKey);
    setTransfer(idx, { kind: "ready" });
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
                getAttachmentMetadata({ data: id }),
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
      messageBytes += await uploadOne(file, check.mediaType, idx);
    }
  } catch (cause) {
    for (let i = currentFile; i < transfers.length; i++)
      setTransfer(i, i === currentFile ? { kind: "failed" } : { kind: "waiting" });
    const reason =
      cause instanceof Error
        ? plainErrorMessage(cause.message)
        : "Upload failed. Choose the file again to retry.";
    const message = `${files[currentFile]?.name ?? "File"} was not attached. ${endSentence(reason)} Your text and earlier attachments are unchanged.`;
    drafts.update(key, {
      phase: attempts.size
        ? { kind: "retryable", error: message, retryFiles: files.slice(currentFile) }
        : { kind: "idle", error: message },
    });
  } finally {
    finish();
    insert("");
    drafts.patchPhase(key, (p) => {
      const cleaned = p.error === t("common.attachmentBusyUpload") ? "" : p.error;
      return p.kind === "uploading"
        ? { kind: "idle", status: p.status, error: cleaned }
        : cleaned !== p.error
          ? { ...p, error: cleaned ?? "" }
          : p;
    });
    input.onFinished();
  }
}

function bindAttachmentFormEvents(input: {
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

type AttachmentScopeValue = {
  projectId(): string | undefined;
  identity(): string;
  limits(): BootstrapAttachmentLimits;
  begin(): () => void;
  drafts: UploadDraftRegistry;
};
const AttachmentScope = createContext<AttachmentScopeValue>();

export function AttachmentProvider(props: {
  projectId: string | undefined;
  scopeKey?: string;
  limits?: BootstrapAttachmentLimits | undefined;
  children: JSX.Element;
}) {
  const [uploads, setUploads] = createSignal(0);
  const drafts = createUploadDraftRegistry();
  let alive = true;
  onCleanup(() => {
    alive = false;
  });
  return (
    <AttachmentScope
      value={{
        projectId: () => props.projectId,
        identity: () => props.scopeKey ?? props.projectId ?? "",
        limits: () => props.limits ?? DEFAULT_ATTACHMENT_LIMITS,
        drafts,
        begin: () => {
          setUploads((v) => v + 1);
          return () => alive && setUploads((v) => v - 1);
        },
      }}
    >
      <AttachmentPendingProvider pending={() => uploads() > 0}>
        {props.children}
      </AttachmentPendingProvider>
    </AttachmentScope>
  );
}

export type AttachmentPickerHandle = {
  choose(imagesOnly?: boolean): void;
  upload(files: File[]): void;
};

export function AttachmentPicker(props: {
  target?(): HTMLElement | undefined;
  prepare(): (markdown: string) => void;
  draftId?: string | undefined;
  scopeKey?: string | undefined;
  fieldKey?: string | undefined;
  content?: string | undefined;
  privacy?: AttachmentPrivacy;
  disabled?: boolean | undefined;
  compact?: boolean;
  textEntry?: JSX.Element;
  remove?(id: string): void;
  ref?(handle: AttachmentPickerHandle | undefined): void;
}) {
  const helpID = `attachment-help-${createUniqueId()}`;
  const scope = useContext(AttachmentScope);
  const drafts = scope.drafts;
  const identity = () =>
    JSON.stringify([
      scope.projectId(),
      props.scopeKey ?? scope.identity(),
      props.draftId ?? null,
      props.fieldKey ?? null,
    ]);
  const draft = () => drafts.get(identity());
  const busy = () => isDraftBusy(draft());
  const blocked = () => Boolean(props.disabled || busy());
  const ids = () => attachmentIDs(props.content ?? "");
  const uploaded = () => draft().files.filter((f) => ids().includes(f.id));
  const prepared = () => (props.compact ? draft().queued : [...uploaded(), ...draft().queued]);
  const [dragging, setDragging] = createSignal(false);
  const [failedMeta, setFailedMeta] = createSignal<ReadonlySet<string>>(new Set());

  const isMsg = () => ["send", "personal", "feedback"].includes(props.privacy ?? "save");
  const sizeRestrictions = () => {
    const fileSize = formatFileSize(scope.limits().fileBytes);
    return isMsg()
      ? t("common.attachmentSizePerFileTotal", {
          fileSize,
          totalSize: formatFileSize(scope.limits().messageBytes),
        })
      : t("common.attachmentSizePerFile", { fileSize });
  };
  const privacy = () => t(PRIVACY_KEYS[props.privacy ?? (props.draftId ? "create" : "save")]);
  const summary = () =>
    localizedSelectionSummary(
      ids().length,
      draft().queued.length,
      uploaded(),
      scope.limits(),
      sizeRestrictions(),
    );

  let input: HTMLInputElement | undefined;
  let disposed = false;
  let pickerId: string | undefined;
  let submittedId: string | undefined;
  let unbindEvents: (() => void) | undefined;

  createAsyncRead<AttachmentSummary, { key: string; id: string }>({
    scope: () => {
      if (props.compact) return undefined;
      const key = identity();
      const known = drafts.get(key).files;
      const id = ids().find(
        (x) => !known.some((f) => f.id === x) && !failedMeta().has(`${key}:${x}`),
      );
      return id ? { key, id } : undefined;
    },
    fetch: ({ id }, signal) => getAttachmentMetadata({ data: id, ...(signal ? { signal } : {}) }),
    fallbackError: "unavailable",
    onSuccess: (file, { key, id }) => {
      const cur = drafts.get(key);
      if (!cur.files.some((i) => i.id === id)) drafts.update(key, { files: [...cur.files, file] });
    },
    onError: (_cause, { key, id }) => {
      const req = `${key}:${id}`;
      setFailedMeta((prev) => (prev.has(req) ? prev : new Set([...prev, req])));
      drafts.setError(key, t("common.attachmentDetailsUnavailable"));
    },
  });

  const declineBusy = () =>
    !props.disabled && busy() && drafts.setError(identity(), t("common.attachmentBusyUpload"));
  async function upload(files: File[], retry = false) {
    if (disposed || !files.length) return;
    if (blocked()) return declineBusy();
    const [projectId, key] = [scope.projectId(), identity()];
    if (!projectId) return drafts.setError(key, t("common.attachmentSelectProjectFirst"));
    await runUploadBatch({
      files,
      retry,
      projectId,
      draftId: props.draftId,
      key,
      isMessage: isMsg(),
      content: props.content ?? "",
      limits: scope.limits(),
      drafts,
      beginScopeUpload: scope.begin,
      prepare: props.prepare,
      isActive: () => !disposed && identity() === key,
      onFinished: () => {
        if (input) input.value = "";
      },
    });
  }
  function choose(imagesOnly = false) {
    if (blocked()) return declineBusy();
    pickerId = identity();
    if (!input) return;
    input.accept = imagesOnly ? ACCEPTED_IMAGES : ACCEPTED_ATTACHMENTS;
    input.click();
  }
  onSettled(() => {
    props.ref?.({ choose, upload: (files) => void upload(files) });
    return () => props.ref?.(undefined);
  });
  onCleanup(() => {
    disposed = true;
    unbindEvents?.();
  });

  const dropQueued = (id: string) =>
    drafts.update(identity(), { queued: draft().queued.filter((i) => i.id !== id) });
  const statusText = () =>
    draftStatus(draft(), Boolean(uploaded().length || draft().queued.length));
  const activeTransfers = () => draft().transfers.filter((f) => f.state.kind !== "ready");

  return (
    <div
      class={[
        "attachment-insert flex flex-wrap items-center gap-2 text-ink min-w-0 font-sans text-sm font-normal leading-[var(--leading-label)] normal-case tracking-normal [&_small]:text-sm [&_small]:font-normal [&_small]:normal-case [&_small]:tracking-normal [&_small]:leading-[var(--leading-label)]",
        props.compact
          ? "attachment-insert-compact py-2 has-[>input:only-child]:p-0 [&:has(>.attachment-toolbar:empty):not(:has(.attachment-files,.inline-error,.attachment-transfer-list,.attachment-drop-hint))]:p-0"
          : "attachment-insert-strip p-0",
        { "attachment-insert-drop": Boolean(dragging()) },
      ]}
      ref={(element) => {
        queueMicrotask(() => {
          if (disposed) return;
          unbindEvents?.();
          unbindEvents = bindAttachmentFormEvents({
            root: element,
            target: props.target?.(),
            onDragging: setDragging,
            onFiles: (files) => void upload(files),
            onSubmit: (event) => {
              if (!busy()) {
                submittedId = identity();
                return;
              }
              event.preventDefault();
              event.stopImmediatePropagation();
              drafts.setError(identity(), t("common.attachmentWaitBeforeSending"));
            },
            onReset: () => {
              drafts.clear(submittedId ?? identity());
              submittedId = undefined;
            },
          });
        });
      }}
    >
      <input
        class="sr-only"
        tabindex="-1"
        type="file"
        name="attachments"
        accept={ACCEPTED_ATTACHMENTS}
        multiple
        ref={input}
        aria-label={t("common.attachmentChooseAria")}
        onChange={(e) => {
          if (pickerId !== undefined && pickerId !== identity()) {
            pickerId = undefined;
            e.currentTarget.value = "";
            return drafts.setError(identity(), t("common.attachmentDestinationChanged"));
          }
          pickerId = undefined;
          void upload([...(e.currentTarget.files ?? [])]);
        }}
        disabled={blocked()}
      />
      <Show when={prepared().length ? identity() : undefined} keyed>
        <div class="attachment-files attachment-strip flex min-w-0 w-full basis-full items-center">
          <ul
            class="attachment-pending-list flex flex-1 flex-nowrap gap-2 m-0 list-none min-w-0 overflow-x-auto overscroll-x-contain p-1 scroll-px-1 [scrollbar-width:thin] [scrollbar-color:var(--line-strong)_transparent] focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-[2px]"
            aria-label={t("common.attachmentPreparedListAria")}
          >
            <For each={prepared()} keyed={(file) => file.id}>
              {(file) => {
                const queued = () => draft().queued.some((i) => i.id === file().id);
                const img = () => file().mediaType.startsWith("image/");
                return (
                  <li
                    class={`attachment-file grid flex-none items-center gap-x-2 gap-y-1 min-w-0 border border-line-default rounded-control bg-input p-1 ${
                      queued()
                        ? "basis-[17rem] grid-cols-[minmax(0,1fr)_auto_auto]"
                        : "basis-[13rem] grid-cols-[minmax(0,1fr)_auto]"
                    }`}
                  >
                    <a
                      class="attachment-file-open group/file-open flex items-center gap-2 min-w-0 text-ink no-underline rounded-xs focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-1"
                      href={attachmentURL(file().id)}
                      target="_blank"
                      rel="noopener noreferrer"
                      download={!img()}
                      aria-label={t(
                        img() ? "common.attachmentOpenImage" : "common.attachmentDownloadFile",
                        { name: file().name },
                      )}
                      title={file().name}
                    >
                      <span class="attachment-file-preview grid place-items-center flex-none basis-8 size-8 rounded-xs overflow-hidden text-river-deep bg-accent [&>img]:size-full [&>img]:object-cover [&>svg]:size-6">
                        <Show when={img()} fallback={<Icon name="file" />}>
                          <img src={attachmentURL(file().id, 0)} alt="" width={48} height={48} />
                        </Show>
                      </span>
                      <span class="attachment-file-details grid grid-cols-[minmax(0,1fr)] gap-0.5 min-w-0">
                        <span class="attachment-file-name overflow-hidden text-ellipsis whitespace-nowrap font-medium group-hover/file-open:underline group-hover/file-open:underline-offset-[0.16em]">
                          {file().name}
                        </span>
                        <small class="flex min-w-0 items-center gap-2 whitespace-nowrap text-ink-muted">
                          <span class="attachment-file-meta min-w-0 overflow-hidden text-ellipsis whitespace-nowrap">
                            {formatFileSize(file().bytes)} ·{" "}
                            {img()
                              ? t("common.attachmentTypeImage")
                              : file().name.split(".").at(-1)?.toUpperCase()}
                          </span>
                          <Show when={file().state === "ready"}>
                            <span
                              class="attachment-file-ready inline-flex flex-none text-success [&>svg]:size-[var(--control-icon-size)]"
                              data-feedback="success"
                            >
                              <Icon name="check" />
                              <span class="sr-only">{t("common.attachmentReady")}</span>
                            </span>
                          </Show>
                        </small>
                      </span>
                    </a>
                    <Show when={queued()}>
                      <button
                        type="button"
                        class="quiet-button attachment-file-attach row-start-1"
                        disabled={blocked()}
                        aria-label={t("common.attachmentAttachPreparedAria", { name: file().name })}
                        onClick={() => {
                          const current = file();
                          const insert = props.prepare();
                          if (!ids().includes(current.id)) insert(attachmentMarkdown(current));
                          insert("");
                          dropQueued(current.id);
                        }}
                      >
                        {t("common.attachmentAttach")}
                      </button>
                    </Show>
                    <Show when={Boolean(props.remove) || queued()}>
                      <button
                        type="button"
                        class="quiet-button attachment-file-remove grid place-items-center min-w-[var(--control-height)] min-h-[var(--control-height)] p-1 max-[480px]:min-w-11 max-[480px]:min-h-11 pointer-coarse:min-w-11 pointer-coarse:min-h-11 [&>svg]:size-[var(--control-icon-size)]"
                        disabled={blocked()}
                        aria-label={t("common.attachmentRemoveAria", { name: file().name })}
                        data-tip={t("common.attachmentRemoveAria", { name: file().name })}
                        onClick={() => {
                          props.remove?.(file().id);
                          dropQueued(file().id);
                        }}
                      >
                        <Icon name="close" />
                      </button>
                    </Show>
                  </li>
                );
              }}
            </For>
          </ul>
        </div>
      </Show>
      <span class="attachment-text-entry block min-w-0 w-full basis-full empty:hidden">
        {props.textEntry}
      </span>
      <div class="attachment-toolbar relative flex flex-wrap items-center gap-2 basis-full min-w-0 empty:hidden">
        <Show when={!props.compact}>
          <button
            type="button"
            class="quiet-button attachment-add inline-flex items-center justify-center gap-2 min-w-[var(--control-height)] px-2 [&>svg]:size-4 max-[480px]:min-w-11 max-[480px]:min-h-11 pointer-coarse:min-w-11 pointer-coarse:min-h-11"
            onClick={() => choose()}
            disabled={blocked()}
            aria-label={t("common.attachmentAddAria")}
            aria-describedby={helpID}
            title={t("common.attachmentAddTitle", {
              sizeRestrictions: sizeRestrictions(),
              privacy: privacy(),
            })}
          >
            <Icon name="attachment" />
            <span class="sr-only">
              {t(busy() ? "common.attachmentPreparingFile" : "common.attachmentAddFile")}
            </span>
          </button>
          <span class="sr-only" id={helpID}>
            {t("common.attachmentSupportedHelp", {
              sizeRestrictions: sizeRestrictions(),
              privacy: privacy(),
            })}
          </span>
        </Show>
        <Show when={dragging()}>
          <small
            class="attachment-drop-hint basis-full text-river-deep font-medium [overflow-wrap:anywhere]"
            role="status"
          >
            {t("common.attachmentDropHint")}
          </small>
        </Show>
        <Show when={statusText()}>
          <small role="status" class="sr-only">
            {statusText()}
          </small>
        </Show>
        <Show when={!props.compact && (ids().length || draft().queued.length)}>
          <small
            class="attachment-count flex-[1_0_11em] min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-ink-muted tabular-nums"
            title={summary()}
          >
            {summary()}
          </small>
        </Show>
      </div>
      <Show when={draftError(draft())}>
        <p class="inline-error basis-full m-0" role="alert">
          {draftError(draft())}
        </p>
      </Show>
      <Show when={draftRetryFiles(draft()).length > 0}>
        <button
          type="button"
          class="quiet-button"
          disabled={blocked()}
          onClick={() => void upload(draftRetryFiles(draft()), true)}
        >
          {t("common.attachmentRetryUpload")}
        </button>
      </Show>
      <Show when={activeTransfers().length > 0}>
        <ul
          class="attachment-transfer-list flex flex-nowrap basis-full gap-2 m-0 p-0 list-none min-w-0 overflow-x-auto [scrollbar-width:thin] [scrollbar-color:var(--line-strong)_transparent]"
          aria-label={t("common.attachmentUploadsAria")}
        >
          <For each={activeTransfers()} keyed={(f) => f.key}>
            {(file) => {
              const kind = () => file().state.kind;
              const prog = () => {
                const s = file().state;
                return s.kind === "uploading" && s.total ? s : undefined;
              };
              return (
                <li class="grid flex-none basis-[13rem] grid-cols-[minmax(0,1fr)] items-center gap-x-3 gap-y-1 max-w-[32rem]">
                  <span class="attachment-transfer-name min-w-0 overflow-hidden text-ellipsis whitespace-nowrap">
                    {file().name}
                  </span>
                  <Feedback
                    class="max-w-[12rem] normal-case tracking-normal"
                    announce={false}
                    state={
                      kind() === "failed"
                        ? "error"
                        : kind() === "waiting" || kind() === "queued"
                          ? "idle"
                          : "pending"
                    }
                    message={t(TRANSFER_KEYS[kind()])}
                  />
                  <Show when={prog()}>
                    {(p) => (
                      <progress
                        class="col-span-full w-full h-1 accent-river-deep"
                        aria-label={t("common.attachmentUploadProgressAria", { name: file().name })}
                        max={p().total}
                        value={p().loaded ?? 0}
                      />
                    )}
                  </Show>
                </li>
              );
            }}
          </For>
        </ul>
      </Show>
    </div>
  );
}

export function TextareaAttachments(props: {
  children?: JSX.Element;
  disabled?: boolean | undefined;
  draftId?: string | undefined;
  scopeKey?: string | undefined;
  privacy?: AttachmentPrivacy;
  content?: string;
  onContentChange?: ((content: string) => void) | undefined;
}) {
  let root: HTMLSpanElement | undefined;
  const [content, setContent] = createSignal("");
  const findTextarea = () =>
    root?.querySelector("textarea") ??
    root?.closest("form")?.querySelector("textarea") ??
    undefined;
  const sync = () => {
    const target = findTextarea();
    setContent(target ? readAttachmentContent(target) : "");
  };

  onSettled(() => {
    const target = findTextarea();
    if (!target) return;
    const reset = () => {
      restoreAttachmentContent(target, "");
      queueMicrotask(sync);
    };
    target.addEventListener("input", sync);
    target.addEventListener("kabiro-attachment-content", sync);
    target.form?.addEventListener("reset", reset);
    if (props.content !== undefined) restoreAttachmentContent(target, props.content);
    sync();
    return () => {
      target.removeEventListener("input", sync);
      target.removeEventListener("kabiro-attachment-content", sync);
      target.form?.removeEventListener("reset", reset);
    };
  });

  return (
    <span class="attachment-composer block min-w-0 w-full basis-full" ref={root}>
      <AttachmentPicker
        textEntry={props.children}
        target={() => root?.closest("form") ?? undefined}
        disabled={props.disabled}
        draftId={props.draftId}
        scopeKey={props.scopeKey}
        content={props.content ?? content()}
        privacy={props.privacy ?? "send"}
        remove={(id) => {
          const target = findTextarea();
          if (props.content !== undefined && props.onContentChange) {
            props.onContentChange(removeAttachmentMarkdown(props.content, id));
            target?.focus({ preventScroll: true });
          } else removeTextareaAttachment(target, id, props.onContentChange);
        }}
        prepare={() => (md) => {
          if (props.content !== undefined && props.onContentChange) {
            if (md) props.onContentChange(appendAttachmentMarkdown(props.content, md));
          } else appendTextareaAttachment(findTextarea(), md, props.onContentChange);
        }}
      />
    </span>
  );
}
