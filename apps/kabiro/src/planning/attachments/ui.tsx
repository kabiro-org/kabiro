import type { JSX } from "@solidjs/web";
import {
  createContext,
  createEffect,
  createSignal,
  For,
  onCleanup,
  Show,
  untrack,
  useContext,
} from "solid-js";
import {
  type AttachmentSummary,
  attachmentIDs,
  attachmentMarkdown,
  attachmentURL,
} from "#domain/conversation";
import { formatPlural, t } from "../../app/i18n/client";
import { createChangeEffect, createLiveQuery } from "../../app/realtime/reads";
import { AttachmentPendingProvider } from "../../app/ui/attachment-pending";
import { Feedback } from "../../app/ui/feedback";
import { Icon } from "../../app/ui/icon";
import {
  getAttachmentMetadata,
  getAttachmentUsage,
} from "../../platform/server-functions/attachments";
import { serverCall } from "../../platform/server-functions/result";
import {
  readAttachmentContent,
  restoreAttachmentContent,
  splitAttachmentContent,
} from "./composer";
import {
  ACCEPTED_ATTACHMENTS,
  ACCEPTED_IMAGES,
  type AttachmentPrivacy,
  createUploadDraftRegistry,
  draftError,
  draftRetryFiles,
  draftStatus,
  type FileTransfer,
  type FileTransferState,
  formatFileSize,
  formatFileUsage,
  isDraftBusy,
  type LimitsState,
  type UploadDraftRegistry,
} from "./mention-text";
import { bindAttachmentFormEvents, executeAttachmentUpload } from "./upload-runner";

type AttachmentScopeValue = {
  projectId(): string | undefined;
  identity(): string;
  pending(): boolean;
  begin(): () => void;
  drafts: UploadDraftRegistry;
};

const AttachmentScope = createContext<AttachmentScopeValue>();

export function AttachmentProvider(props: {
  projectId: string | undefined;
  scopeKey?: string;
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
        pending: () => uploads() > 0,
        drafts,
        begin: () => {
          setUploads((value) => value + 1);
          return () => {
            if (alive) setUploads((value) => value - 1);
          };
        },
      }}
    >
      <AttachmentPendingProvider pending={() => uploads() > 0}>
        {props.children}
      </AttachmentPendingProvider>
    </AttachmentScope>
  );
}

function useOptionalAttachmentScope(): AttachmentScopeValue | undefined {
  try {
    return useContext(AttachmentScope);
  } catch {
    return undefined;
  }
}

function localizedSizeRestrictions(state: LimitsState, isMessage: boolean): string {
  if (state.kind === "ready") {
    const fileSize = formatFileSize(state.limits.fileBytes);
    return isMessage
      ? t("common.attachmentSizePerFileTotal", {
          fileSize,
          totalSize: formatFileSize(state.limits.messageBytes),
        })
      : t("common.attachmentSizePerFile", { fileSize });
  }
  return state.kind === "unavailable"
    ? t("common.attachmentSizeUnavailable")
    : t("common.attachmentSizeLoading");
}

function localizedPrivacyNotice(
  privacy: AttachmentPrivacy | undefined,
  draftId: string | undefined,
): string {
  const boundary = privacy ?? (draftId ? "create" : "save");
  switch (boundary) {
    case "save":
      return t("common.attachmentPrivacySave");
    case "autosave":
      return t("common.attachmentPrivacyAutosave");
    case "send":
      return t("common.attachmentPrivacySend");
    case "personal":
      return t("common.attachmentPrivacyPersonal");
    case "create":
      return t("common.attachmentPrivacyCreate");
    case "feedback":
      return t("common.attachmentPrivacyFeedback");
  }
}

