import {
  type Accessor,
  createMemo,
  createSignal,
  For,
  onCleanup,
  onSettled,
  Show,
  useContext,
} from "solid-js";
import type { z } from "zod";
import type { ReviewFeedback, reviewRegion, VisualReview } from "#domain/review";
import { formatDateTime, formatPlural, t } from "../../app/i18n/client";
import { isUuid } from "../../app/navigation/params";
import { createAsyncRead } from "../../app/realtime/reads";
import { MentionContext } from "../../app/ui/client";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../app/ui/collapsible";
import { Icon } from "../../app/ui/icon";
import { Textarea } from "../../app/ui/input";
import { Popover, PopoverClose, PopoverContent, PopoverTrigger } from "../../app/ui/popover";
import { attachmentText, replaceAttachmentText } from "../../planning/attachments/composer";
import { TextareaAttachments } from "../../planning/attachments/ui";
import { markdownHTML } from "../../planning/editor/client";
import {
  createReviewFeedback,
  getVisualReview,
  sendReviewRevision,
  updateReviewFeedback,
} from "../../platform/server-functions/coding";
import { APIRequestError, protocolRequest } from "../../shared/api-client";
import { createSettingsAction } from "../../shared/settings-action";
import {
  buildFeedbackAnnotation,
  type PanelReviewCapture,
  type ReviewLoadState,
  reviewTime,
} from "./panel-state";

