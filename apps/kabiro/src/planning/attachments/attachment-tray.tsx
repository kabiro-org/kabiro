import type { JSX } from "@solidjs/web";
import { createEffect, createSignal, For, onCleanup, Show, untrack } from "solid-js";
import { type AttachmentSummary, attachmentURL } from "#domain/conversation/attachments";
import { t } from "../../app/i18n/client";
import { Icon } from "../../app/ui/icon";
import { Feedback } from "../../app/ui/feedback";
import { type FileTransfer, type FileTransferState, formatFileSize } from "./upload-state";

function AttachmentFiles(props: {
  horizontal: boolean;
  count: number;
  scope: string;
  children: JSX.Element;
}) {
  const id = `attachment-files-${crypto.randomUUID()}`;
  const [overflow, setOverflow] = createSignal(false);
  const [left, setLeft] = createSignal(false);
  const [right, setRight] = createSignal(false);
  let list: HTMLUListElement | undefined;
  let shell: HTMLDivElement | undefined;
  let resize: ResizeObserver | undefined;
  let disposed = false;
  const measure = () => {
    if (!list || disposed) return;
    setOverflow(list.scrollWidth > (shell?.clientWidth ?? list.clientWidth) + 1);
    setLeft(list.scrollLeft > 1);
    setRight(list.scrollLeft + list.clientWidth < list.scrollWidth - 1);
  };
  const scroll = (direction: number) =>
    list?.scrollBy({ left: direction * list.clientWidth * 0.8 });
  createEffect(
    () => [props.count, props.scope] as const,
    (current, previous) => {
      queueMicrotask(() => {
        if (disposed) return;
        if (list && current[1] !== previous?.[1]) list.scrollLeft = 0;
        measure();
      });
    },
  );
  onCleanup(() => {
    disposed = true;
    resize?.disconnect();
  });
  return (
    <div
      class={`attachment-files min-w-0 w-full basis-full ${props.horizontal ? "attachment-strip flex items-center gap-1" : "block"}`}
      ref={shell}
    >
      <Show when={props.horizontal && overflow()}>
        <button
          type="button"
          class="quiet-button attachment-scroll attachment-scroll-back grid place-items-center flex-none size-[var(--control-height)] p-1 rounded-control cursor-pointer max-[480px]:hidden [&>svg]:size-[var(--control-icon-size)] [&>svg]:rotate-90"
          aria-label={t("common.attachmentScrollLeft")}
          title={t("common.attachmentScrollLeft")}
          aria-controls={id}
          disabled={!left()}
          onClick={() => scroll(-1)}
        >
          <Icon name="chevron" />
        </button>
      </Show>
      <ul
        class={`attachment-pending-list gap-2 m-0 list-none ${
          props.horizontal
            ? "flex flex-1 flex-nowrap min-w-0 overflow-x-auto overscroll-x-contain p-1 scroll-px-1 [scrollbar-width:thin] [scrollbar-color:var(--line-strong)_transparent] focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-[2px]"
            : "grid grid-cols-[repeat(auto-fit,minmax(min(100%,16rem),1fr))] basis-full p-0"
        }`}
        aria-label={t("common.attachmentPreparedListAria")}
        id={id}
        tabindex={props.horizontal ? 0 : undefined}
        ref={(element) => {
          list = element;
          resize = new ResizeObserver(measure);
          resize.observe(element);
          queueMicrotask(measure);
        }}
        onScroll={measure}
        onKeyDown={(event) => {
          if (!props.horizontal || event.target !== event.currentTarget) return;
          if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
            event.preventDefault();
            scroll(event.key === "ArrowLeft" ? -1 : 1);
          } else if (event.key === "Home" || event.key === "End") {
            event.preventDefault();
            event.currentTarget.scrollLeft =
              event.key === "Home" ? 0 : event.currentTarget.scrollWidth;
          }
        }}
      >
        {props.children}
      </ul>
      <Show when={props.horizontal && overflow()}>
        <button
          type="button"
          class="quiet-button attachment-scroll attachment-scroll-next grid place-items-center flex-none size-[var(--control-height)] p-1 rounded-control cursor-pointer max-[480px]:hidden [&>svg]:size-[var(--control-icon-size)] [&>svg]:-rotate-90"
          aria-label={t("common.attachmentScrollRight")}
          title={t("common.attachmentScrollRight")}
          aria-controls={id}
          disabled={!right()}
          onClick={() => scroll(1)}
        >
          <Icon name="chevron" />
        </button>
      </Show>
    </div>
  );
}