function localizedSelectionSummary(input: {
  count: number;
  queuedCount: number;
  uploaded: AttachmentSummary[];
  limitsState: LimitsState;
  sizeRestrictions: string;
}): string {
  if (!input.count) {
    return input.queuedCount
      ? t("common.attachmentReadyToAttach", { count: input.queuedCount })
      : input.sizeRestrictions.replace(/^ · /, "");
  }
  const bytes = input.uploaded.reduce((sum, file) => sum + file.bytes, 0);
  const maximum = input.limitsState.kind === "ready" ? input.limitsState.limits : undefined;
  const details =
    input.uploaded.length < input.count
      ? t("common.attachmentLoadingDetails")
      : maximum
        ? formatFileUsage(bytes, maximum.messageBytes)
        : formatFileSize(bytes);
  const countLabel = formatPlural(input.count, {
    one: "common.attachmentFileOne",
    other: "common.attachmentFileOther",
  });
  return input.queuedCount
    ? t("common.attachmentSummaryWithQueued", {
        countLabel,
        details,
        queuedCount: input.queuedCount,
      })
    : t("common.attachmentSummary", { countLabel, details });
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
  horizontal?: boolean;
  textEntry?: JSX.Element;
  showButton?: boolean;
  remove?(id: string): void;
  ref?(handle: AttachmentPickerHandle): void;
}) {
  const helpID = `attachment-help-${crypto.randomUUID()}`;
  const scope = useOptionalAttachmentScope();
  const project = () => scope?.projectId();
  const drafts = scope?.drafts ?? createUploadDraftRegistry();
  const identity = () =>
    JSON.stringify([
      project(),
      props.scopeKey ?? scope?.identity(),
      props.draftId ?? null,
      props.fieldKey ?? null,
    ]);
  const draft = () => drafts.get(identity());
  const busy = () => isDraftBusy(draft());
  const blocked = () => Boolean(props.disabled || busy());
  const ids = () => attachmentIDs(props.content ?? "");
  const uploaded = () => draft().files.filter((file) => ids().includes(file.id));
  const prepared = () => (props.compact ? draft().queued : [...uploaded(), ...draft().queued]);
  const usageLimits = createLiveQuery({
    scope: project,
    staleCacheKey: (id) => `attachment:usage:${id}`,
    readSource: () => null,
    fetch: async (id, signal) =>
      (await serverCall(getAttachmentUsage({ data: [id], ...(signal ? { signal } : {}) }))).limits,
    fallbackError: "unavailable",
  });
  const limitsState = (): LimitsState => {
    const limits = usageLimits.data();
    if (limits) return { kind: "ready", limits };
    if (usageLimits.error()) return { kind: "unavailable" };
    return { kind: "loading" };
  };
  const [dragging, setDragging] = createSignal(false);

  const isMessage = () => ["send", "personal", "feedback"].includes(props.privacy ?? "save");
  const sizeRestrictions = () => localizedSizeRestrictions(limitsState(), isMessage());
  const privacy = () => localizedPrivacyNotice(props.privacy, props.draftId);
  const selectionSummary = () =>
    localizedSelectionSummary({
      count: ids().length,
      queuedCount: draft().queued.length,
      uploaded: uploaded(),
      limitsState: limitsState(),
      sizeRestrictions: sizeRestrictions(),
    });

  let input: HTMLInputElement | undefined;
  let rootEl: HTMLDivElement | undefined;
  let disposed = false;
  let pickerIdentity: string | undefined;
  let submittedIdentity: string | undefined;
  let unbindEvents: (() => void) | undefined;

  const DROP_OUTLINE_CLASSES = ["outline-2", "outline-dashed", "outline-focus", "outline-offset-1"];
  createEffect(dragging, (active) => {
    const host = rootEl?.closest("form, .rich-editor-host");
    if (!host) return;
    if (active) host.classList.add(...DROP_OUTLINE_CLASSES);
    else host.classList.remove(...DROP_OUTLINE_CLASSES);
    return () => {
      host.classList.remove(...DROP_OUTLINE_CLASSES);
    };
  });

  function declineWhileBusy() {
    if (!props.disabled && busy()) drafts.setError(identity(), t("common.attachmentBusyUpload"));
  }

  async function upload(files: File[], retry = false) {
    if (disposed || !files.length) return;
    if (blocked()) {
      declineWhileBusy();
      return;
    }
    const projectId = project();
    const key = identity();
    if (!projectId) {
      drafts.setError(key, t("common.attachmentSelectProjectFirst"));
      return;
    }
    await executeAttachmentUpload({
      files,
      retry,
      projectId,
      draftId: props.draftId,
      key,
      isMessage: isMessage(),
      content: props.content ?? "",
      drafts,
      beginScopeUpload: scope?.begin,
      prepare: props.prepare,
      isActive: () => !disposed && identity() === key,
      onLimits: (limits) => usageLimits.mutate(limits),
      onFinished: () => {
        if (input) input.value = "";
      },
    });
  }

  function choose(imagesOnly = false) {
    if (blocked()) {
      declineWhileBusy();
      return;
    }
    pickerIdentity = identity();
    if (input) {
      input.accept = imagesOnly ? ACCEPTED_IMAGES : ACCEPTED_ATTACHMENTS;
      input.click();
    }
  }
  props.ref?.({ choose, upload: (files) => void upload(files) });

  const [failedMetadata, setFailedMetadata] = createSignal<ReadonlySet<string>>(new Set());
  createLiveQuery<AttachmentSummary, { key: string; id: string }>({
    scope: () => {
      if (props.compact) return undefined;
      const key = identity();
      const known = drafts.get(key).files;
      const failed = failedMetadata();
      const nextID = ids().find(
        (id) => !known.some((file) => file.id === id) && !failed.has(`${key}:${id}`),
      );
      return nextID ? { key, id: nextID } : undefined;
    },
    staleCacheKey: ({ id }) => `attachment:meta:${id}`,
    readSource: () => null,
    fetch: ({ id }, signal) =>
      serverCall(getAttachmentMetadata({ data: [id], ...(signal ? { signal } : {}) })),
    fallbackError: "unavailable",
    onSuccess: (file, { key, id }) => {
      const current = drafts.get(key);
      if (!current.files.some((item) => item.id === id))
        drafts.update(key, { files: [...current.files, file] });
    },
    onError: (_cause, { key, id }) => {
      const request = `${key}:${id}`;
      setFailedMetadata((previous) =>
        previous.has(request) ? previous : new Set([...previous, request]),
      );
      drafts.setError(key, t("common.attachmentDetailsUnavailable"));
    },
  });

  function attachQueuedFile(file: AttachmentSummary) {
    const insert = props.prepare();
    if (!ids().includes(file.id)) insert(attachmentMarkdown(file));
    insert("");
    drafts.update(identity(), {
      queued: draft().queued.filter((item) => item.id !== file.id),
    });
  }
  function removeFile(file: AttachmentSummary) {
    props.remove?.(file.id);
    drafts.update(identity(), {
      queued: draft().queued.filter((item) => item.id !== file.id),
    });
  }

  onCleanup(() => {
    disposed = true;
    unbindEvents?.();
  });

  return (
    <div
      class={`attachment-insert flex flex-wrap items-center gap-2 text-ink min-w-0 font-sans text-sm font-normal leading-[var(--leading-label)] normal-case tracking-normal [&_svg]:fill-none [&_svg]:stroke-current [&_svg]:[stroke-width:1.7] [&_svg]:[stroke-linecap:round] [&_svg]:[stroke-linejoin:round] [&_small]:text-sm [&_small]:font-normal [&_small]:normal-case [&_small]:tracking-normal [&_small]:leading-[var(--leading-label)] ${props.horizontal ? "attachment-insert-strip p-0" : "py-2"}${props.compact ? " attachment-insert-compact has-[>input:only-child]:p-0 [&:has(>.attachment-toolbar:empty):not(:has(.attachment-files,.inline-error,.attachment-transfer-list,.attachment-drop-hint))]:p-0" : ""}${dragging() ? " attachment-insert-drop" : ""}`}
      ref={(element) => {
        rootEl = element;
        queueMicrotask(() => {
          if (disposed) return;
          unbindEvents?.();
          unbindEvents = bindAttachmentFormEvents({
            root: element,
            target: props.target?.(),
            onDragging: setDragging,
            onFiles: (files) => void upload(files),
            onSubmit: (event) => {
              if (busy()) {
                event.preventDefault();
                event.stopImmediatePropagation();
                drafts.setError(identity(), t("common.attachmentWaitBeforeSending"));
              } else {
                submittedIdentity = identity();
              }
            },
            onReset: () => {
              drafts.clear(submittedIdentity ?? identity());
              submittedIdentity = undefined;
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
        onChange={(event) => {
          if (pickerIdentity !== undefined && pickerIdentity !== identity()) {
            pickerIdentity = undefined;
            event.currentTarget.value = "";
            drafts.setError(identity(), t("common.attachmentDestinationChanged"));
            return;
          }
          pickerIdentity = undefined;
          void upload([...(event.currentTarget.files ?? [])]);
        }}
        disabled={blocked()}
      />
      <AttachmentFileTray
        files={prepared()}
        queued={draft().queued}
        horizontal={Boolean(props.horizontal)}
        scope={identity()}
        blocked={blocked()}
        hasRemoveHandler={Boolean(props.remove)}
        onAttach={attachQueuedFile}
        onRemove={removeFile}
      />
      <span class="attachment-text-entry block min-w-0 w-full basis-full empty:hidden">
        {props.textEntry}
      </span>
      <AttachmentPickerToolbar
        helpID={helpID}
        showButton={props.showButton !== false}
        horizontal={Boolean(props.horizontal)}
        busy={busy()}
        blocked={blocked()}
        dragging={dragging()}
        status={draftStatus(draft(), Boolean(uploaded().length || draft().queued.length))}
        sizeRestrictions={sizeRestrictions()}
        privacy={privacy()}
        selectionSummary={selectionSummary()}
        hasSelectedOrQueued={Boolean(ids().length || draft().queued.length)}
        hasUploadedOrQueued={Boolean(uploaded().length || draft().queued.length)}
        error={draftError(draft())}
        retryCount={draftRetryFiles(draft()).length}
        onChoose={() => choose()}
        onRetry={() => void upload(draftRetryFiles(draft()), true)}
      />
      <AttachmentTransferList
        transfers={draft().transfers}
        horizontal={Boolean(props.horizontal)}
      />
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
  let textarea: HTMLTextAreaElement | undefined;
  const sync = () => setContent(textarea ? readAttachmentContent(textarea) : "");
  const reset = () => {
    if (textarea) restoreAttachmentContent(textarea, "");
    queueMicrotask(sync);
  };
  createChangeEffect(
    () => [props.scopeKey, props.content] as const,
    () => {
      queueMicrotask(() => {
        if (textarea && props.content !== undefined)
          restoreAttachmentContent(textarea, props.content);
        sync();
      });
    },
  );
  onCleanup(() => {
    textarea?.removeEventListener("input", sync);
    textarea?.removeEventListener("kabiro-attachment-content", sync);
    textarea?.form?.removeEventListener("reset", reset);
  });
  return (
    <span
      class="attachment-composer block min-w-0 w-full basis-full"
      ref={(element) => {
        root = element;
        queueMicrotask(() => {
          if (!root?.isConnected) return;
          textarea = root?.closest("form")?.querySelector("textarea") ?? undefined;
          textarea?.addEventListener("input", sync);
          textarea?.addEventListener("kabiro-attachment-content", sync);
          textarea?.form?.addEventListener("reset", reset);
          if (textarea)
            restoreAttachmentContent(textarea, props.content ?? readAttachmentContent(textarea));
          sync();
        });
      }}
    >
      <AttachmentPicker
        horizontal
        textEntry={props.children}
        target={() => root?.closest("form") ?? undefined}
        disabled={props.disabled}
        draftId={props.draftId}
        scopeKey={props.scopeKey}
        content={content()}
        privacy={props.privacy ?? "send"}
        remove={(id) => {
          const target = root?.closest("form")?.querySelector("textarea");
          if (!target) return;
          const current = splitAttachmentContent(readAttachmentContent(target));
          restoreAttachmentContent(
            target,
            [current.text, ...current.files.filter((file) => !attachmentIDs(file).includes(id))]
              .filter(Boolean)
              .join("\n\n"),
          );
          props.onContentChange?.(readAttachmentContent(target));
          target.dispatchEvent(new Event("input", { bubbles: true }));
          target.focus({ preventScroll: true });
        }}
        prepare={() => {
          const target = root?.closest("form")?.querySelector("textarea");
          return (markdown) => {
            if (!markdown || !target?.isConnected) return;
            const current = readAttachmentContent(target);
            restoreAttachmentContent(target, `${current ? `${current}\n\n` : ""}${markdown}`);
            props.onContentChange?.(readAttachmentContent(target));
            target.dispatchEvent(new Event("input", { bubbles: true }));
          };
        }}
      />
    </span>
  );
}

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
  createChangeEffect(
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

function AttachmentFileTray(props: {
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

function AttachmentPickerToolbar(props: {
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

function AttachmentTransferList(props: { transfers: FileTransfer[]; horizontal?: boolean }) {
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