export function useReviewFeedback(options: {
  changeID: () => string;
  attemptID?: () => string | undefined;
  projectID?: () => string | undefined;
  active?: () => boolean;
  readOnly?: () => boolean;
  scope?: () => string;
}) {
  const scopeKey = () => options.scope?.() ?? options.changeID();
  const action = createSettingsAction({
    fallbackError: t("workspace.reviewSaveFailedRetry"),
    scope: scopeKey,
  });
  const [sendingRevision, setSendingRevision] = createSignal(false);
  const [replies, setReplies] = createSignal<Record<string, string>>(() => {
    scopeKey();
    return {};
  });
  const query = createAsyncRead<
    VisualReview,
    { readonly changeID: string; readonly attemptID?: string | undefined }
  >({
    scope: () => {
      const changeID = options.changeID();
      const attemptID = options.attemptID?.();
      return changeID ? { changeID, ...(attemptID ? { attemptID } : {}) } : undefined;
    },
    readSource: ({ changeID }) => {
      const projectId = options.projectID?.();
      return projectId && options.active?.() !== false
        ? { projectId, scope: "review", resourceId: changeID }
        : null;
    },
    fetch: ({ changeID }, signal) =>
      getVisualReview({ data: changeID, ...(signal ? { signal } : {}) }),
    fallbackError: t("workspace.reviewLoadFailed"),
    shouldRefresh: () => !action.busy(),
    onError: () => {
      if (!action.error()) action.setError(t("workspace.reviewLoadFailed"));
    },
  });
  const loadState = createMemo<ReviewLoadState>(() => {
    const cur = query.data();
    return cur
      ? { kind: "loaded", view: cur }
      : query.error()
        ? { kind: "failed" }
        : { kind: "loading" };
  });
  const view = () => {
    const s = loadState();
    return s.kind === "loaded" ? s.view : undefined;
  };
  const reload = async () => {
    await query.reload();
    if (query.error()) throw new Error(query.error());
  };
  async function runMutation(kind: "feedback" | "update" | "send", execute: () => Promise<void>) {
    const scope = action.disposed() ? "" : scopeKey();
    const isCurrent = () => !action.disposed() && scopeKey() === scope;
    if (kind === "send") setSendingRevision(true);
    const result = await action.run(
      async () => {
        await execute();
        if (!isCurrent()) return undefined;
        await reload().catch(() => {
          if (isCurrent()) action.setError(t("workspace.reviewSavedRefreshFailed"));
        });
        return kind === "feedback"
          ? t("workspace.reviewFeedbackSavedNotice")
          : kind === "send"
            ? t("workspace.reviewRevisionRequestedNotice")
            : undefined;
      },
      {
        isCurrent,
        notice: (msg) => msg,
        onError: (cause) => {
          if (cause instanceof APIRequestError && cause.status >= 400 && cause.status < 500)
            void reload().catch(() => {});
        },
        onFinally: () => {
          if (kind === "send") setSendingRevision(false);
        },
      },
    );
    return result.ok;
  }
  return {
    query,
    action,
    loadState,
    view,
    feedback: () => view()?.feedback ?? [],
    readOnly: () => Boolean(options.readOnly?.() || view()?.readOnly),
    sendingRevision,
    replies,
    setReply: (id: string, value: string) => setReplies((prev) => ({ ...prev, [id]: value })),
    reload,
    async forceReload() {
      action.clearError();
      await reload().catch(() => action.setError(t("workspace.reviewLoadFailed")));
    },
    createFeedback: (input: {
      body: string;
      kind?: "comment" | "thread";
      capture?: PanelReviewCapture | undefined;
    }) =>
      runMutation("feedback", async () => {
        const changeID = options.changeID();
        let annotation: Record<string, unknown> | undefined;
        if (input.capture) {
          let media: { id: string; page?: string | undefined } | undefined;
          if (input.capture.frame) {
            const form = new FormData();
            form.set("id", input.capture.id);
            form.set("frame", input.capture.frame, "frame.jpg");
            form.set("context", JSON.stringify(input.capture.context));
            try {
              media = await protocolRequest(
                {
                  safeParse(value: unknown) {
                    if (!value || typeof value !== "object") return { success: false as const };
                    const rec = value as Record<string, unknown>;
                    if (!isUuid(rec["id"])) return { success: false as const };
                    if (rec["page"] !== undefined && typeof rec["page"] !== "string")
                      return { success: false as const };
                    return {
                      success: true as const,
                      data: { id: rec["id"], page: rec["page"] as string | undefined },
                    };
                  },
                },
                `/api/changes/${changeID}/review/stills`,
                { method: "POST", body: form },
              );
            } catch (cause) {
              if (input.capture.context.source === "recording") throw cause;
              action.setNotice(t("workspace.reviewContextImageFailed"));
            }
          }
          annotation = buildFeedbackAnnotation(input.capture, media);
        }
        await createReviewFeedback({
          data: {
            id: changeID,
            input: {
              commandId: crypto.randomUUID(),
              kind: input.kind ?? "thread",
              body: input.body,
              ...(annotation ? { annotation } : {}),
            } as Parameters<typeof createReviewFeedback>[0]["data"]["input"],
          },
        });
      }),
    updateFeedback: (
      item: Pick<ReviewFeedback, "id" | "version">,
      act: "reply" | "resolve" | "reopen",
      reply?: string,
    ) =>
      runMutation("update", () =>
        updateReviewFeedback({
          data: {
            id: options.changeID(),
            input: {
              commandId: crypto.randomUUID(),
              feedbackId: item.id,
              expectedVersion: item.version,
              action: act,
              ...(reply ? { body: reply } : {}),
            },
          },
        }).then(() => undefined),
      ),
    sendRevision: (pending: readonly Pick<ReviewFeedback, "id" | "version">[]) =>
      runMutation("send", () =>
        sendReviewRevision({
          data: {
            id: options.changeID(),
            input: {
              commandId: crypto.randomUUID(),
              feedback: pending.map((i) => ({ id: i.id, version: i.version })),
            },
          },
        }).then(() => undefined),
      ),
  };
}

const TEXT_ACTION =
  "review-text-action inline-flex items-center gap-1 min-h-[var(--control-height)] p-0 border-0 rounded-xs shadow-none bg-transparent text-ink-muted [font:inherit] cursor-pointer text-start transition-colors hover:not-disabled:bg-transparent hover:not-disabled:text-ink pointer-coarse:min-w-11 pointer-coarse:min-h-11 pointer-coarse:px-2";
const COMPOSER_TEXTAREA =
  "block w-full min-h-8 max-h-[7.5rem] m-0 px-1.5 py-1 border-0 rounded-xs bg-transparent text-ink font-sans text-sm font-normal leading-[1.4] resize-none shadow-none focus:outline-none";
const COMPOSER_SEND =
  "review-composer-send flex-none min-h-[1.75rem] px-3 py-0 border-0 rounded-pill shadow-none bg-[color-mix(in_srgb,var(--color-ink)_9%,transparent)] text-ink font-sans text-xs font-medium leading-none cursor-pointer whitespace-nowrap transition-colors hover:not-disabled:bg-[color-mix(in_srgb,var(--color-ink)_15%,transparent)] disabled:opacity-35 disabled:cursor-default pointer-coarse:min-h-[var(--touch-target)] pointer-coarse:min-w-[var(--touch-target)]";
