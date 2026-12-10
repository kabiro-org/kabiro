import {
  type Accessor,
  createEffect,
  createMemo,
  createSignal,
  For,
  Show,
  untrack,
} from "solid-js";
import type { z } from "zod";
import type { ReviewFeedback, reviewRegion } from "#domain/review";
import { formatDateTime, formatPlural, t } from "../../app/i18n/client";
import { createChangeEffect } from "../../app/realtime/reads";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../app/ui/collapsible";
import { Icon } from "../../app/ui/icon";
import { Textarea } from "../../app/ui/input";
import { Popover, PopoverClose, PopoverContent, PopoverTrigger } from "../../app/ui/popover";
import { attachmentText, readAttachmentContent } from "../../planning/attachments/composer";
import { TextareaAttachments } from "../../planning/attachments/ui";
import { markdownHTML } from "../../planning/editor/client";
import { reviewTime } from "./panel-state";

const REVIEW_TEXT_ACTION_BASE =
  "review-text-action inline-flex items-center gap-1 min-h-[var(--control-height)] p-0 border-0 rounded-xs shadow-none bg-transparent text-river-deep [font:inherit] cursor-pointer text-start hover:not-disabled:bg-transparent hover:not-disabled:underline hover:not-disabled:underline-offset-[0.2em] pointer-coarse:min-w-11 pointer-coarse:min-h-11 pointer-coarse:px-2";

const REVIEW_COMPOSER_TEXTAREA_CLASS =
  "block w-full min-h-8 max-h-[7.5rem] m-0 px-1.5 py-1 border-0 rounded-xs bg-transparent text-ink font-sans text-sm font-normal leading-[1.4] resize-none shadow-none focus:outline-none";

const REVIEW_COMPOSER_SEND_CLASS =
  "review-composer-send flex-none min-h-[1.85rem] px-2.5 py-0 border-0 rounded-sm shadow-none bg-river-deep text-ink-inverse font-sans text-xs font-medium leading-none cursor-pointer whitespace-nowrap disabled:opacity-45 disabled:cursor-default pointer-coarse:min-h-[var(--touch-target)] pointer-coarse:min-w-[var(--touch-target)]";

const REVIEW_MESSAGE_BODY_CLASS =
  "review-message-body markdown-body whitespace-normal [&>:first-child]:mt-0 [&>:last-child]:mb-0 [&_a]:text-river-deep [&_a]:underline-offset-[0.16em] [&_.kabiro-mention]:text-river-deep [&_.kabiro-mention]:font-medium [&_.kabiro-mention]:whitespace-normal [&_.kabiro-attachment-preview]:block [&_.kabiro-attachment-preview]:w-fit [&_.kabiro-attachment-preview]:max-w-full [&_.kabiro-attachment-preview]:text-river-deep [&_.kabiro-attachment-preview]:no-underline [&_.kabiro-attachment-preview]:rounded-control [&_.kabiro-attachment-preview:focus-visible]:outline-2 [&_.kabiro-attachment-preview:focus-visible]:outline-focus [&_.kabiro-attachment-preview:focus-visible]:outline-offset-1 [&_.kabiro-attachment-image]:block [&_.kabiro-attachment-image]:max-w-full [&_.kabiro-attachment-image]:max-h-[32rem] [&_.kabiro-attachment-image]:w-auto [&_.kabiro-attachment-image]:h-auto [&_.kabiro-attachment-image]:object-contain [&_.kabiro-attachment-preview_.kabiro-attachment-image]:my-0 [&_.attachment-image-action]:inline-flex [&_.attachment-image-action]:items-center [&_.attachment-image-action]:min-h-[var(--control-height)] [&_.attachment-image-action]:text-river-deep [&_.attachment-image-action]:font-sans [&_.attachment-image-action]:text-sm [&_.attachment-image-action]:font-medium [&_.attachment-image-action]:leading-[var(--leading-label)] [&_.attachment-image-action]:underline [&_.attachment-image-action]:underline-offset-[0.16em] [&_.kabiro-attachment-file]:inline-block [&_.kabiro-attachment-file]:max-w-full [&_.kabiro-attachment-file]:overflow-hidden [&_.kabiro-attachment-file]:text-ellipsis [&_.kabiro-attachment-file]:whitespace-nowrap [&_.kabiro-attachment-file]:align-middle [&_.kabiro-attachment-file]:p-3 [&_.kabiro-attachment-file]:text-river-deep [&_.kabiro-attachment-file]:bg-input [&_.kabiro-attachment-file]:border [&_.kabiro-attachment-file]:border-line-default [&_.kabiro-attachment-file]:rounded-control [&_.kabiro-attachment-file]:no-underline [&_.kabiro-attachment-file:hover]:bg-accent-strong [&_.kabiro-attachment-file:hover]:underline";

