import type { JSX } from "@solidjs/web";
import {
  createContext,
  createEffect,
  createSignal,
  onCleanup,
  untrack,
  useContext,
} from "solid-js";
import {
  type AttachmentSummary,
  attachmentIDs,
  attachmentMarkdown,
} from "#domain/conversation/attachments";
import { formatPlural, t } from "../../app/i18n/client";
import {
  getAttachmentMetadata,
  getAttachmentUsage,
} from "../../platform/server-functions/attachments";
import { serverCall } from "../../platform/server-functions/result";
import { AttachmentPendingProvider } from "../../app/ui/attachment-pending";
import {
  AttachmentFileTray,
  AttachmentPickerToolbar,
  AttachmentTransferList,
} from "./attachment-tray";
import {
  readAttachmentContent,
  restoreAttachmentContent,
  splitAttachmentContent,
} from "./composer";
import { bindAttachmentFormEvents, executeAttachmentUpload } from "./upload-runner";
import {
  ACCEPTED_ATTACHMENTS,
  ACCEPTED_IMAGES,
  type AttachmentPrivacy,
  createUploadDraftRegistry,
  draftError,
  draftRetryFiles,
  draftStatus,
  formatFileSize,
  formatFileUsage,
  isDraftBusy,
  type LimitsState,
  type UploadDraftRegistry,
} from "./upload-state";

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
  const [limitsState, setLimitsState] = createSignal<LimitsState>({ kind: "loading" });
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

  createEffect(
    () => project(),
    (id) => {
      setLimitsState({ kind: "loading" });
      let active = true;
      if (id)
        void serverCall(getAttachmentUsage({ data: [id] }))
          .then((usage) => {
            if (active) setLimitsState({ kind: "ready", limits: usage.limits });
          })
          .catch(() => {
            if (active) setLimitsState({ kind: "unavailable" });
          });
      return () => {
        active = false;
      };
    },
  );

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
      onLimits: (limits) => setLimitsState({ kind: "ready", limits }),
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

  const requestedMetadata = new Set<string>();
  createEffect(
    () => [identity(), ids()] as const,
    ([key, currentIds]) => {
      if (props.compact) return;
      for (const id of currentIds) {
        const request = `${key}:${id}`;
        if (
          untrack(() => drafts.get(key).files.some((file) => file.id === id)) ||
          requestedMetadata.has(request)
        )
          continue;
        requestedMetadata.add(request);
        void serverCall(getAttachmentMetadata({ data: [id] }))
          .then((file) => {
            const current = drafts.get(key);
            if (!current.files.some((item) => item.id === id))
              drafts.update(key, { files: [...current.files, file] });
          })
          .catch(() => {
            drafts.setError(key, t("common.attachmentDetailsUnavailable"));
          });
      }
    },
  );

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
  createEffect(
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