const MESSAGE_BODY =
  "review-message-body markdown-body whitespace-normal [&>:first-child]:mt-0 [&>:last-child]:mb-0 [&_a]:text-river-deep [&_a]:underline-offset-[0.16em] [&_.kabiro-mention]:text-river-deep [&_.kabiro-mention]:font-medium [&_.kabiro-mention]:whitespace-normal [&_.kabiro-attachment-preview]:block [&_.kabiro-attachment-preview]:w-fit [&_.kabiro-attachment-preview]:max-w-full [&_.kabiro-attachment-preview]:text-river-deep [&_.kabiro-attachment-preview]:no-underline [&_.kabiro-attachment-preview]:rounded-control [&_.kabiro-attachment-preview:focus-visible]:outline-2 [&_.kabiro-attachment-preview:focus-visible]:outline-focus [&_.kabiro-attachment-preview:focus-visible]:outline-offset-1 [&_.kabiro-attachment-image]:block [&_.kabiro-attachment-image]:max-w-full [&_.kabiro-attachment-image]:max-h-[32rem] [&_.kabiro-attachment-image]:w-auto [&_.kabiro-attachment-image]:h-auto [&_.kabiro-attachment-image]:object-contain [&_.kabiro-attachment-preview_.kabiro-attachment-image]:my-0 [&_.attachment-image-action]:inline-flex [&_.attachment-image-action]:items-center [&_.attachment-image-action]:min-h-[var(--control-height)] [&_.attachment-image-action]:text-river-deep [&_.attachment-image-action]:font-sans [&_.attachment-image-action]:text-sm [&_.attachment-image-action]:font-medium [&_.attachment-image-action]:leading-[var(--leading-label)] [&_.attachment-image-action]:underline [&_.attachment-image-action]:underline-offset-[0.16em] [&_.kabiro-attachment-file]:inline-block [&_.kabiro-attachment-file]:max-w-full [&_.kabiro-attachment-file]:overflow-hidden [&_.kabiro-attachment-file]:text-ellipsis [&_.kabiro-attachment-file]:whitespace-nowrap [&_.kabiro-attachment-file]:align-middle [&_.kabiro-attachment-file]:p-3 [&_.kabiro-attachment-file]:text-river-deep [&_.kabiro-attachment-file]:bg-input [&_.kabiro-attachment-file]:border [&_.kabiro-attachment-file]:border-line-default [&_.kabiro-attachment-file]:rounded-control [&_.kabiro-attachment-file]:no-underline [&_.kabiro-attachment-file:hover]:bg-accent-strong [&_.kabiro-attachment-file:hover]:underline";

function handleComposerKeyDown(
  event: KeyboardEvent & { currentTarget: HTMLFormElement },
  disabled: boolean,
  hasText: boolean,
  onEscape?: () => void,
) {
  if (disabled) return;
  if (event.key === "Escape" && onEscape) {
    event.preventDefault();
    event.stopPropagation();
    onEscape();
  } else if (event.key === "Enter" && !event.shiftKey && !event.isComposing && hasText) {
    event.preventDefault();
    event.currentTarget.requestSubmit();
  }
}

const MarkdownBlock = (props: { body: string; class: string }) => {
  const html = createMemo(() => markdownHTML(props.body));
  return <div class={props.class} innerHTML={html()} />;
};

function ReviewAttachmentTextarea(props: {
  scopeKey: string;
  content: string;
  disabled: boolean;
  labelClass: string;
  srLabel: string;
  ariaLabel?: string | undefined;
  placeholder: string;
  textareaRef: (el: HTMLTextAreaElement) => void;
  onContentChange(value: string): void;
  onAfterInput?: (() => void) | undefined;
}) {
  let textarea: HTMLTextAreaElement | undefined;
  let unbindMentions: (() => void) | undefined;
  const bindMentions = useContext(MentionContext);
  onCleanup(() => unbindMentions?.());
  return (
    <TextareaAttachments
      disabled={props.disabled}
      scopeKey={props.scopeKey}
      privacy="feedback"
      content={props.content}
      onContentChange={props.onContentChange}
    >
      <label class={`${props.labelClass} block w-full m-0`}>
        <span class="sr-only">{props.srLabel}</span>
        <Textarea
          ref={(el) => {
            textarea = el;
            unbindMentions?.();
            unbindMentions = bindMentions?.(el);
            props.textareaRef(el);
          }}
          class={COMPOSER_TEXTAREA}
          rows={1}
          aria-label={props.ariaLabel}
          value={attachmentText(props.content)}
          maxlength={2000}
          disabled={props.disabled}
          placeholder={props.placeholder}
          onValueChange={() => {
            if (textarea) props.onContentChange(replaceAttachmentText(props.content, textarea));
            props.onAfterInput?.();
          }}
        />
      </label>
    </TextareaAttachments>
  );
}

