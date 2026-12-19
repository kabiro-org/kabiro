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
import { attachmentIDs, attachmentMarkdown, attachmentURL } from "#domain/conversation";
import type { BootstrapAttachmentLimits } from "../../app/bootstrap/contracts";
import { t } from "../../app/i18n/client";
import { createChangeEffect } from "../../app/realtime/reads";
import { AttachmentPendingProvider } from "../../app/ui/workspace-actions";
import { Feedback } from "../../app/ui/feedback";
import { Icon } from "../../app/ui/icon";
import {
  appendTextareaAttachment,
  bindTextareaAttachments,
  readAttachmentContent,
  removeTextareaAttachment,
  restoreAttachmentContent,
} from "./composer";
import {
  ACCEPTED_ATTACHMENTS,
  ACCEPTED_IMAGES,
  type AttachmentPrivacy,
  createUploadDraftRegistry,
  draftError,
  draftRetryFiles,
  draftStatus,
  formatFileSize,
  isDraftBusy,
  type UploadDraftRegistry,
} from "./mention-text";
import {
  bindAttachmentFormEvents,
  DEFAULT_ATTACHMENT_LIMITS,
  executeAttachmentUpload,
  formatSizeRestrictions,
  localizedSelectionSummary,
  PRIVACY_KEYS,
  TRANSFER_KEYS,
  useMissingAttachmentMetadata,
} from "./upload-runner";

