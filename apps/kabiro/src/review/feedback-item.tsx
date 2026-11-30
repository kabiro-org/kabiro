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
import type { ReviewFeedback, reviewRegion } from "#conversation-domain/visual-review";
import { attachmentText, readAttachmentContent } from "../attachments/composer";
import { TextareaAttachments } from "../attachments/ui";
import { markdownHTML } from "../editor/client";
import { formatDateTime, formatPlural, t } from "../i18n/client";
import { Icon } from "../icon";
import { bindPopoverKeyboard } from "../popover-keyboard";
import { reviewTime } from "./playback";

const REVIEW_TEXT_ACTION_BASE =
  "review-text-action inline-flex items-center gap-1 min-h-[var(--control-height)] p-0 border-0 rounded-xs shadow-none bg-transparent text-river-deep [font:inherit] cursor-pointer text-start hover:not-disabled:bg-transparent hover:not-disabled:underline hover:not-disabled:underline-offset-[0.2em] pointer-coarse:min-w-11 pointer-coarse:min-h-11 pointer-coarse:px-2";

const REVIEW_MESSAGE_BODY_CLASS =
  "review-message-body markdown-body whitespace-normal [&>:first-child]:mt-0 [&>:last-child]:mb-0 [&_a]:text-river-deep [&_a]:underline-offset-[0.16em] [&_.factory-mention]:text-river-deep [&_.factory-mention]:font-medium [&_.factory-mention]:whitespace-normal [&_.factory-attachment-preview]:block [&_.factory-attachment-preview]:w-fit [&_.factory-attachment-preview]:max-w-full [&_.factory-attachment-preview]:text-river-deep [&_.factory-attachment-preview]:no-underline [&_.factory-attachment-preview]:rounded-control [&_.factory-attachment-preview:focus-visible]:outline-2 [&_.factory-attachment-preview:focus-visible]:outline-focus [&_.factory-attachment-preview:focus-visible]:outline-offset-1 [&_.factory-attachment-image]:block [&_.factory-attachment-image]:max-w-full [&_.factory-attachment-image]:max-h-[32rem] [&_.factory-attachment-image]:w-auto [&_.factory-attachment-image]:h-auto [&_.factory-attachment-image]:object-contain [&_.factory-attachment-preview_.factory-attachment-image]:my-0 [&_.attachment-image-action]:inline-flex [&_.attachment-image-action]:items-center [&_.attachment-image-action]:min-h-[var(--control-height)] [&_.attachment-image-action]:text-river-deep [&_.attachment-image-action]:font-sans [&_.attachment-image-action]:text-sm [&_.attachment-image-action]:font-medium [&_.attachment-image-action]:leading-[var(--leading-label)] [&_.attachment-image-action]:underline [&_.attachment-image-action]:underline-offset-[0.16em] [&_.factory-attachment-file]:inline-block [&_.factory-attachment-file]:max-w-full [&_.factory-attachment-file]:overflow-hidden [&_.factory-attachment-file]:text-ellipsis [&_.factory-attachment-file]:whitespace-nowrap [&_.factory-attachment-file]:align-middle [&_.factory-attachment-file]:p-3 [&_.factory-attachment-file]:text-river-deep [&_.factory-attachment-file]:bg-input [&_.factory-attachment-file]:border [&_.factory-attachment-file]:border-line-default [&_.factory-attachment-file]:rounded-control [&_.factory-attachment-file]:no-underline [&_.factory-attachment-file:hover]:bg-accent-strong [&_.factory-attachment-file:hover]:underline";

function authorInitials(name: string): string {
  return name
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => part[0])
    .join("")
    .toLocaleUpperCase();
}

