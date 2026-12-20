import type { JSX } from "@solidjs/web";
import { createContext, createSignal, For, onCleanup, onSettled, Show, useContext } from "solid-js";
import {
  attachmentIDs,
  attachmentMarkdown,
  attachmentSummary,
  attachmentURL,
  attachmentLimits as defaultAttachmentLimits,
} from "#domain/conversation";
import type { BootstrapAttachmentLimits } from "../../app/bootstrap/contracts";
import { t } from "../../app/i18n/client";
import { Icon } from "../../app/ui/icon";
import { AttachmentPendingProvider } from "../../app/ui/workspace-actions";
import { beginAttachment } from "../../platform/server-functions/planning";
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
  type AttachmentPrivacy,
  createUploadDraftRegistry,
  detectAttachmentFileType,
  formatFileSize,
  type UploadDraftRegistry,
} from "./mention-text";

const DEFAULT_LIMITS: BootstrapAttachmentLimits = { ...defaultAttachmentLimits, configured: true };
const DROP_CLASSES = ["outline-2", "outline-dashed", "outline-focus", "outline-offset-1"];

const sha256Hex = async (bytes: ArrayBuffer) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
    .map((v) => v.toString(16).padStart(2, "0"))
    .join("");

function checkFile(
  file: File,
  limits: BootstrapAttachmentLimits,
  isMessage: boolean,
  used: number,
) {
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

async function uploadFiles(input: {
  files: File[];
  projectId: string;
  draftId: string | undefined;
  key: string;
  isMessage: boolean;
  limits: BootstrapAttachmentLimits;
  drafts: UploadDraftRegistry;
  beginScopeUpload: () => () => void;
  prepare(): (markdown: string) => void;
  isActive(): boolean;
  onFinished(): void;
}) {
  const { files, projectId, draftId, key, isMessage, limits, drafts } = input;
  const insert = input.prepare();
  const finish = input.beginScopeUpload();
  let curName = "File";
  drafts.update(key, { busy: true, status: "", error: "", retryFiles: [] });

  try {
    if (!limits.configured)
      throw new Error(
        "Kabiro file storage is unavailable. Ask your administrator to check storage.",
      );
    let used = isMessage ? drafts.get(key).files.reduce((s, f) => s + f.bytes, 0) : 0;
    for (const file of files) {
      curName = file.name;
      const checked = checkFile(file, limits, isMessage, used);
      if ("error" in checked) {
        drafts.update(key, { error: `${file.name} was not attached. ${checked.error}` });
        continue;
      }
      drafts.update(key, { status: `Uploading ${file.name}…` });
      const bytes = await file.arrayBuffer();
      const sha256 = await sha256Hex(bytes);
      const id = crypto.randomUUID();
      const initial = await beginAttachment({
        data: {
          id,
          projectId,
          name: file.name,
          mediaType: checked.mediaType,
          bytes: file.size,
          sha256,
          ...(draftId ? { draftId } : {}),
        },
      });
      const ready =
        initial.state === "ready"
          ? initial
          : await apiUpload(attachmentSummary, attachmentURL(id), {
              body: bytes,
              mediaType: checked.mediaType,
              onProgress: () => {},
              onTransferred: () => drafts.update(key, { status: `Preparing ${file.name}…` }),
            });
      if (ready.state !== "ready")
        throw new Error(ready.failure ?? "File processing is not confirmed.");
      if (input.isActive()) insert(attachmentMarkdown(ready));
      const prev = drafts.get(key).files;
      drafts.update(key, {
        files: [...prev.filter((i) => i.id !== ready.id), ready],
        status: `${file.name} is ready.`,
      });
      used += ready.bytes;
    }
  } catch (cause) {
    const reason = cause instanceof Error ? plainErrorMessage(cause.message) : "Upload failed.";
    drafts.update(key, { error: `${curName} was not attached. ${endSentence(reason)}` });
  } finally {
    finish();
    insert("");
    drafts.update(key, { busy: false });
    input.onFinished();
  }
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
        limits: () => props.limits ?? DEFAULT_LIMITS,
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
  const scope = useContext(AttachmentScope);
  const { drafts } = scope;
  const identity = () =>
    JSON.stringify([
      scope.projectId(),
      props.scopeKey ?? scope.identity(),
      props.draftId ?? null,
      props.fieldKey ?? null,
    ]);
  const draft = () => drafts.get(identity());
  const blocked = () => Boolean(props.disabled || draft().busy);
  const ids = () => attachmentIDs(props.content ?? "");
  const uploaded = () => (props.compact ? [] : draft().files.filter((f) => ids().includes(f.id)));
  const [dragging, setDragging] = createSignal(false);
  const isMsg = () => ["send", "personal", "feedback"].includes(props.privacy ?? "save");

  let input: HTMLInputElement | undefined;
  let disposed = false;
  let unbindEvents: (() => void) | undefined;

  async function upload(files: File[]) {
    if (disposed || !files.length || blocked()) return;
    const [projectId, key] = [scope.projectId(), identity()];
    if (!projectId) return drafts.update(key, { error: t("common.attachmentSelectProjectFirst") });
    await uploadFiles({
      files,
      projectId,
      draftId: props.draftId,
      key,
      isMessage: isMsg(),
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
    if (blocked() || !input) return;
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

  function bindHost(root: HTMLDivElement) {
    const bound = props.target?.() ?? root.closest("form")?.querySelector("textarea") ?? undefined;
    const form = root.closest("form");
    const host = root.closest("form, .rich-editor-host");
    const toggleDrag = (active: boolean) => {
      for (const cls of DROP_CLASSES) host?.classList.toggle(cls, active);
      setDragging(active);
    };
    const onDrop = (e: DragEvent) => {
      const files = [...(e.dataTransfer?.files ?? [])];
      if (!files.length) return;
      e.preventDefault();
      e.stopPropagation();
      toggleDrag(false);
      void upload(files);
    };
    const onPaste = (e: ClipboardEvent) => {
      const files = [...(e.clipboardData?.files ?? [])];
      if (!files.length) return;
      e.preventDefault();
      void upload(files);
    };
    const onOver = (e: DragEvent) => {
      if (e.dataTransfer?.types.includes("Files")) {
        e.preventDefault();
        toggleDrag(true);
      }
    };
    const onLeave = (e: DragEvent) => {
      if (!(e.relatedTarget instanceof Node) || !bound?.contains(e.relatedTarget))
        toggleDrag(false);
    };
    const onSubmit = (e: Event) => {
      if (!draft().busy) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      drafts.update(identity(), { error: t("common.attachmentWaitBeforeSending") });
    };
    const onReset = () => drafts.clear(identity());
    bound?.addEventListener("drop", onDrop);
    bound?.addEventListener("paste", onPaste);
    bound?.addEventListener("dragover", onOver);
    bound?.addEventListener("dragleave", onLeave);
    form?.addEventListener("submit", onSubmit, true);
    form?.addEventListener("reset", onReset);
    return () => {
      host?.classList.remove(...DROP_CLASSES);
      bound?.removeEventListener("drop", onDrop);
      bound?.removeEventListener("paste", onPaste);
      bound?.removeEventListener("dragover", onOver);
      bound?.removeEventListener("dragleave", onLeave);
      form?.removeEventListener("submit", onSubmit, true);
      form?.removeEventListener("reset", onReset);
    };
  }

  return (
    <div
      class={[
        "attachment-insert flex flex-wrap items-center gap-2 text-ink min-w-0 font-sans text-sm",
        props.compact
          ? "attachment-insert-compact py-2 has-[>input:only-child]:p-0"
          : "attachment-insert-strip p-0",
        { "attachment-insert-drop": Boolean(dragging()) },
      ]}
      ref={(el) =>
        queueMicrotask(() => {
          if (disposed) return;
          unbindEvents?.();
          unbindEvents = bindHost(el);
        })
      }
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
        onChange={(e) => void upload([...(e.currentTarget.files ?? [])])}
        disabled={blocked()}
      />
      <Show when={uploaded().length > 0}>
        <ul
          class="attachment-files attachment-pending-list flex w-full basis-full flex-nowrap gap-2 m-0 list-none min-w-0 overflow-x-auto p-1"
          aria-label={t("common.attachmentPreparedListAria")}
        >
          <For each={uploaded()} keyed={(f) => f.id}>
            {(file) => {
              const img = () => file().mediaType.startsWith("image/");
              return (
                <li class="attachment-file grid flex-none basis-[13rem] grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 min-w-0 border border-line-default rounded-control bg-input p-1">
                  <a
                    class="attachment-file-open flex items-center gap-2 min-w-0 text-ink no-underline"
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
                    <span class="attachment-file-preview grid place-items-center flex-none size-8 rounded-xs overflow-hidden text-river-deep bg-accent [&>img]:size-full [&>img]:object-cover">
                      <Show when={img()} fallback={<Icon name="file" />}>
                        <img src={attachmentURL(file().id, 0)} alt="" width={48} height={48} />
                      </Show>
                    </span>
                    <span class="grid min-w-0 gap-0.5">
                      <span class="truncate font-medium">{file().name}</span>
                      <small class="truncate text-ink-muted">
                        {formatFileSize(file().bytes)} ·{" "}
                        {img()
                          ? t("common.attachmentTypeImage")
                          : file().name.split(".").at(-1)?.toUpperCase()}
                      </small>
                    </span>
                  </a>
                  <Show when={Boolean(props.remove)}>
                    <button
                      type="button"
                      class="quiet-button attachment-file-remove grid place-items-center min-w-[var(--control-height)] min-h-[var(--control-height)] p-1"
                      disabled={blocked()}
                      aria-label={t("common.attachmentRemoveAria", { name: file().name })}
                      onClick={() => props.remove?.(file().id)}
                    >
                      <Icon name="close" />
                    </button>
                  </Show>
                </li>
              );
            }}
          </For>
        </ul>
      </Show>
      <span class="attachment-text-entry block min-w-0 w-full basis-full empty:hidden">
        {props.textEntry}
      </span>
      <div class="attachment-toolbar relative flex flex-wrap items-center gap-2 basis-full min-w-0 empty:hidden">
        <Show when={!props.compact}>
          <button
            type="button"
            class="quiet-button attachment-add inline-flex items-center justify-center min-w-[var(--control-height)] px-2 [&>svg]:size-4"
            onClick={() => choose()}
            disabled={blocked()}
            aria-label={t("common.attachmentAddAria")}
            title={t("common.attachmentAddFile")}
          >
            <Icon name="attachment" />
            <span class="sr-only">
              {t(draft().busy ? "common.attachmentPreparingFile" : "common.attachmentAddFile")}
            </span>
          </button>
        </Show>
        <Show when={dragging()}>
          <small class="attachment-drop-hint basis-full text-river-deep font-medium" role="status">
            {t("common.attachmentDropHint")}
          </small>
        </Show>
        <Show when={draft().busy && draft().status}>
          <small class="text-xs text-ink-muted" role="status">
            {draft().status}
          </small>
        </Show>
      </div>
      <Show when={draft().error}>
        <p class="inline-error basis-full m-0" role="alert">
          {draft().error}
        </p>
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