export function ReviewComposer(props: {
  attachmentScopeKey?: string | undefined;
  plain?: boolean | undefined;
  body: string;
  busy: boolean;
  locked?: boolean | undefined;
  active: boolean;
  inlineBar?: boolean | undefined;
  placeholder?: string | undefined;
  source?: string | undefined;
  hint?: string | undefined;
  error?: string | undefined;
  image?: string | undefined;
  onBody(value: string): void;
  onSubmit(event: SubmitEvent): void;
  onCancel(): void;
  onDismiss?: (() => void) | undefined;
}) {
  let input: HTMLTextAreaElement | undefined;
  const autoResize = () => {
    if (!input) return;
    input.style.height = "auto";
    input.style.height = `${Math.min(140, Math.max(32, input.scrollHeight))}px`;
  };
  onSettled(() => {
    if (!input?.isConnected) return;
    if (props.active && !props.locked) input.focus({ preventScroll: true });
    autoResize();
  });
  const disabled = () => Boolean(props.busy || props.locked);
  const closeButton = () => (
    <button
      type="button"
      class="bare-icon review-composer-close flex-none size-6 pointer-coarse:min-h-[var(--touch-target)] pointer-coarse:min-w-[var(--touch-target)]"
      aria-label={t("workspace.reviewComposerCancelAria")}
      title={t("common.cancel")}
      disabled={disabled()}
      onClick={() => props.onCancel()}
    >
      <Icon name="close" />
    </button>
  );

  return (
    <form
      class={`review-composer flex flex-col gap-1.5 px-2.5 py-2 rounded-md transition-[border-color,background-color] duration-[var(--duration-fast)] ${props.inlineBar ? "is-inline-bar mb-1 border border-transparent bg-subpane shadow-none focus-within:border-line-default focus-within:bg-input" : props.plain ? "border border-line-subtle bg-subpane font-sans focus-within:border-line-default focus-within:bg-input" : "is-popover border border-line-subtle bg-popover shadow-float"}`}
      aria-label={t("workspace.reviewComposerAria")}
      onSubmit={(event) => props.onSubmit(event)}
      onKeyDown={(event) =>
        handleComposerKeyDown(
          event,
          disabled(),
          Boolean(props.body.trim()),
          props.inlineBar ? undefined : (props.onDismiss ?? props.onCancel),
        )
      }
    >
      <Show when={props.source && !props.inlineBar}>
        <div class="review-composer-meta flex items-center justify-between gap-2 text-xs text-ink-muted">
          <span
            class={`review-composer-source truncate text-ink-muted ${props.plain ? "font-mono text-[11px] font-medium" : "text-xs"}`}
          >
            {props.source}
          </span>
          <div class="flex flex-none items-center gap-2">
            <Show when={props.hint}>
              {(h) => <span class="text-[11px] text-ink-faint">{h()}</span>}
            </Show>
            {closeButton()}
          </div>
        </div>
      </Show>
      <div class="review-composer-row flex items-center gap-1.5 min-w-0 [&>.attachment-composer]:flex-auto [&>.attachment-composer]:block [&>.attachment-composer]:min-w-0 [&_.attachment-insert]:flex [&_.attachment-insert]:flex-row [&_.attachment-insert]:items-center [&_.attachment-insert]:flex-wrap [&_.attachment-insert]:gap-1 [&_.attachment-insert]:w-full [&_.attachment-insert]:min-w-0 [&_.attachment-text-entry]:flex-[1_1_12rem] [&_.attachment-text-entry]:min-w-0 [&_.attachment-toolbar]:flex-none [&_.attachment-toolbar]:basis-auto [&_.attachment-toolbar]:m-0 [&_.attachment-toolbar]:p-0 [&_.attachment-toolbar]:border-0">
        <Show
          when={!props.plain && props.attachmentScopeKey}
          fallback={
            <Textarea
              ref={(el) => {
                input = el;
              }}
              rows={1}
              class="block min-h-8 w-full flex-1 resize-none border-0 bg-transparent px-1 py-1 font-sans text-xs leading-[1.5] text-ink shadow-none outline-none focus-visible:outline-none placeholder:text-ink-faint"
              aria-label={t("workspace.reviewComposerCommentLabel")}
              placeholder={props.placeholder ?? t("workspace.reviewComposerCommentPlaceholder")}
              value={props.body}
              disabled={disabled()}
              onValueChange={(next) => {
                props.onBody(next);
                autoResize();
              }}
            />
          }
        >
          {(scopeKey) => (
            <ReviewAttachmentTextarea
              scopeKey={scopeKey()}
              content={props.body}
              disabled={disabled()}
              labelClass="review-composer-field"
              srLabel={t("workspace.reviewComposerCommentLabel")}
              ariaLabel={t("workspace.reviewComposerCommentLabel")}
              placeholder={
                props.placeholder ??
                t(
                  props.inlineBar
                    ? "workspace.reviewComposerGeneralPlaceholder"
                    : "workspace.reviewComposerCommentPlaceholder",
                )
              }
              textareaRef={(el) => {
                input = el;
              }}
              onContentChange={props.onBody}
              onAfterInput={autoResize}
            />
          )}
        </Show>
        <button
          type="submit"
          class={COMPOSER_SEND}
          aria-label={t(
            props.busy ? "workspace.reviewComposerSavingAria" : "workspace.reviewComposerPostAria",
          )}
          title={t("workspace.reviewComposerPostTitle")}
          disabled={disabled() || !props.body.trim()}
        >
          {props.busy ? "…" : t("workspace.reviewComposerPost")}
        </button>
        <Show when={!props.inlineBar && !props.source}>{closeButton()}</Show>
      </div>
      <Show when={props.error}>
        {(err) => (
          <p role="alert" class="m-0 text-xs text-danger">
            {err()}
          </p>
        )}
      </Show>
      <Show when={props.image && !props.inlineBar}>
        <figure class="review-context-preview is-compact m-0 max-h-24 overflow-hidden rounded-xs [&>img]:block [&>img]:max-w-full [&>img]:max-h-20 [&>img]:object-contain [&>img]:object-left [&>img]:h-auto [&>img]:mt-1">
          <img src={props.image} alt={t("workspace.reviewFrameAltCaptured")} />
        </figure>
      </Show>
    </form>
  );
}

