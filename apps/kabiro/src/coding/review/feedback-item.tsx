import {
  type Accessor,
  createMemo,
  createSignal,
  For,
  onCleanup,
  Show,
  useContext,
} from "solid-js";
import type { z } from "zod";
import type { ReviewFeedback, reviewRegion } from "#domain/review";
import { formatDateTime, formatPlural, t } from "../../app/i18n/client";
import { createChangeEffect } from "../../app/realtime/reads";
import { MentionContext } from "../../app/ui/client";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../app/ui/collapsible";
import { Icon } from "../../app/ui/icon";
import { Textarea } from "../../app/ui/input";
import { Popover, PopoverClose, PopoverContent, PopoverTrigger } from "../../app/ui/popover";
import { attachmentText, readAttachmentContent } from "../../planning/attachments/composer";
import { TextareaAttachments } from "../../planning/attachments/ui";
import { markdownHTML } from "../../planning/editor/client";
import { reviewTime } from "./panel-state";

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
  opts: { disabled: boolean; hasText: boolean; onEscape?: (() => void) | undefined },
) {
  if (opts.disabled) return;
  if (event.key === "Escape" && opts.onEscape) {
    event.preventDefault();
    event.stopPropagation();
    opts.onEscape();
  } else if (event.key === "Enter" && !event.shiftKey && !event.isComposing && opts.hasText) {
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
  createChangeEffect(
    () => [props.active && !props.locked, props.body] as const,
    ([ready], prev) => {
      queueMicrotask(() => {
        if (ready && !prev?.[0] && input?.isConnected) {
          if (props.reveal) input.form?.scrollIntoView({ block: "nearest" });
          input.focus({ preventScroll: true });
        }
        autoResize();
      });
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
      onClick={() => props.onCancel()}
    >
      <Icon name="close" />
    </button>
  );

  return (
    <form
      class={`review-composer flex flex-col gap-1.5 px-2.5 py-2 rounded-md transition-[border-color,background-color] duration-[var(--duration-fast)] ${
        props.inlineBar
          ? "is-inline-bar mb-1 border border-transparent bg-[color-mix(in_srgb,var(--color-ink)_4%,transparent)] shadow-none focus-within:border-line-default focus-within:bg-[color-mix(in_srgb,var(--material-card)_75%,transparent)]"
          : "is-popover border border-line-subtle bg-popover shadow-float"
      }`}
      aria-label={t("workspace.reviewComposerAria")}
      onSubmit={(event) => props.onSubmit(event)}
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
      <Show when={props.image && !props.inlineBar}>
        <figure class="review-context-preview is-compact m-0 max-h-24 overflow-hidden rounded-xs [&>img]:block [&>img]:max-w-full [&>img]:max-h-20 [&>img]:object-contain [&>img]:object-left [&>img]:h-auto [&>img]:mt-1">
          <img
            src={props.image}
            alt={t(
              props.reconstructed
                ? "workspace.reviewFrameAltReconstructed"
                : "workspace.reviewFrameAltCaptured",
            )}
          />
        </figure>
      </Show>
    </form>
  );
}

const authorInitials = (name: string) => {
  const parts = name.trim().split(/\s+/);
  return `${parts[0]?.[0] ?? ""}${parts[1]?.[0] ?? ""}`.toLocaleUpperCase();
};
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

function ReviewAuthorByline(props: { author: string; createdAt: string; title?: string }) {
  return (
    <>
      <span
        class="review-avatar inline-flex items-center justify-center size-6 flex-none rounded-pill bg-[color-mix(in_srgb,var(--color-ink)_8%,transparent)] text-ink text-[10.5px] font-semibold"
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
  const [replying, setReplying] = createSignal<boolean>((prev) =>
    props.reply ? true : (prev ?? false),
  );
  const [contextOpen, setContextOpen] = createSignal(false);
  const [thumbnailFailed, setThumbnailFailed] = createSignal(false);
  let replyToggle: HTMLButtonElement | undefined;
  const annotation = () => props.item.annotation;
  const isReconstructed = () =>
    annotation()?.source === "preview" &&
    (annotation() as { representation?: string })?.representation === "dom-reconstruction";
  const timestamp = () =>
    annotation()?.source === "recording"
      ? (annotation() as { timestampMs: number }).timestampMs
      : undefined;
  const annotationMediaId = () => annotation()?.mediaId;
  const shortSha = () => props.item.commitSha.slice(0, 8);
  const timeSourceLabel = () =>
    t("workspace.feedbackVideoTime", { time: reviewTime((timestamp() ?? 0) / 1000, true) });
  const contextLabel = () =>
    t(
      isReconstructed()
        ? "workspace.feedbackContextReconstructed"
        : "workspace.feedbackContextSaved",
    );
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
      <div
        class={`${MESSAGE_BODY} ms-[calc(var(--space-8)+var(--space-2))]`}
        innerHTML={markdownHTML(m().body)}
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
            class={`review-thread-state is-${props.item.state} ms-auto inline-flex items-center rounded-pill bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] px-2 py-0.5 text-[11px] font-medium leading-[1.3] ${
              props.item.state === "implemented" ? "text-ink" : "text-ink-muted"
            }`}
          >
            {status()}
          </span>
        </Show>
      </header>
      <div class="review-message-content ms-[calc(var(--space-6)+var(--space-2))] mt-1">
        <Show when={props.item.annotation}>
          <div class="review-source relative flex items-baseline flex-wrap gap-x-3 text-xs text-river-deep">
            <Show when={props.canSeek}>
              <button
                type="button"
                class="review-text-action review-seek inline-flex items-center gap-1 min-h-6 px-1.5 py-0.5 border-0 rounded-xs bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] font-mono text-[11px] font-medium text-ink cursor-pointer transition-colors hover:bg-[color-mix(in_srgb,var(--color-ink)_10%,transparent)] [&>svg]:size-2.5"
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
                title={contextLabel()}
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
                  <strong>{contextLabel()}</strong>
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
                <Show when={props.item.annotation}>
                  {(currentAnnotation) => (
                    <>
                      <Show
                        when={annotationMediaId()}
                        fallback={<p>{t("workspace.feedbackNoContextImage")}</p>}
                      >
                        {(mediaID) => (
                          <div class="review-saved-frame-window max-h-none overflow-visible my-2">
                            <FrameRegion
                              image={props.mediaURL(mediaID())}
                              region={isReconstructed() ? undefined : currentAnnotation().region}
                              pinLabel={props.pinLabel}
                              reconstructed={isReconstructed()}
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
                      <Show when={isReconstructed()}>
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
        <div class={MESSAGE_BODY} innerHTML={markdownHTML(props.item.messages[0]?.body ?? "")} />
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
                textareaRef={(el) => queueMicrotask(() => el.focus())}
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
        alt={t(
          props.reconstructed
            ? "workspace.reviewFrameAltReconstructed"
            : "workspace.reviewFrameAltOriginal",
        )}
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