function AttachmentPreviewCard(props: {
  file: AttachmentSummary;
  queued: boolean;
  horizontal: boolean;
  blocked: boolean;
  canRemove: boolean;
  onAttach(): void;
  onRemove(): void;
}) {
  const isImage = () => props.file.mediaType.startsWith("image/");
  return (
    <li
      class={`attachment-file grid items-center gap-x-2 gap-y-1 min-w-0 border border-line-default rounded-control bg-input ${
        props.horizontal
          ? props.queued
            ? "flex-none basis-[17rem] grid-cols-[minmax(0,1fr)_auto_auto] p-1"
            : "flex-none basis-[13rem] grid-cols-[minmax(0,1fr)_auto] p-1"
          : "grid-cols-[minmax(0,1fr)_auto] p-2"
      }`}
    >
      <a
        class={`attachment-file-open group/file-open flex items-center ${props.horizontal ? "gap-2" : "gap-3"} min-w-0 text-ink no-underline rounded-xs focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-1`}
        href={attachmentURL(props.file.id)}
        target="_blank"
        rel="noopener noreferrer"
        download={!isImage()}
        aria-label={
          isImage()
            ? t("common.attachmentOpenImage", { name: props.file.name })
            : t("common.attachmentDownloadFile", { name: props.file.name })
        }
        title={props.file.name}
      >
        <span
          class={`attachment-file-preview grid place-items-center flex-none ${props.horizontal ? "basis-8 size-8" : "basis-12 size-12"} rounded-xs overflow-hidden text-river-deep bg-accent [&>img]:size-full [&>img]:object-cover [&>svg]:size-6`}
        >
          <Show when={isImage()} fallback={<Icon name="file" />}>
            <img src={attachmentURL(props.file.id, 0)} alt="" width={48} height={48} />
          </Show>
        </span>
        <span
          class={`attachment-file-details grid grid-cols-[minmax(0,1fr)] ${props.horizontal ? "gap-0.5" : "gap-1"} min-w-0`}
        >
          <span class="attachment-file-name overflow-hidden text-ellipsis whitespace-nowrap font-medium group-hover/file-open:underline group-hover/file-open:underline-offset-[0.16em]">
            {props.file.name}
          </span>
          <small
            class={`flex min-w-0 items-center gap-2 text-ink-muted${props.horizontal ? " whitespace-nowrap" : ""}`}
          >
            <span class="attachment-file-meta min-w-0 overflow-hidden text-ellipsis whitespace-nowrap">
              {formatFileSize(props.file.bytes)} ·{" "}
              {isImage()
                ? t("common.attachmentTypeImage")
                : props.file.name.split(".").at(-1)?.toUpperCase()}
            </span>
            <Show when={props.file.state === "ready"}>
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
      <Show when={props.queued}>
        <button
          type="button"
          class={`quiet-button attachment-file-attach ${props.horizontal ? "row-start-1" : "row-start-2"}`}
          disabled={props.blocked}
          aria-label={t("common.attachmentAttachPreparedAria", { name: props.file.name })}
          onClick={props.onAttach}
        >
          {props.horizontal ? t("common.attachmentAttach") : t("common.attachmentAttachToDraft")}
        </button>
      </Show>
      <Show when={props.canRemove}>
        <button
          type="button"
          class="quiet-button attachment-file-remove grid place-items-center min-w-[var(--control-height)] min-h-[var(--control-height)] p-1 max-[480px]:min-w-11 max-[480px]:min-h-11 pointer-coarse:min-w-11 pointer-coarse:min-h-11 [&>svg]:size-[var(--control-icon-size)]"
          disabled={props.blocked}
          aria-label={t("common.attachmentRemoveAria", { name: props.file.name })}
          onClick={props.onRemove}
        >
          <Icon name="close" />
        </button>
      </Show>
    </li>
  );
}

