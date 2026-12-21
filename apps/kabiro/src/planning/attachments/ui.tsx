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
import { rpc } from "../../platform/rpc/client";
import { apiUpload } from "../../shared/api-client";
import { createChangeEffect } from "../../shared/change-effect";
import { plainErrorMessage } from "../../shared/command-error";
import { endSentence } from "../local-draft";
import {
  ATTACHMENT_CONTENT_EVENT,
  appendAttachmentMarkdown,
  readAttachmentContent,
  removeAttachmentMarkdown,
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

const checkFile = (
  file: File,
  limits: BootstrapAttachmentLimits,
  isMessage: boolean,
  used: number,
) => {
  if (!file.size) return { error: "The file is empty." };
  if (file.size > limits.fileBytes)
    return { error: `Each file must be at most ${formatFileSize(limits.fileBytes)}.` };
  const mediaType = detectAttachmentFileType(file);
  if (!mediaType) return { error: "Use PNG, JPEG, WebP, PDF, DOCX, TXT or Markdown." };
  if (isMessage && used + file.size > limits.messageBytes)
    return {
      error: `Attachments must total at most ${formatFileSize(limits.messageBytes)} per message.`,
    };
  return { mediaType };
};

const AttachmentScope = createContext<{
  projectId(): string | undefined;
  identity(): string;
  limits(): BootstrapAttachmentLimits;
  begin(): () => void;
  drafts: UploadDraftRegistry;
}>();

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

export type AttachmentPickerHandle = { choose(imagesOnly?: boolean): void };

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
  const uploaded = () =>
    props.compact
      ? []
      : draft().files.filter((f) => attachmentIDs(props.content ?? "").includes(f.id));
  const [dragging, setDragging] = createSignal(false);
  const isMsg = () => ["send", "personal", "feedback"].includes(props.privacy ?? "save");

  let input: HTMLInputElement | undefined;
  let rootEl: HTMLDivElement | undefined;
  let disposed = false;

  async function uploadSingleFile(
    file: File,
    projectId: string,
    key: string,
    limits: BootstrapAttachmentLimits,
    used: number,
    insert: (md: string) => void,
  ): Promise<number> {
    const checked = checkFile(file, limits, isMsg(), used);
    if ("error" in checked) {
      drafts.update(key, { error: `${file.name} was not attached. ${checked.error}` });
      return 0;
    }
    drafts.update(key, { status: `Uploading ${file.name}…` });
    const [bytes, id] = [await file.arrayBuffer(), crypto.randomUUID()];
    const initial = await rpc.beginAttachment({
      id,
      projectId,
      name: file.name,
      mediaType: checked.mediaType,
      bytes: file.size,
      sha256: await sha256Hex(bytes),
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
    if (!disposed && identity() === key) insert(attachmentMarkdown(ready));
    drafts.update(key, {
      files: [...drafts.get(key).files.filter((i) => i.id !== ready.id), ready],
      status: `${file.name} is ready.`,
    });
    return ready.bytes;
  }

  async function upload(files: File[]) {
    if (disposed || !files.length || blocked()) return;
    const [projectId, key, limits] = [scope.projectId(), identity(), scope.limits()];
    if (!projectId) return drafts.update(key, { error: t("common.attachmentSelectProjectFirst") });
    const [insert, finish] = [props.prepare(), scope.begin()];
    let curName = "File";
    drafts.update(key, { busy: true, status: "", error: "" });
    try {
      if (!limits.configured)
        throw new Error(
          "Kabiro file storage is unavailable. Ask your administrator to check storage.",
        );
      let used = isMsg() ? drafts.get(key).files.reduce((s, f) => s + f.bytes, 0) : 0;
      for (const file of files) {
        curName = file.name;
        used += await uploadSingleFile(file, projectId, key, limits, used, insert);
      }
    } catch (cause) {
      const reason = cause instanceof Error ? plainErrorMessage(cause.message) : "Upload failed.";
      drafts.update(key, { error: `${curName} was not attached. ${endSentence(reason)}` });
    } finally {
      finish();
      insert("");
      drafts.update(key, { busy: false });
      if (input) input.value = "";
    }
  }

  function choose(imagesOnly = false) {
    if (blocked() || !input) return;
    input.accept = imagesOnly ? ACCEPTED_IMAGES : ACCEPTED_ATTACHMENTS;
    input.click();
  }

  createChangeEffect(
    () => props.target?.() ?? rootEl,
    (bound) => {
      const root = rootEl;
      if (!root || !bound) return;
      const host = root.closest("form, .rich-editor-host") ?? root;
      const toggleDrag = (active: boolean) => {
        for (const cls of DROP_CLASSES) host.classList.toggle(cls, active);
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
        if (files.length) {
          e.preventDefault();
          void upload(files);
        }
      };
      const onOver = (e: DragEvent) => {
        if (e.dataTransfer?.types.includes("Files")) {
          e.preventDefault();
          toggleDrag(true);
        }
      };
      const onLeave = (e: DragEvent) => {
        if (!(e.relatedTarget instanceof Node) || !bound.contains(e.relatedTarget))
          toggleDrag(false);
      };
      bound.addEventListener("drop", onDrop);
      bound.addEventListener("paste", onPaste);
      bound.addEventListener("dragover", onOver);
      bound.addEventListener("dragleave", onLeave);
      return () => {
        host.classList.remove(...DROP_CLASSES);
        bound.removeEventListener("drop", onDrop);
        bound.removeEventListener("paste", onPaste);
        bound.removeEventListener("dragover", onOver);
        bound.removeEventListener("dragleave", onLeave);
      };
    },
  );

  onSettled(() => {
    props.ref?.({ choose });
    const root = rootEl;
    if (!root) return () => props.ref?.(undefined);
    const form = root.closest("form");
    const onSubmit = (e: Event) => {
      if (!draft().busy) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      drafts.update(identity(), { error: t("common.attachmentWaitBeforeSending") });
    };
    const onReset = () => drafts.clear(identity());
    form?.addEventListener("submit", onSubmit, true);
    form?.addEventListener("reset", onReset);
    return () => {
      disposed = true;
      props.ref?.(undefined);
      form?.removeEventListener("submit", onSubmit, true);
      form?.removeEventListener("reset", onReset);
    };
  });

  return (
    <div
      ref={rootEl}
      class={[
        "attachment-insert flex flex-wrap items-center gap-2 text-ink min-w-0 font-sans text-sm",
        props.compact
          ? "attachment-insert-compact py-2 has-[>input:only-child]:p-0"
          : "attachment-insert-strip p-0",
        { "attachment-insert-drop": Boolean(dragging()) },
      ]}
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
                      class="attachment-file-remove inline-grid size-7 min-h-7 min-w-7 cursor-pointer place-items-center rounded-pill border-0 bg-transparent p-0 text-ink-muted shadow-none transition-colors hover:not-disabled:bg-row-hover hover:not-disabled:text-ink [&_svg]:size-3.5"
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
            class="attachment-add inline-grid size-8 min-h-8 min-w-8 flex-none cursor-pointer place-items-center rounded-pill border-0 bg-transparent p-0 text-ink-muted shadow-none transition-colors hover:not-disabled:bg-row-hover hover:not-disabled:text-ink [&>svg]:size-4"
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
  const textarea = () => root?.querySelector("textarea") ?? undefined;
  const sync = () => {
    const target = textarea();
    setContent(target ? readAttachmentContent(target) : "");
  };

  onSettled(() => {
    const target = textarea();
    if (!target) return;
    const reset = () => {
      restoreAttachmentContent(target, "");
      queueMicrotask(sync);
    };
    target.addEventListener(ATTACHMENT_CONTENT_EVENT, sync);
    target.addEventListener("input", sync);
    target.form?.addEventListener("reset", reset);
    sync();
    return () => {
      target.removeEventListener(ATTACHMENT_CONTENT_EVENT, sync);
      target.removeEventListener("input", sync);
      target.form?.removeEventListener("reset", reset);
    };
  });

  createChangeEffect(
    () => props.content,
    (value) => {
      const target = textarea();
      if (target && value !== undefined) restoreAttachmentContent(target, value);
    },
  );

  const applyChange = (nextFrom: (current: string) => string, focus = false) => {
    const target = textarea();
    if (props.content !== undefined && props.onContentChange) {
      props.onContentChange(nextFrom(props.content));
      if (focus) target?.focus({ preventScroll: true });
      return;
    }
    if (!target || (!focus && !target.isConnected)) return;
    const next = nextFrom(readAttachmentContent(target));
    restoreAttachmentContent(target, next);
    props.onContentChange?.(readAttachmentContent(target));
    target.dispatchEvent(new Event("input", { bubbles: true }));
    if (focus) target.focus({ preventScroll: true });
  };

  return (
    <span class="attachment-composer block min-w-0 w-full basis-full" ref={root}>
      <AttachmentPicker
        textEntry={props.children}
        target={() => root?.closest("form") ?? root}
        disabled={props.disabled}
        draftId={props.draftId}
        scopeKey={props.scopeKey}
        content={props.content ?? content()}
        privacy={props.privacy ?? "send"}
        remove={(id) => applyChange((cur) => removeAttachmentMarkdown(cur, id), true)}
        prepare={() => (md) => {
          if (md) applyChange((cur) => appendAttachmentMarkdown(cur, md));
        }}
      />
    </span>
  );
}