const formatMessageTime = (value: string) =>
  formatDateTime(value, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

function feedbackThreadStatus(item: ReviewFeedback): string | undefined {
  if (item.state === "implemented") return t("workspace.feedbackStatusReadyToRecheck");
  if (item.state === "resolved") return t("common.resolved");
  if (item.correctionState === "running") return t("workspace.feedbackStatusRevisionRunning");
  if (item.correctionState === "sent") return t("workspace.feedbackStatusRevisionSent");
  if (item.correctionState === "retry") return t("workspace.feedbackStatusRevisionRetry");
  return undefined;
}

const ReviewAuthorByline = (props: { author: string; createdAt: string; title?: string }) => {
  const parts = () => props.author.trim().split(/\s+/);
  return (
    <>
      <span
        class="review-avatar inline-flex items-center justify-center size-6 flex-none rounded-pill bg-[color-mix(in_srgb,var(--color-ink)_8%,transparent)] text-ink text-[10.5px] font-semibold"
        aria-hidden="true"
      >
        {`${parts()[0]?.[0] ?? ""}${parts()[1]?.[0] ?? ""}`.toLocaleUpperCase()}
      </span>
      <div class="review-message-byline flex flex-[1_1_9rem] min-w-0 flex-row items-baseline flex-wrap gap-1.5 leading-[var(--leading-label)] [&>strong]:text-sm [&>strong]:font-medium [&>strong]:[overflow-wrap:anywhere] [&>time]:text-ink-muted [&>time]:text-xs">
        <strong>{props.author}</strong>
        <time class="tabular-nums" datetime={props.createdAt} title={props.title}>
          {formatMessageTime(props.createdAt)}
        </time>
      </div>
    </>
  );
};

export function FeedbackItem(props: {
  item: ReviewFeedback;
  mediaURL(id: string): string;
  canResolve: boolean;
  readOnly: boolean;
  previous: boolean;
  pinLabel: string;
  reply: string;
  onReply(value: string): void;
  canSeek: boolean;
  onSeek(): void;
  busy: boolean;
  onAction(action: "reply" | "resolve" | "reopen", body?: string): Promise<boolean>;
}) {
  const [replying, setReplying] = createSignal<boolean>((prev) =>
    props.reply ? true : (prev ?? false),
  );
  const [contextOpen, setContextOpen] = createSignal(false);
  const [thumbnailFailed, setThumbnailFailed] = createSignal(false);
  let replyToggle: HTMLButtonElement | undefined;
  let replyInput: HTMLTextAreaElement | undefined;
  onSettled(() => {
    if (replying()) replyInput?.focus({ preventScroll: true });
  });

  const ann = () => props.item.annotation;
  const shortSha = () => props.item.commitSha.slice(0, 8);
  const timeSourceLabel = () =>
    t("workspace.feedbackVideoTime", {
      time: reviewTime(
        ((ann()?.source === "recording" ? (ann() as { timestampMs: number }).timestampMs : 0) ??
          0) / 1000,
        true,
      ),
    });
  const status = () => feedbackThreadStatus(props.item);
  const readyForRecheck = () =>
    props.item.kind === "thread" &&
    props.item.state !== "resolved" &&
    (props.item.state === "implemented" || props.item.correctionState === "sent");
  const replyMessage = (m: Accessor<ReviewFeedback["messages"][number]>) => (
    <div class="review-message">
      <header class="review-message-heading flex items-center flex-wrap gap-2">
        <ReviewAuthorByline author={m().author} createdAt={m().createdAt} />
      </header>
      <MarkdownBlock
        body={m().body}
        class={`${MESSAGE_BODY} ms-[calc(var(--space-8)+var(--space-2))]`}
      />
    </div>
  );

  return (
    <article
      id={`review-feedback-${props.item.id}`}
      class="review-feedback py-3 px-0 border-b border-line-subtle first:pt-0 focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-[3px] [&_small]:text-xs"
      tabindex="-1"
      aria-label={t(
        props.item.kind === "thread"
          ? "workspace.feedbackAriaThreadBy"
          : "workspace.feedbackAriaCommentBy",
        { author: props.item.author },
      )}
    >
      <header class="review-message-heading flex items-center flex-wrap gap-2">
        <ReviewAuthorByline
          author={props.item.author}
          createdAt={props.item.createdAt}
          title={t(
            props.previous
              ? "workspace.feedbackTimeTitlePrevious"
              : "workspace.feedbackTimeTitleCurrent",
            { time: formatMessageTime(props.item.createdAt), sha: shortSha() },
          )}
        />
        <Show when={props.item.kind === "thread" && status()}>
          <span
            class={`review-thread-state is-${props.item.state} ms-auto inline-flex items-center rounded-pill bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] px-2 py-0.5 text-[11px] font-medium leading-[1.3] ${props.item.state === "implemented" ? "text-ink" : "text-ink-muted"}`}
          >
            {status()}
          </span>
        </Show>
      </header>
      <div class="review-message-content ms-[calc(var(--space-6)+var(--space-2))] mt-1">
        <Show when={ann()}>
          {(currentAnnotation) => (
            <div class="review-source relative flex items-baseline flex-wrap gap-x-3 text-xs text-river-deep">
              <Show when={props.canSeek}>
                <button
                  type="button"
                  class="review-text-action review-seek inline-flex items-center gap-1 min-h-6 px-1.5 py-0.5 border-0 rounded-xs bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] font-mono text-[11px] font-medium tabular-nums text-ink cursor-pointer transition-colors hover:bg-[color-mix(in_srgb,var(--color-ink)_10%,transparent)] [&>svg]:size-2.5"
                  onClick={() => {
                    setContextOpen(false);
                    props.onSeek();
                  }}
                >
                  <Icon name="play" />
                  {timeSourceLabel()}
                </button>
              </Show>
              <Popover open={contextOpen()} onOpenChange={setContextOpen}>
                <PopoverTrigger
                  class={`${TEXT_ACTION} review-context-trigger max-w-full text-xs`}
                  aria-label={props.canSeek ? t("workspace.feedbackViewSavedFrameAria") : undefined}
                  title={t("workspace.feedbackContextSaved")}
                >
                  <Show when={!thumbnailFailed() && currentAnnotation().mediaId}>
                    {(mediaID) => (
                      <img
                        class="review-context-thumbnail w-8 h-6 object-cover rounded-xs bg-subpane"
                        src={props.mediaURL(mediaID())}
                        alt=""
                        loading="lazy"
                        onError={() => setThumbnailFailed(true)}
                      />
                    )}
                  </Show>
                  <Show
                    when={!props.canSeek}
                    fallback={<span class="sr-only">{t("workspace.feedbackSavedQaFrame")}</span>}
                  >
                    {currentAnnotation().source === "preview"
                      ? currentAnnotation().element
                        ? t("workspace.feedbackLivePreviewElement", {
                            element: currentAnnotation().element ?? "",
                          })
                        : t("workspace.feedbackLivePreview")
                      : timeSourceLabel()}
                  </Show>
                  <Show when={props.canSeek && thumbnailFailed()}>
                    <Icon name="preview" />
                  </Show>
                </PopoverTrigger>
                <PopoverContent
                  class="review-source-popover w-[min(22rem,calc(100vw-var(--space-6)))] max-h-96"
                  align="end"
                  aria-label={t("workspace.feedbackContextSaved")}
                >
                  <header class="review-context-heading flex items-center justify-between gap-2 mb-2 [&>strong]:text-sm [&>strong]:font-medium">
                    <strong>{t("workspace.feedbackContextSaved")}</strong>
                    <PopoverClose
                      class="bare-icon flex-none"
                      aria-label={t("workspace.feedbackCloseContext")}
                      title={t("workspace.feedbackCloseContext")}
                    >
                      <Icon name="close" />
                    </PopoverClose>
                  </header>
                  <small>
                    {t(
                      props.previous
                        ? "workspace.feedbackEarlierCommit"
                        : "workspace.feedbackCurrentCommit",
                      { sha: shortSha() },
                    )}
                  </small>
                  <Show
                    when={currentAnnotation().mediaId}
                    fallback={<p>{t("workspace.feedbackNoContextImage")}</p>}
                  >
                    {(mediaID) => (
                      <div class="review-saved-frame-window max-h-none overflow-visible my-2">
                        <FrameRegion
                          image={props.mediaURL(mediaID())}
                          region={currentAnnotation().region}
                          pinLabel={props.pinLabel}
                        />
                      </div>
                    )}
                  </Show>
                  <small>{currentAnnotation().page}</small>
                  <Show when={currentAnnotation().source === "preview"}>
                    <p class="review-context-note text-ink-muted text-xs">
                      {t("workspace.feedbackCapturedLivePreviewNote")}
                    </p>
                  </Show>
                </PopoverContent>
              </Popover>
            </div>
          )}
        </Show>
        <MarkdownBlock body={props.item.messages[0]?.body ?? ""} class={MESSAGE_BODY} />
        <Show when={props.item.messages.length > 1}>
          <div class="review-replies my-2">
            <div class="review-reply-list ps-3 border-s border-line-subtle grid gap-2">
              <Show when={props.item.messages.length > 2}>
                <Collapsible class="review-earlier-replies">
                  <CollapsibleTrigger class="w-fit py-2 text-river-deep text-xs cursor-pointer hover:underline hover:underline-offset-[0.2em] pointer-coarse:box-border pointer-coarse:min-h-11 pointer-coarse:py-3">
                    {formatPlural(props.item.messages.length - 2, {
                      one: "workspace.feedbackEarlierReplyOne",
                      other: "workspace.feedbackEarlierReplyOther",
                    })}
                  </CollapsibleTrigger>
                  <CollapsiblePanel class="review-earlier-reply-list grid gap-2 pt-1.5">
                    <For each={props.item.messages.slice(1, -1)} keyed={(m) => m.id}>
                      {replyMessage}
                    </For>
                  </CollapsiblePanel>
                </Collapsible>
              </Show>
              <For each={props.item.messages.slice(-1)} keyed={(m) => m.id}>
                {replyMessage}
              </For>
            </div>
          </div>
        </Show>
        <Show when={!props.readOnly}>
          <div class="review-feedback-actions flex items-center justify-start flex-wrap gap-x-2 gap-y-1 text-xs mt-1.5">
            <button
              type="button"
              class={TEXT_ACTION}
              ref={replyToggle}
              aria-expanded={replying() ? "true" : "false"}
              disabled={props.busy}
              onClick={() => setReplying((v) => !v)}
            >
              {t("workspace.feedbackReply")}
            </button>
            <Show when={props.canResolve}>
              <button
                type="button"
                class={
                  readyForRecheck()
                    ? "review-text-action review-resolve-action is-recheck inline-flex items-center gap-1 min-h-6 px-2 py-0.5 border border-[color-mix(in_srgb,var(--color-success)_32%,transparent)] rounded-pill shadow-none bg-success-soft text-[color-mix(in_srgb,var(--color-success)_82%,var(--color-ink))] [font:inherit] font-semibold cursor-pointer text-start hover:not-disabled:bg-[color-mix(in_srgb,var(--color-success)_18%,transparent)] hover:not-disabled:border-[color-mix(in_srgb,var(--color-success)_48%,transparent)] hover:not-disabled:no-underline pointer-coarse:min-w-11 pointer-coarse:min-h-11 pointer-coarse:px-3"
                    : `${TEXT_ACTION} review-resolve-action`
                }
                disabled={props.busy}
                onClick={() =>
                  void props.onAction(props.item.state === "resolved" ? "reopen" : "resolve")
                }
              >
                {t(
                  props.item.state === "resolved"
                    ? "workspace.feedbackReopen"
                    : "workspace.feedbackResolve",
                )}
              </button>
              <Show when={readyForRecheck()}>
                <button
                  type="button"
                  class={`${TEXT_ACTION} review-reopen-action hover:not-disabled:underline hover:not-disabled:underline-offset-[0.2em]`}
                  disabled={props.busy}
                  onClick={() => void props.onAction("reopen")}
                >
                  {t("workspace.feedbackNeedsChanges")}
                </button>
              </Show>
            </Show>
          </div>
          <Show when={replying()}>
            <form
              class="review-reply-composer flex items-end gap-1.5 mt-2 px-1.5 py-1 border border-line-subtle rounded-sm bg-subpane focus-within:border-line-default focus-within:bg-input [&>.attachment-composer]:flex-auto [&>.attachment-composer]:min-w-0 [&>.attachment-composer-shell]:flex-auto [&>.attachment-composer-shell]:min-w-0"
              onKeyDown={(event) =>
                handleComposerKeyDown(event, props.busy, Boolean(props.reply.trim()), () => {
                  setReplying(false);
                  replyToggle?.focus();
                })
              }
              onSubmit={async (event) => {
                event.preventDefault();
                const submitted = props.reply;
                if ((await props.onAction("reply", submitted)) && props.reply === submitted) {
                  props.onReply("");
                  setReplying(false);
                  replyToggle?.focus();
                }
              }}
            >
              <ReviewAttachmentTextarea
                scopeKey={`feedback:${props.item.id}:reply`}
                content={props.reply}
                disabled={props.busy}
                labelClass="review-reply-field"
                srLabel={t("workspace.feedbackReplyToAria", { author: props.item.author })}
                placeholder={t("workspace.feedbackReplyToPlaceholder", {
                  author: props.item.author,
                })}
                textareaRef={(el) => {
                  replyInput = el;
                }}
                onContentChange={props.onReply}
              />
              <button
                type="submit"
                class={COMPOSER_SEND}
                disabled={props.busy || !props.reply.trim()}
              >
                {t("workspace.feedbackReply")}
              </button>
            </form>
          </Show>
        </Show>
      </div>
    </article>
  );
}

const FrameRegion = (props: {
  image: string;
  region?: z.infer<typeof reviewRegion> | undefined;
  pinLabel?: string;
}) => (
  <div class="review-frame relative leading-none">
    <img
      class="block h-auto w-full"
      src={props.image}
      alt={t("workspace.reviewFrameAltOriginal")}
      draggable={false}
    />
    <Show when={props.region}>
      {(region) => (
        <span
          class={`review-region absolute pointer-events-none border-2 border-river-deep ${region().width < 0.01 && region().height < 0.01 ? "is-point size-5 rounded-full -translate-x-1/2 -translate-y-1/2 bg-river-deep" : "bg-river-soft w-[var(--review-region-width)] h-[var(--review-region-height)]"}`}
          style={{
            left: `${region().x * 100}%`,
            top: `${region().y * 100}%`,
            "--review-region-width": `${region().width * 100}%`,
            "--review-region-height": `${region().height * 100}%`,
          }}
        />
      )}
    </Show>
    <Show when={props.pinLabel}>
      <span
        class="review-author-pin absolute px-2 py-1 rounded-xs bg-river-deep text-ink-inverse text-xs leading-[1.4] pointer-events-none"
        style={{
          left: `${Math.min(70, (props.region?.x ?? 0.02) * 100)}%`,
          top: `${Math.min(90, (props.region?.y ?? 0.02) * 100)}%`,
        }}
      >
        {props.pinLabel}
      </span>
    </Show>
  </div>
);