export function AttachmentFileTray(props: {
  files: AttachmentSummary[];
  queued: AttachmentSummary[];
  horizontal: boolean;
  scope: string;
  blocked: boolean;
  hasRemoveHandler: boolean;
  onAttach(file: AttachmentSummary): void;
  onRemove(file: AttachmentSummary): void;
}) {
  return (
    <Show when={props.files.length}>
      <AttachmentFiles horizontal={props.horizontal} count={props.files.length} scope={props.scope}>
        <For each={props.files}>
          {(file) => {
            const isQueued = () => props.queued.some((item) => item.id === file.id);
            return (
              <AttachmentPreviewCard
                file={file}
                queued={isQueued()}
                horizontal={props.horizontal}
                blocked={props.blocked}
                canRemove={props.hasRemoveHandler || isQueued()}
                onAttach={() => props.onAttach(file)}
                onRemove={() => props.onRemove(file)}
              />
            );
          }}
        </For>
      </AttachmentFiles>
    </Show>
  );
}

export function AttachmentPickerToolbar(props: {
  helpID: string;
  showButton: boolean;
  horizontal: boolean;
  busy: boolean;
  blocked: boolean;
  dragging: boolean;
  status: string;
  sizeRestrictions: string;
  privacy: string;
  selectionSummary: string;
  hasSelectedOrQueued: boolean;
  hasUploadedOrQueued: boolean;
  error: string;
  retryCount: number;
  onChoose(): void;
  onRetry(): void;
}) {
  return (
    <>
      <div class="attachment-toolbar relative flex flex-wrap items-center gap-2 basis-full min-w-0 empty:hidden">
        <Show when={props.showButton}>
          <button
            type="button"
            class={`quiet-button attachment-add inline-flex items-center gap-2 [&>svg]:size-4 max-[480px]:min-w-11 max-[480px]:min-h-11 pointer-coarse:min-w-11 pointer-coarse:min-h-11${props.horizontal ? " justify-center min-w-[var(--control-height)] px-2" : ""}`}
            onClick={props.onChoose}
            disabled={props.blocked}
            aria-label={t("common.attachmentAddAria")}
            aria-describedby={props.horizontal ? props.helpID : undefined}
            title={t("common.attachmentAddTitle", {
              sizeRestrictions: props.sizeRestrictions,
              privacy: props.privacy,
            })}
          >
            <Icon name="attachment" />
            <span class={props.horizontal ? "sr-only" : undefined}>
              {props.busy ? t("common.attachmentPreparingFile") : t("common.attachmentAddFile")}
            </span>
          </button>
        </Show>
        <Show when={props.dragging}>
          <small
            class="attachment-drop-hint basis-full text-river-deep font-medium [overflow-wrap:anywhere]"
            role="status"
          >
            {t("common.attachmentDropHint")}
          </small>
        </Show>
        <Show when={props.status}>
          <small role="status" class="sr-only">
            {props.status}
          </small>
        </Show>
        <Show when={props.horizontal}>
          <Show when={props.hasSelectedOrQueued}>
            <small
              class="attachment-count flex-[1_0_11em] min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-ink-muted tabular-nums"
              title={props.selectionSummary}
            >
              {props.selectionSummary}
            </small>
          </Show>
          <Show when={props.showButton}>
            <span class="sr-only" id={props.helpID}>
              {t("common.attachmentSupportedHelp", {
                sizeRestrictions: props.sizeRestrictions,
                privacy: props.privacy,
              })}
            </span>
          </Show>
        </Show>
        <Show when={props.showButton && !props.horizontal}>
          <small class="attachment-restrictions basis-full [overflow-wrap:anywhere] text-ink-muted">
            {t("common.attachmentSupportedFormats", {
              sizeRestrictions: props.sizeRestrictions,
            })}
          </small>
        </Show>
        <Show when={!props.horizontal && props.hasUploadedOrQueued}>
          <small
            class="attachment-privacy basis-full order-4 [overflow-wrap:anywhere] text-ink-muted"
            title={props.privacy}
          >
            {props.privacy}
          </small>
        </Show>
      </div>
      <Show when={props.error}>
        <p class="inline-error basis-full m-0" role="alert">
          {props.error}
        </p>
      </Show>
      <Show when={props.retryCount > 0}>
        <button type="button" class="quiet-button" disabled={props.blocked} onClick={props.onRetry}>
          {t("common.attachmentRetryUpload")}
        </button>
      </Show>
    </>
  );
}