function formatMessageTime(value: string): string {
  return formatDateTime(value, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function feedbackThreadStatus(item: ReviewFeedback): string | undefined {
  if (item.state === "implemented") return t("workspace.feedbackStatusReadyToRecheck");
  if (item.state === "resolved") return t("workspace.feedbackStatusResolved");
  if (item.correctionState === "running") return t("workspace.feedbackStatusRevisionRunning");
  if (item.correctionState === "sent") return t("workspace.feedbackStatusRevisionSent");
  if (item.correctionState === "retry") return t("workspace.feedbackStatusRevisionRetry");
  return undefined;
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
  let sourceOpener: HTMLButtonElement | undefined;
  let contextPanel: HTMLDivElement | undefined;
  const contextID = `feedback-context-${crypto.randomUUID()}`;
  createEffect(contextOpen, (shown) => {
    if (!shown) return;
    const position = () => {
      if (!source || !contextPanel) return;
      let top = 8;
      let bottom = innerHeight - 8;
      for (let parent = source.parentElement; parent; parent = parent.parentElement) {
        if (!/auto|scroll|hidden|clip/.test(getComputedStyle(parent).overflowY)) continue;
        const bounds = parent.getBoundingClientRect();
        top = Math.max(top, bounds.top + 8);
        bottom = Math.min(bottom, bounds.bottom - 8);
      }
      const anchor = source.getBoundingClientRect();
      const above = Math.max(0, anchor.top - top - 4);
      const below = Math.max(0, bottom - anchor.bottom - 4);
      const openAbove = below < Math.min(384, contextPanel.scrollHeight) && above > below;
      contextPanel.dataset["placement"] = openAbove ? "above" : "below";
      contextPanel.style.maxHeight = `${Math.min(384, openAbove ? above : below)}px`;
    };
    position();
    const observer = new ResizeObserver(position);
    if (contextPanel) observer.observe(contextPanel);
    window.addEventListener("resize", position);
    window.addEventListener("scroll", position, true);
    source?.addEventListener("load", position, true);
    const outside = (event: PointerEvent) => {
      if (!source?.contains(event.target as Node)) setContextOpen(false);
    };
    window.addEventListener("pointerdown", outside);
    const dispose = contextPanel
      ? bindPopoverKeyboard(contextPanel, sourceOpener, () => setContextOpen(false))
      : undefined;
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", position);
      window.removeEventListener("scroll", position, true);
      source?.removeEventListener("load", position, true);
      window.removeEventListener("pointerdown", outside);
      dispose?.();
    };
  });
  createEffect(
    () => props.reply,
    (value) => {
      if (value) setReplying(true);
    },
  );
  createEffect(replying, (shown) => {
    if (shown) queueMicrotask(() => replyInput?.focus());
  });
  const representation = () => {
    const annotation = props.item.annotation;
    return annotation?.source === "preview" ? annotation.representation : undefined;
  };
  const timestamp = () => {
    const annotation = props.item.annotation;
    return annotation?.source === "recording" ? annotation.timestampMs : undefined;
  };
  const status = () => feedbackThreadStatus(props.item);
  const readyForRecheck = () =>
    props.item.kind === "thread" &&
    props.item.state !== "resolved" &&
    (props.item.state === "implemented" || props.item.correctionState === "sent");
  const replyMessage = (message: Accessor<ReviewFeedback["messages"][number]>) => (
    <div class="review-message">
      <header class="review-message-heading flex items-center flex-wrap gap-2">
        <span
          class="review-avatar inline-flex items-center justify-center size-6 flex-none rounded-pill bg-accent text-river-deep text-[10.5px] font-semibold"
          aria-hidden="true"
        >
          {authorInitials(message().author)}
        </span>
        <div class="review-message-byline flex flex-[1_1_9rem] min-w-0 flex-row items-baseline flex-wrap gap-1.5 leading-[var(--leading-label)] [&>strong]:text-sm [&>strong]:font-medium [&>strong]:[overflow-wrap:anywhere] [&>time]:text-ink-muted [&>time]:text-xs">
          <strong>{message().author}</strong>
          <time datetime={message().createdAt}>{formatMessageTime(message().createdAt)}</time>
        </div>
      </header>
      <div
        class={`${REVIEW_MESSAGE_BODY_CLASS} ms-[calc(var(--space-8)+var(--space-2))]`}
        innerHTML={markdownHTML(message().body)}
      />
    </div>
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
        <span
          class="review-avatar inline-flex items-center justify-center size-6 flex-none rounded-pill bg-accent text-river-deep text-[10.5px] font-semibold"
          aria-hidden="true"
        >
          {authorInitials(props.item.author)}
        </span>
        <div class="review-message-byline flex flex-[1_1_9rem] min-w-0 flex-row items-baseline flex-wrap gap-1.5 leading-[var(--leading-label)] [&>strong]:text-sm [&>strong]:font-medium [&>strong]:[overflow-wrap:anywhere] [&>time]:text-ink-muted [&>time]:text-xs">
          <strong>{props.item.author}</strong>
          <time
            datetime={props.item.createdAt}
            title={
              props.previous
                ? t("workspace.feedbackTimeTitlePrevious", {
                    time: formatMessageTime(props.item.createdAt),
                    sha: props.item.commitSha.slice(0, 8),
                  })
                : t("workspace.feedbackTimeTitleCurrent", {
                    time: formatMessageTime(props.item.createdAt),
                    sha: props.item.commitSha.slice(0, 8),
                  })
            }
          >
            {formatMessageTime(props.item.createdAt)}
          </time>
        </div>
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
                {t("workspace.feedbackVideoTime", {
                  time: reviewTime((timestamp() ?? 0) / 1000, true),
                })}
              </button>
            </Show>
            <button
              type="button"
              class={`${REVIEW_TEXT_ACTION_BASE} review-context-trigger max-w-full text-xs`}
              ref={sourceOpener}
              aria-expanded={contextOpen() ? "true" : "false"}
              aria-controls={contextID}
              aria-haspopup="dialog"
              aria-label={props.canSeek ? t("workspace.feedbackViewSavedFrameAria") : undefined}
              title={
                representation() === "dom-reconstruction"
                  ? t("workspace.feedbackContextReconstructed")
                  : t("workspace.feedbackContextSaved")
              }
              onClick={() => setContextOpen((shown) => !shown)}
            >
              <Show when={!thumbnailFailed() && props.item.annotation?.mediaId}>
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
                  : t("workspace.feedbackVideoTime", {
                      time: reviewTime((timestamp() ?? 0) / 1000, true),
                    })}
              </Show>
              <Show when={props.canSeek && thumbnailFailed()}>
                <Icon name="preview" />
              </Show>
            </button>
            <Show when={contextOpen()}>
              <div
                class="review-source-popover glass-popover absolute z-[31] end-0 top-[calc(100%+var(--space-1))] data-[placement=above]:top-auto data-[placement=above]:bottom-[calc(100%+var(--space-1))] w-[min(22rem,100%)] max-h-96 overflow-auto overscroll-contain"
                id={contextID}
                ref={contextPanel}
                role="dialog"
                aria-label={t("workspace.feedbackContextSaved")}
              >
                <header class="review-context-heading flex items-center justify-between gap-2 mb-2 [&>strong]:text-sm [&>strong]:font-medium">
                  <strong>
                    {representation() === "dom-reconstruction"
                      ? t("workspace.feedbackContextReconstructed")
                      : t("workspace.feedbackContextSaved")}
                  </strong>
                  <button
                    type="button"
                    class="bare-icon flex-none"
                    aria-label={t("workspace.feedbackCloseContext")}
                    title={t("workspace.feedbackCloseContext")}
                    onClick={() => {
                      setContextOpen(false);
                      sourceOpener?.focus();
                    }}
                  >
                    <Icon name="close" />
                  </button>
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
                  {(annotation) => (
                    <>
                      <Show
                        when={annotation().mediaId}
                        fallback={<p>{t("workspace.feedbackNoContextImage")}</p>}
                      >
                        {(mediaID) => (
                          <div class="review-saved-frame-window max-h-none overflow-visible my-2">
                            <FrameRegion
                              image={props.mediaURL(mediaID())}
                              region={
                                representation() === "dom-reconstruction"
                                  ? undefined
                                  : annotation().region
                              }
                              pinLabel={props.pinLabel}
                              reconstructed={representation() === "dom-reconstruction"}
                            />
                          </div>
                        )}
                      </Show>
                      <small>{annotation().page}</small>
                      <Show when={annotation().source === "preview"}>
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
              </div>
            </Show>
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
                <details class="review-earlier-replies">
                  <summary class="w-fit py-2 text-river-deep text-xs cursor-pointer hover:underline hover:underline-offset-[0.2em] pointer-coarse:box-border pointer-coarse:min-h-11 pointer-coarse:py-3">
                    {formatPlural(props.item.messages.length - 2, {
                      one: "workspace.feedbackEarlierReplyOne",
                      other: "workspace.feedbackEarlierReplyOther",
                    })}
                  </summary>
                  <div class="review-earlier-reply-list grid gap-2 pt-1.5">
                    <For each={props.item.messages.slice(1, -1)} keyed={(message) => message.id}>
                      {replyMessage}
                    </For>
                  </div>
                </details>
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
              onKeyDown={(event) => {
                if (props.busy) return;
                if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  setReplying(false);
                  replyToggle?.focus();
                } else if (
                  event.key === "Enter" &&
                  !event.shiftKey &&
                  !event.isComposing &&
                  props.reply.trim()
                ) {
                  event.preventDefault();
                  event.currentTarget.requestSubmit();
                }
              }}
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
              <TextareaAttachments
                disabled={props.busy}
                scopeKey={`feedback:${props.item.id}:reply`}
                privacy="feedback"
                content={props.reply}
              >
                <label class="review-reply-field block w-full m-0">
                  <span class="sr-only">
                    {t("workspace.feedbackReplyToAria", { author: props.item.author })}
                  </span>
                  <textarea
                    ref={replyInput}
                    class="block w-full min-h-8 max-h-[7.5rem] m-0 px-1.5 py-1 border-0 rounded-xs bg-transparent text-ink font-sans text-sm font-normal leading-[1.4] resize-none shadow-none focus:outline-none"
                    rows={1}
                    placeholder={t("workspace.feedbackReplyToPlaceholder", {
                      author: props.item.author,
                    })}
                    value={attachmentText(props.reply)}
                    maxlength={2000}
                    onInput={(event) => props.onReply(readAttachmentContent(event.currentTarget))}
                  />
                </label>
              </TextareaAttachments>
              <button
                type="submit"
                class="review-composer-send flex-none min-h-[1.85rem] px-2.5 py-0 border-0 rounded-sm shadow-none bg-river-deep text-ink-inverse font-sans text-xs font-medium leading-none cursor-pointer whitespace-nowrap disabled:opacity-45 disabled:cursor-default pointer-coarse:min-h-[var(--touch-target)] pointer-coarse:min-w-[var(--touch-target)]"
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

export function FrameRegion(props: {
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