type AttachmentScopeValue = {
  projectId(): string | undefined;
  identity(): string;
  limits(): BootstrapAttachmentLimits;
  pending(): boolean;
  begin(): () => void;
  drafts: UploadDraftRegistry;
};
const AttachmentScope = createContext<AttachmentScopeValue | null>(null);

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
        pending: () => uploads() > 0,
        drafts,
        begin: () => {
          setUploads((v) => v + 1);
          return () => {
            if (alive) setUploads((v) => v - 1);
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
  ref?(handle: AttachmentPickerHandle | undefined): void;
}) {
  const helpID = `attachment-help-${createUniqueId()}`;
  const scope = useContext(AttachmentScope);
  const drafts = scope?.drafts ?? createUploadDraftRegistry();
  const identity = () =>
    JSON.stringify([
      scope?.projectId(),
      props.scopeKey ?? scope?.identity(),
      props.draftId ?? null,
      props.fieldKey ?? null,
    ]);
  const draft = () => drafts.get(identity());
  const busy = () => isDraftBusy(draft());
  const blocked = () => Boolean(props.disabled || busy());
  const ids = () => attachmentIDs(props.content ?? "");
  const uploaded = () => draft().files.filter((f) => ids().includes(f.id));
  const prepared = () => (props.compact ? draft().queued : [...uploaded(), ...draft().queued]);
  const limits = () => scope?.limits() ?? DEFAULT_ATTACHMENT_LIMITS;
  const [dragging, setDragging] = createSignal(false);

  const horiz = () => Boolean(props.horizontal);
  const showBtn = () => props.showButton !== false;
  const isMsg = () => ["send", "personal", "feedback"].includes(props.privacy ?? "save");
  const sizeRestrictions = () => formatSizeRestrictions(limits(), isMsg());
  const privacy = () => t(PRIVACY_KEYS[props.privacy ?? (props.draftId ? "create" : "save")]);
  const summary = () =>
    localizedSelectionSummary(
      ids().length,
      draft().queued.length,
      uploaded(),
      limits(),
      sizeRestrictions(),
    );

  let input: HTMLInputElement | undefined;
  let listEl: HTMLUListElement | undefined;
  let disposed = false;
  let pickerId: string | undefined;
  let submittedId: string | undefined;
  let unbindEvents: (() => void) | undefined;

  createChangeEffect(identity, () => {
    if (listEl) listEl.scrollLeft = 0;
  });
  useMissingAttachmentMetadata(drafts, identity, ids, () => props.compact);

  const declineBusy = () =>
    !props.disabled && busy() && drafts.setError(identity(), t("common.attachmentBusyUpload"));
  async function upload(files: File[], retry = false) {
    if (disposed || !files.length) return;
    if (blocked()) return declineBusy();
    const projectId = scope?.projectId();
    const key = identity();
    if (!projectId) return drafts.setError(key, t("common.attachmentSelectProjectFirst"));
    await executeAttachmentUpload({
      files,
      retry,
      projectId,
      draftId: props.draftId,
      key,
      isMessage: isMsg(),
      content: props.content ?? "",
      limits: limits(),
      drafts,
      beginScopeUpload: scope?.begin,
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
    return () => {
      props.ref?.(undefined);
    };
  });

  const dropQueued = (id: string) =>
    drafts.update(identity(), { queued: draft().queued.filter((i) => i.id !== id) });
  onCleanup(() => {
    disposed = true;
    unbindEvents?.();
  });

  const hasFiles = () => Boolean(uploaded().length || draft().queued.length);
  const statusText = () => draftStatus(draft(), hasFiles());
  const errorText = () => draftError(draft());
  const activeTransfers = () => draft().transfers.filter((f) => f.state.kind !== "ready");

  return (
    <div
      class={[
        "attachment-insert flex flex-wrap items-center gap-2 text-ink min-w-0 font-sans text-sm font-normal leading-[var(--leading-label)] normal-case tracking-normal [&_small]:text-sm [&_small]:font-normal [&_small]:normal-case [&_small]:tracking-normal [&_small]:leading-[var(--leading-label)]",
        horiz() ? "attachment-insert-strip p-0" : "py-2",
        {
          "attachment-insert-compact has-[>input:only-child]:p-0 [&:has(>.attachment-toolbar:empty):not(:has(.attachment-files,.inline-error,.attachment-transfer-list,.attachment-drop-hint))]:p-0":
            Boolean(props.compact),
        },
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
      <Show when={prepared().length}>
        <div
          class={[
            "attachment-files min-w-0 w-full basis-full",
            horiz() ? "attachment-strip flex items-center" : "block",
          ]}
        >
          <ul
            ref={listEl}
            class={[
              "attachment-pending-list gap-2 m-0 list-none",
              horiz()
                ? "flex flex-1 flex-nowrap min-w-0 overflow-x-auto overscroll-x-contain p-1 scroll-px-1 [scrollbar-width:thin] [scrollbar-color:var(--line-strong)_transparent] focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-[2px]"
                : "grid grid-cols-[repeat(auto-fit,minmax(min(100%,16rem),1fr))] basis-full p-0",
            ]}
            aria-label={t("common.attachmentPreparedListAria")}
            tabindex={horiz() ? 0 : undefined}
          >
            <For each={prepared()} keyed={(file) => file.id}>
              {(file) => {
                const queued = () => draft().queued.some((i) => i.id === file().id);
                const img = () => file().mediaType.startsWith("image/");
                return (
                  <li
                    class={[
                      "attachment-file grid items-center gap-x-2 gap-y-1 min-w-0 border border-line-default rounded-control bg-input",
                      horiz()
                        ? `flex-none ${queued() ? "basis-[17rem] grid-cols-[minmax(0,1fr)_auto_auto]" : "basis-[13rem] grid-cols-[minmax(0,1fr)_auto]"} p-1`
                        : "grid-cols-[minmax(0,1fr)_auto] p-2",
                    ]}
                  >
                    <a
                      class={[
                        "attachment-file-open group/file-open flex items-center",
                        horiz() ? "gap-2" : "gap-3",
                        "min-w-0 text-ink no-underline rounded-xs focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-1",
                      ]}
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
                      <span
                        class={[
                          "attachment-file-preview grid place-items-center flex-none",
                          horiz() ? "basis-8 size-8" : "basis-12 size-12",
                          "rounded-xs overflow-hidden text-river-deep bg-accent [&>img]:size-full [&>img]:object-cover [&>svg]:size-6",
                        ]}
                      >
                        <Show when={img()} fallback={<Icon name="file" />}>
                          <img src={attachmentURL(file().id, 0)} alt="" width={48} height={48} />
                        </Show>
                      </span>
                      <span
                        class={[
                          "attachment-file-details grid grid-cols-[minmax(0,1fr)]",
                          horiz() ? "gap-0.5" : "gap-1",
                          "min-w-0",
                        ]}
                      >
                        <span class="attachment-file-name overflow-hidden text-ellipsis whitespace-nowrap font-medium group-hover/file-open:underline group-hover/file-open:underline-offset-[0.16em]">
                          {file().name}
                        </span>
                        <small
                          class={[
                            "flex min-w-0 items-center gap-2 text-ink-muted",
                            { "whitespace-nowrap": Boolean(horiz()) },
                          ]}
                        >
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
                        class={[
                          "quiet-button attachment-file-attach",
                          horiz() ? "row-start-1" : "row-start-2",
                        ]}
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
                        {t(horiz() ? "common.attachmentAttach" : "common.attachmentAttachToDraft")}
                      </button>
                    </Show>
                    <Show when={Boolean(props.remove) || queued()}>
                      <button
                        type="button"
                        class="quiet-button attachment-file-remove grid place-items-center min-w-[var(--control-height)] min-h-[var(--control-height)] p-1 max-[480px]:min-w-11 max-[480px]:min-h-11 pointer-coarse:min-w-11 pointer-coarse:min-h-11 [&>svg]:size-[var(--control-icon-size)]"
                        disabled={blocked()}
                        aria-label={t("common.attachmentRemoveAria", { name: file().name })}
                        onClick={() => {
                          const id = file().id;
                          props.remove?.(id);
                          dropQueued(id);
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
        <Show when={showBtn()}>
          <button
            type="button"
            class={[
              "quiet-button attachment-add inline-flex items-center gap-2 [&>svg]:size-4 max-[480px]:min-w-11 max-[480px]:min-h-11 pointer-coarse:min-w-11 pointer-coarse:min-h-11",
              { "justify-center min-w-[var(--control-height)] px-2": Boolean(horiz()) },
            ]}
            onClick={() => choose()}
            disabled={blocked()}
            aria-label={t("common.attachmentAddAria")}
            aria-describedby={horiz() ? helpID : undefined}
            title={t("common.attachmentAddTitle", {
              sizeRestrictions: sizeRestrictions(),
              privacy: privacy(),
            })}
          >
            <Icon name="attachment" />
            <span class={horiz() ? "sr-only" : undefined}>
              {t(busy() ? "common.attachmentPreparingFile" : "common.attachmentAddFile")}
            </span>
          </button>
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
        <Show when={horiz() && (ids().length || draft().queued.length)}>
          <small
            class="attachment-count flex-[1_0_11em] min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-ink-muted tabular-nums"
            title={summary()}
          >
            {summary()}
          </small>
        </Show>
        <Show when={horiz() && showBtn()}>
          <span class="sr-only" id={helpID}>
            {t("common.attachmentSupportedHelp", {
              sizeRestrictions: sizeRestrictions(),
              privacy: privacy(),
            })}
          </span>
        </Show>
        <Show when={!horiz() && showBtn()}>
          <small class="attachment-restrictions basis-full [overflow-wrap:anywhere] text-ink-muted">
            {t("common.attachmentSupportedFormats", { sizeRestrictions: sizeRestrictions() })}
          </small>
        </Show>
        <Show when={!horiz() && hasFiles()}>
          <small
            class="attachment-privacy basis-full order-4 [overflow-wrap:anywhere] text-ink-muted"
            title={privacy()}
          >
            {privacy()}
          </small>
        </Show>
      </div>
      <Show when={errorText()}>
        <p class="inline-error basis-full m-0" role="alert">
          {errorText()}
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
          class={[
            "attachment-transfer-list basis-full gap-2 m-0 p-0 list-none",
            horiz()
              ? "flex flex-nowrap min-w-0 overflow-x-auto [scrollbar-width:thin] [scrollbar-color:var(--line-strong)_transparent]"
              : "grid",
          ]}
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
                <li
                  class={[
                    "grid items-center gap-x-3 gap-y-1 max-w-[32rem]",
                    horiz()
                      ? "flex-none basis-[13rem] grid-cols-[minmax(0,1fr)]"
                      : "grid-cols-[minmax(0,1fr)_auto] max-[480px]:grid-cols-[minmax(0,1fr)]",
                  ]}
                >
                  <span
                    class={[
                      "attachment-transfer-name min-w-0",
                      horiz()
                        ? "overflow-hidden text-ellipsis whitespace-nowrap"
                        : "[overflow-wrap:anywhere]",
                    ]}
                  >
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
  let textarea: HTMLTextAreaElement | undefined;
  let unbind: (() => void) | undefined;
  const [content, setContent] = createSignal("");
  const sync = () => setContent(textarea ? readAttachmentContent(textarea) : "");
  const findTextarea = () => root?.closest("form")?.querySelector("textarea") ?? undefined;

  createChangeEffect(
    () => [props.scopeKey, props.content] as const,
    () =>
      queueMicrotask(() => {
        if (textarea && props.content !== undefined)
          restoreAttachmentContent(textarea, props.content);
        sync();
      }),
  );
  onCleanup(() => unbind?.());

  return (
    <span
      class="attachment-composer block min-w-0 w-full basis-full"
      ref={(el) => {
        root = el;
        queueMicrotask(() => {
          if (!root?.isConnected) return;
          unbind?.();
          textarea = findTextarea();
          unbind = textarea ? bindTextareaAttachments(textarea, sync, props.content) : undefined;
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
        remove={(id) => removeTextareaAttachment(findTextarea(), id, props.onContentChange)}
        prepare={() => (md) => appendTextareaAttachment(findTextarea(), md, props.onContentChange)}
      />
    </span>
  );
}