function transferMessage(kind: FileTransferState["kind"]): string {
  switch (kind) {
    case "queued":
      return t("common.attachmentTransferQueued");
    case "preparing":
      return t("common.attachmentTransferPreparing");
    case "uploading":
      return t("common.attachmentTransferUploading");
    case "processing":
      return t("common.attachmentPreparingFile");
    case "ready":
      return t("common.attachmentReady");
    case "failed":
      return t("common.attachmentTransferFailed");
    case "waiting":
      return t("common.attachmentTransferWaiting");
  }
}

function transferFeedbackState(kind: FileTransferState["kind"]): "error" | "idle" | "pending" {
  if (kind === "failed") return "error";
  if (kind === "waiting" || kind === "queued") return "idle";
  return "pending";
}

export function AttachmentTransferList(props: { transfers: FileTransfer[]; horizontal?: boolean }) {
  const activeKeys = () =>
    props.transfers.filter((file) => file.state.kind !== "ready").map((file) => file.key);
  return (
    <Show when={activeKeys().length > 0}>
      <ul
        class={`attachment-transfer-list basis-full gap-2 m-0 p-0 list-none ${
          props.horizontal
            ? "flex flex-nowrap min-w-0 overflow-x-auto [scrollbar-width:thin] [scrollbar-color:var(--line-strong)_transparent]"
            : "grid"
        }`}
        aria-label={t("common.attachmentUploadsAria")}
      >
        <For each={activeKeys()}>
          {(key) => {
            const initial = untrack(() => props.transfers.find((file) => file.key === key));
            if (!initial) return null;
            const file = () => props.transfers.find((entry) => entry.key === key) ?? initial;
            const uploadingProgress = () => {
              const state = file().state;
              return state.kind === "uploading" && state.total ? state : undefined;
            };
            return (
              <li
                class={`grid items-center gap-x-3 gap-y-1 max-w-[32rem] ${
                  props.horizontal
                    ? "flex-none basis-[13rem] grid-cols-[minmax(0,1fr)]"
                    : "grid-cols-[minmax(0,1fr)_auto] max-[480px]:grid-cols-[minmax(0,1fr)]"
                }`}
              >
                <span
                  class={`attachment-transfer-name min-w-0 ${
                    props.horizontal
                      ? "overflow-hidden text-ellipsis whitespace-nowrap"
                      : "[overflow-wrap:anywhere]"
                  }`}
                >
                  {file().name}
                </span>
                <Feedback
                  class="max-w-[12rem] normal-case tracking-normal"
                  announce={false}
                  state={transferFeedbackState(file().state.kind)}
                  message={transferMessage(file().state.kind)}
                />
                <Show when={uploadingProgress()}>
                  {(progress) => (
                    <progress
                      class="col-span-full w-full h-1 accent-river-deep"
                      aria-label={t("common.attachmentUploadProgressAria", { name: file().name })}
                      max={progress().total}
                      value={progress().loaded ?? 0}
                    />
                  )}
                </Show>
              </li>
            );
          }}
        </For>
      </ul>
    </Show>
  );
}