function handleComposerKeyDown(
  event: KeyboardEvent & { currentTarget: HTMLFormElement },
  options: {
    disabled: boolean;
    hasText: boolean;
    onEscape?: (() => void) | undefined;
  },
) {
  if (options.disabled) return;
  if (event.key === "Escape" && options.onEscape) {
    event.preventDefault();
    event.stopPropagation();
    options.onEscape();
  } else if (event.key === "Enter" && !event.shiftKey && !event.isComposing && options.hasText) {
    event.preventDefault();
    event.currentTarget.requestSubmit();
  }
}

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
            props.textareaRef(el);
          }}
          class={REVIEW_COMPOSER_TEXTAREA_CLASS}
          rows={1}
          aria-label={props.ariaLabel}
          value={attachmentText(props.content)}
          maxlength={2000}
          disabled={props.disabled}
          placeholder={props.placeholder}
          onValueChange={() => {
            if (textarea) props.onContentChange(readAttachmentContent(textarea));
            props.onAfterInput?.();
          }}
        />
      </label>
    </TextareaAttachments>
  );
}

export function ReviewComposer(props: {
  attachmentScopeKey: string;
  body: string;
  kind: "comment" | "thread";
  busy: boolean;
  locked: boolean;
  active: boolean;
  reveal?: boolean;
  inlineBar?: boolean;
  placeholder?: string;
  source?: string | undefined;
  image?: string | undefined;
  reconstructed?: boolean;
  onBody(value: string): void;
  onKind(value: "comment" | "thread"): void;
  onSubmit(event: SubmitEvent): void;
  onCancel(): void;
  onDismiss(): void;
}) {
  let input: HTMLTextAreaElement | undefined;

  const autoResize = () => {
    if (!input) return;
    input.style.height = "auto";
    input.style.height = `${Math.min(120, Math.max(32, input.scrollHeight))}px`;
  };

  createEffect(
    () => props.active && !props.locked,
    (ready) => {
      if (ready)
        queueMicrotask(() => {
          if (!input?.isConnected) return;
          if (props.reveal) input.form?.scrollIntoView({ block: "nearest" });
          input.focus({ preventScroll: true });
          autoResize();
        });
    },
  );

  createChangeEffect(
    () => props.body,
    () => {
      queueMicrotask(autoResize);
    },
  );

  const disabled = () => props.busy || props.locked;
  const closeButton = () => (
    <button
      type="button"
      class="bare-icon review-composer-close flex-none size-6 pointer-coarse:min-h-[var(--touch-target)] pointer-coarse:min-w-[var(--touch-target)]"
      aria-label={t("workspace.reviewComposerCancelAria")}
      title={t("common.cancel")}
      disabled={disabled()}
      onClick={props.onCancel}
    >
      <Icon name="close" />
    </button>
  );

  return (
    <form
      class={`review-composer flex flex-col gap-1.5 px-2 py-1.5 border border-line-subtle rounded-md ${
        props.inlineBar
          ? "is-inline-bar mb-2 bg-card shadow-none"
          : "is-popover bg-popover shadow-float"
      }`}
      aria-label={t("workspace.reviewComposerAria")}
      onSubmit={props.onSubmit}
      onKeyDown={(event) =>
        handleComposerKeyDown(event, {
          disabled: disabled(),
          hasText: Boolean(props.body.trim()),
          onEscape: props.inlineBar ? undefined : props.onDismiss,
        })
      }
    >
      <Show when={props.source && !props.inlineBar}>
        <div class="review-composer-meta flex items-center justify-between gap-2 text-xs text-ink-muted">
          <span class="review-composer-source text-ink-muted text-xs">{props.source}</span>
          {closeButton()}
        </div>
      </Show>
      <div class="review-composer-row flex items-center gap-1.5 min-w-0 [&>.attachment-composer]:flex-auto [&>.attachment-composer]:block [&>.attachment-composer]:min-w-0 [&_.attachment-insert]:flex [&_.attachment-insert]:flex-row [&_.attachment-insert]:items-center [&_.attachment-insert]:flex-wrap [&_.attachment-insert]:gap-1 [&_.attachment-insert]:w-full [&_.attachment-insert]:min-w-0 [&_.attachment-text-entry]:flex-[1_1_12rem] [&_.attachment-text-entry]:min-w-0 [&_.attachment-toolbar]:flex-none [&_.attachment-toolbar]:basis-auto [&_.attachment-toolbar]:m-0 [&_.attachment-toolbar]:p-0 [&_.attachment-toolbar]:border-0">
        <ReviewAttachmentTextarea
          scopeKey={props.attachmentScopeKey}
          content={props.body}
          disabled={disabled()}
          labelClass="review-composer-field"
          srLabel={t("workspace.reviewComposerCommentLabel")}
          ariaLabel={t("workspace.reviewComposerCommentLabel")}
          placeholder={
            props.placeholder ??
            (props.inlineBar
              ? t("workspace.reviewComposerGeneralPlaceholder")
              : t("workspace.reviewComposerCommentPlaceholder"))
          }
          textareaRef={(el) => {
            input = el;
          }}
          onContentChange={props.onBody}
          onAfterInput={autoResize}
        />
        <button
          type="submit"
          class={REVIEW_COMPOSER_SEND_CLASS}
          aria-label={
            props.busy
              ? t("workspace.reviewComposerSavingAria")
              : t("workspace.reviewComposerPostAria")
          }
          title={t("workspace.reviewComposerPostTitle")}
          disabled={disabled() || !props.body.trim()}
        >
          {props.busy ? "…" : t("workspace.reviewComposerPost")}
        </button>
        <Show when={!props.inlineBar && !props.source}>{closeButton()}</Show>
      </div>
      <Show when={props.image && !props.inlineBar}>
        <figure class="review-context-preview is-compact m-0 max-h-24 overflow-hidden rounded-xs [&>img]:block [&>img]:max-w-full [&>img]:max-h-20 [&>img]:object-contain [&>img]:object-left [&>img]:h-auto [&>img]:mt-1">
          <img
            src={props.image}
            alt={
              props.reconstructed
                ? t("workspace.reviewFrameAltReconstructed")
                : t("workspace.reviewFrameAltCaptured")
            }
          />
        </figure>
      </Show>
    </form>
  );
}

function authorInitials(name: string): string {
  const parts = name.trim().split(/\s+/);
  return `${parts[0]?.[0] ?? ""}${parts[1]?.[0] ?? ""}`.toLocaleUpperCase();
}

const formatMessageTime = (value: string) =>
  formatDateTime(value, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

function feedbackThreadStatus(item: ReviewFeedback): string | undefined {
  if (item.state === "implemented") return t("workspace.feedbackStatusReadyToRecheck");
  if (item.state === "resolved") return t("workspace.feedbackStatusResolved");
  if (item.correctionState === "running") return t("workspace.feedbackStatusRevisionRunning");
  if (item.correctionState === "sent") return t("workspace.feedbackStatusRevisionSent");
  if (item.correctionState === "retry") return t("workspace.feedbackStatusRevisionRetry");
  return undefined;
}

function ReviewAuthorByline(props: { author: string; createdAt: string; title?: string }) {
  return (
    <>
      <span
        class="review-avatar inline-flex items-center justify-center size-6 flex-none rounded-pill bg-accent text-river-deep text-[10.5px] font-semibold"
        aria-hidden="true"
      >
        {authorInitials(props.author)}
      </span>
      <div class="review-message-byline flex flex-[1_1_9rem] min-w-0 flex-row items-baseline flex-wrap gap-1.5 leading-[var(--leading-label)] [&>strong]:text-sm [&>strong]:font-medium [&>strong]:[overflow-wrap:anywhere] [&>time]:text-ink-muted [&>time]:text-xs">
        <strong>{props.author}</strong>
        <time datetime={props.createdAt} title={props.title}>
          {formatMessageTime(props.createdAt)}
        </time>
      </div>
    </>
  );
}

function ReplyMessageRow(props: { message: ReviewFeedback["messages"][number] }) {
  return (
    <div class="review-message">
      <header class="review-message-heading flex items-center flex-wrap gap-2">
        <ReviewAuthorByline author={props.message.author} createdAt={props.message.createdAt} />
      </header>
      <div
        class={`${REVIEW_MESSAGE_BODY_CLASS} ms-[calc(var(--space-8)+var(--space-2))]`}
        innerHTML={markdownHTML(props.message.body)}
      />
    </div>
  );
}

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
  onAction(action: string, body?: string): Promise<boolean>;
}) {
  const [replying, setReplying] = createSignal(untrack(() => Boolean(props.reply)));
  const [contextOpen, setContextOpen] = createSignal(false);
  const [thumbnailFailed, setThumbnailFailed] = createSignal(false);
  let replyInput: HTMLTextAreaElement | undefined;
  let replyToggle: HTMLButtonElement | undefined;
  let source: HTMLDivElement | undefined;
  createChangeEffect(
    () => props.reply,
    (value) => {
      if (value) setReplying(true);
    },
  );
  createEffect(replying, (shown) => {
    if (shown) queueMicrotask(() => replyInput?.focus());
  });
  const annotation = () => props.item.annotation;
  const representation = () => {
    const a = annotation();
    return a?.source === "preview" ? a.representation : undefined;
  };
  const timestamp = () => {
    const a = annotation();
    return a?.source === "recording" || a?.source === "terminal" ? a.timestampMs : undefined;
  };
  const annotationMediaId = () => {
    const a = annotation();
    return a && a.source !== "terminal" ? a.mediaId : undefined;
  };
  const terminalExcerpt = () => {
    const a = annotation();
    return a?.source === "terminal" ? a.excerpt : undefined;
  };
  const timeSourceLabel = () => {
    const time = reviewTime((timestamp() ?? 0) / 1000, true);
    return annotation()?.source === "terminal"
      ? t("workspace.feedbackTerminalTime", { time })
      : t("workspace.feedbackVideoTime", { time });
  };
  const status = () => feedbackThreadStatus(props.item);
  const readyForRecheck = () =>
    props.item.kind === "thread" &&
    props.item.state !== "resolved" &&
    (props.item.state === "implemented" || props.item.correctionState === "sent");
  const replyMessage = (m: Accessor<ReviewFeedback["messages"][number]>) => (
    <ReplyMessageRow message={m()} />
  );
  return (
    <article
      id={`review-feedback-${props.item.id}`}
      class="review-feedback py-3 px-0 border-b border-line-subtle first:pt-0 focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-[3px] [&_small]:text-xs"
      tabindex="-1"
      aria-label={
        props.item.kind === "thread"
          ? t("workspace.feedbackAriaThreadBy", { author: props.item.author })
          : t("workspace.feedbackAriaCommentBy", { author: props.item.author })
      }
    >
      <header class="review-message-heading flex items-center flex-wrap gap-2">
        <ReviewAuthorByline
          author={props.item.author}
          createdAt={props.item.createdAt}
          title={t(
            props.previous
              ? "workspace.feedbackTimeTitlePrevious"
              : "workspace.feedbackTimeTitleCurrent",
            {
              time: formatMessageTime(props.item.createdAt),
              sha: props.item.commitSha.slice(0, 8),
            },
          )}
        />
        <Show when={props.item.kind === "thread" && status()}>
          <span
            class={`review-thread-state is-${props.item.state} ms-[calc(var(--space-6)+var(--space-2))] text-xs ${props.item.state === "implemented" ? "text-river-deep" : "text-ink-muted"}`}
          >
            {status()}
          </span>
        </Show>
      </header>
      <div class="review-message-content ms-[calc(var(--space-6)+var(--space-2))] mt-1">
        <Show when={props.item.annotation}>
          <div
            class="review-source relative flex items-baseline flex-wrap gap-x-3 text-xs text-river-deep"
            ref={source}
          >
            <Show when={props.canSeek}>
              <button
                type="button"
                class={`${REVIEW_TEXT_ACTION_BASE} review-seek text-xs [&>svg]:size-3`}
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
                class={`${REVIEW_TEXT_ACTION_BASE} review-context-trigger max-w-full text-xs`}
                aria-label={props.canSeek ? t("workspace.feedbackViewSavedFrameAria") : undefined}
                title={
                  representation() === "dom-reconstruction"
                    ? t("workspace.feedbackContextReconstructed")
                    : t("workspace.feedbackContextSaved")
                }
              >
                <Show when={!thumbnailFailed() && annotationMediaId()}>
                  {(mediaID) => (
                    <img
                      class="review-context-thumbnail w-8 h-6 object-cover rounded-xs bg-panel"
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
                  {props.item.annotation?.source === "preview"
                    ? props.item.annotation.element
                      ? t("workspace.feedbackLivePreviewElement", {
                          element: props.item.annotation.element,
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
                  <strong>
                    {representation() === "dom-reconstruction"
                      ? t("workspace.feedbackContextReconstructed")
                      : t("workspace.feedbackContextSaved")}
                  </strong>
                  <PopoverClose
                    class="bare-icon flex-none"
                    aria-label={t("workspace.feedbackCloseContext")}
                    title={t("workspace.feedbackCloseContext")}
                  >
                    <Icon name="close" />
                  </PopoverClose>
                </header>
                <small>
                  {props.previous
                    ? t("workspace.feedbackEarlierCommit", {
                        sha: props.item.commitSha.slice(0, 8),
                      })
                    : t("workspace.feedbackCurrentCommit", {
                        sha: props.item.commitSha.slice(0, 8),
                      })}
                </small>
                <Show when={props.item.annotation}>
                  {(currentAnnotation) => (
                    <>
                      <Show
                        when={annotationMediaId()}
                        fallback={
                          <Show
                            when={terminalExcerpt()}
                            fallback={<p>{t("workspace.feedbackNoContextImage")}</p>}
                          >
                            {(excerpt) => (
                              <pre class="my-2 p-2.5 rounded-xs bg-[#0d1016] text-[#e6edf3] font-mono text-[11px] leading-[1.45] overflow-auto max-h-40 whitespace-pre-wrap">
                                {excerpt()}
                              </pre>
                            )}
                          </Show>
                        }
                      >
                        {(mediaID) => {
                          const current = currentAnnotation();
                          const region = current.source !== "terminal" ? current.region : undefined;
                          return (
                            <div class="review-saved-frame-window max-h-none overflow-visible my-2">
                              <FrameRegion
                                image={props.mediaURL(mediaID())}
                                region={
                                  representation() === "dom-reconstruction" ? undefined : region
                                }
                                pinLabel={props.pinLabel}
                                reconstructed={representation() === "dom-reconstruction"}
                              />
                            </div>
                          );
                        }}
                      </Show>
                      <small>{currentAnnotation().page}</small>
                      <Show when={currentAnnotation().source === "preview"}>
                        <p class="review-context-note text-ink-muted text-xs">
                          {t("workspace.feedbackCapturedLivePreviewNote")}
                        </p>
                      </Show>
                      <Show when={representation() === "dom-reconstruction"}>
                        <p class="review-context-note text-ink-muted text-xs">
                          {t("workspace.feedbackApproximateSnapshotNote")}
                        </p>
                      </Show>
                    </>
                  )}
                </Show>
              </PopoverContent>
            </Popover>
          </div>
        </Show>
        <div
          class={REVIEW_MESSAGE_BODY_CLASS}
          innerHTML={markdownHTML(props.item.messages[0]?.body ?? "")}
        />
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
                    <For each={props.item.messages.slice(1, -1)} keyed={(message) => message.id}>
                      {replyMessage}
                    </For>
                  </CollapsiblePanel>
                </Collapsible>
              </Show>
              <For each={props.item.messages.slice(-1)} keyed={(message) => message.id}>
                {replyMessage}
              </For>
            </div>
          </div>
        </Show>
        <Show when={!props.readOnly}>
          <div class="review-feedback-actions flex items-center justify-start flex-wrap gap-x-2 gap-y-1 text-xs mt-1.5">
            <button
              type="button"
              class={REVIEW_TEXT_ACTION_BASE}
              ref={replyToggle}
              aria-expanded={replying() ? "true" : "false"}
              disabled={props.busy}
              onClick={() => setReplying((value) => !value)}
            >
              {t("workspace.feedbackReply")}
            </button>
            <Show when={props.canResolve}>
              <button
                type="button"
                class={
                  readyForRecheck()
                    ? "review-text-action review-resolve-action is-recheck inline-flex items-center gap-1 min-h-6 px-2 py-0.5 border border-[color-mix(in_srgb,var(--color-success)_32%,transparent)] rounded-pill shadow-none bg-success-soft text-[color-mix(in_srgb,var(--color-success)_82%,var(--color-ink))] [font:inherit] font-semibold cursor-pointer text-start hover:not-disabled:bg-[color-mix(in_srgb,var(--color-success)_18%,transparent)] hover:not-disabled:border-[color-mix(in_srgb,var(--color-success)_48%,transparent)] hover:not-disabled:no-underline pointer-coarse:min-w-11 pointer-coarse:min-h-11 pointer-coarse:px-3"
                    : `${REVIEW_TEXT_ACTION_BASE} review-resolve-action`
                }
                disabled={props.busy}
                onClick={() =>
                  void props.onAction(props.item.state === "resolved" ? "reopen" : "resolve")
                }
              >
                {props.item.state === "resolved"
                  ? t("workspace.feedbackReopen")
                  : t("workspace.feedbackResolve")}
              </button>
              <Show when={readyForRecheck()}>
                <button
                  type="button"
                  class="review-text-action review-reopen-action inline-flex items-center gap-1 min-h-[var(--control-height)] p-0 border-0 rounded-xs shadow-none bg-transparent text-ink-muted [font:inherit] cursor-pointer text-start hover:not-disabled:bg-transparent hover:not-disabled:text-ink hover:not-disabled:underline hover:not-disabled:underline-offset-[0.2em] pointer-coarse:min-w-11 pointer-coarse:min-h-11 pointer-coarse:px-2"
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
              class="review-reply-composer flex items-end gap-1.5 mt-2 px-1.5 py-1 border border-line-subtle rounded-sm bg-card [&>.attachment-composer]:flex-auto [&>.attachment-composer]:min-w-0 [&>.attachment-composer-shell]:flex-auto [&>.attachment-composer-shell]:min-w-0"
              onKeyDown={(event) =>
                handleComposerKeyDown(event, {
                  disabled: props.busy,
                  hasText: Boolean(props.reply.trim()),
                  onEscape: () => {
                    setReplying(false);
                    replyToggle?.focus();
                  },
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
                class={REVIEW_COMPOSER_SEND_CLASS}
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

function FrameRegion(props: {
  image: string;
  region?: z.infer<typeof reviewRegion> | undefined;
  pinLabel?: string;
  reconstructed?: boolean;
}) {
  const imageSource = createMemo(() => props.image);
  return (
    <div
      class={`review-frame ${props.reconstructed ? "is-reconstructed" : ""} relative leading-none`}
    >
      <img
        class={`block h-auto ${props.reconstructed ? "w-auto max-w-full" : "w-full"}`}
        src={imageSource()}
        alt={
          props.reconstructed
            ? t("workspace.reviewFrameAltReconstructed")
            : t("workspace.reviewFrameAltOriginal")
        }
        draggable={false}
      />
      <Show when={props.region}>
        {(region) => {
          const isPoint = () => region().width < 0.01 && region().height < 0.01;
          return (
            <span
              class={`review-region absolute pointer-events-none border-2 border-river-deep ${
                isPoint()
                  ? "is-point size-5 rounded-full -translate-x-1/2 -translate-y-1/2 bg-river-deep"
                  : "bg-river-soft w-[var(--review-region-width)] h-[var(--review-region-height)]"
              }`}
              style={{
                left: `${region().x * 100}%`,
                top: `${region().y * 100}%`,
                "--review-region-width": `${region().width * 100}%`,
                "--review-region-height": `${region().height * 100}%`,
              }}
            />
          );
        }}
      </Show>
      <Show when={props.pinLabel}>
        <span
          class={`review-author-pin ${props.reconstructed ? "hidden" : ""} absolute px-2 py-1 rounded-xs bg-river-deep text-ink-inverse text-xs leading-[1.4] pointer-events-none`}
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
}
