import {
  type Accessor,
  createMemo,
  createSignal,
  For,
  onCleanup,
  Show,
  useContext,
} from "solid-js";
import { z } from "zod";
import type { ReviewFeedback, VisualReview } from "#domain/review";
import { formatDateTime, t } from "../../app/i18n/client";
import { createAsyncRead } from "../../app/realtime/reads";
import { MentionContext } from "../../app/ui/client";
import { Icon } from "../../app/ui/icon";
import { Textarea } from "../../app/ui/input";
import { Popover, PopoverClose, PopoverContent, PopoverTrigger } from "../../app/ui/popover";
import { attachmentText, replaceAttachmentText } from "../../planning/attachments/composer";
import { TextareaAttachments } from "../../planning/attachments/ui";
import { markdownHTML } from "../../planning/editor/client";
import { rpc } from "../../platform/rpc/client";
import { APIRequestError, protocolRequest } from "../../shared/api-client";
import { createChangeEffect } from "../../shared/change-effect";
import { createSettingsAction } from "../../shared/settings-action";
import { buildFeedbackAnnotation, type PanelReviewCapture, reviewTime } from "./panel-state";

const stillResponseSchema = z.object({ id: z.uuid(), page: z.string().optional() });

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
      const [changeID, attemptID] = [options.changeID(), options.attemptID?.()];
      return changeID ? { changeID, ...(attemptID ? { attemptID } : {}) } : undefined;
    },
    readSource: ({ changeID }) => {
      const projectId = options.projectID?.();
      return projectId && options.active?.() !== false
        ? { projectId, scope: "review", resourceId: changeID }
        : null;
    },
    fetch: ({ changeID }, signal) => rpc.getVisualReview(changeID, signal),
    fallbackError: t("workspace.reviewLoadFailed"),
    shouldRefresh: () => !action.busy(),
    onError: () => {
      if (!action.error()) action.setError(t("workspace.reviewLoadFailed"));
    },
  });
  const loadState = createMemo(() => {
    const cur = query.data();
    return cur
      ? ({ kind: "loaded", view: cur } as const)
      : query.error()
        ? ({ kind: "failed" } as const)
        : ({ kind: "loading" } as const);
  });
  const view = () =>
    loadState().kind === "loaded" ? (loadState() as { view: VisualReview }).view : undefined;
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
        await reload().catch(
          () => isCurrent() && action.setError(t("workspace.reviewSavedRefreshFailed")),
        );
        return kind === "feedback"
          ? t("workspace.reviewFeedbackSavedNotice")
          : kind === "send"
            ? t("workspace.reviewRevisionRequestedNotice")
            : undefined;
      },
      {
        isCurrent,
        notice: (msg) => msg,
        onError: (cause) =>
          cause instanceof APIRequestError &&
          cause.status >= 400 &&
          cause.status < 500 &&
          void reload().catch(() => {}),
        onFinally: () => kind === "send" && setSendingRevision(false),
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
                stillResponseSchema,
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
        await rpc.createReviewFeedback({
          id: changeID,
          input: {
            commandId: crypto.randomUUID(),
            kind: input.kind ?? "thread",
            body: input.body,
            ...(annotation ? { annotation } : {}),
          } as Parameters<typeof rpc.createReviewFeedback>[0]["input"],
        });
      }),
    updateFeedback: (
      item: Pick<ReviewFeedback, "id" | "version">,
      act: "reply" | "resolve" | "reopen",
      reply?: string,
    ) =>
      runMutation("update", () =>
        rpc
          .updateReviewFeedback({
            id: options.changeID(),
            input: {
              commandId: crypto.randomUUID(),
              feedbackId: item.id,
              expectedVersion: item.version,
              action: act,
              ...(reply ? { body: reply } : {}),
            },
          })
          .then(() => undefined),
      ),
    sendRevision: (pending: readonly Pick<ReviewFeedback, "id" | "version">[]) =>
      runMutation("send", () =>
        rpc
          .sendReviewRevision({
            id: options.changeID(),
            input: {
              commandId: crypto.randomUUID(),
              feedback: pending.map((i) => ({ id: i.id, version: i.version })),
            },
          })
          .then(() => undefined),
      ),
  };
}

const TEXT_ACTION =
  "review-text-action inline-flex items-center gap-1 min-h-[var(--control-height)] p-0 border-0 rounded-xs shadow-none bg-transparent text-ink-muted [font:inherit] cursor-pointer text-start transition-colors hover:not-disabled:text-ink";
const MESSAGE_BODY =
  "review-message-body markdown-body whitespace-normal [&>:first-child]:mt-0 [&>:last-child]:mb-0";
const VARIANT_CLASS = {
  inline:
    "is-inline-bar mb-1 border border-transparent bg-subpane shadow-none focus-within:border-line-default focus-within:bg-input",
  plain:
    "border border-line-subtle bg-subpane font-sans focus-within:border-line-default focus-within:bg-input",
  popover: "is-popover border border-line-subtle bg-popover shadow-float",
} as const;

const MarkdownBlock = (props: { body: string; class: string }) => {
  const html = createMemo(() => markdownHTML(props.body));
  return <div class={props.class} innerHTML={html()} />;
};

export function ReviewComposer(props: {
  variant?: "inline" | "popover" | "plain" | undefined;
  class?: string | undefined;
  attachmentScopeKey?: string | undefined;
  body: string;
  busy: boolean;
  locked?: boolean | undefined;
  active: boolean;
  placeholder?: string | undefined;
  inputLabel?: string | undefined;
  submitLabel?: string | undefined;
  source?: string | undefined;
  hint?: string | undefined;
  error?: string | undefined;
  image?: string | undefined;
  onBody(value: string): void;
  onSubmit(event: SubmitEvent): void;
  onCancel?: (() => void) | undefined;
  onDismiss?: (() => void) | undefined;
}) {
  let input: HTMLTextAreaElement | undefined;
  let unbindMentions: (() => void) | undefined;
  const bindMentions = useContext(MentionContext);
  onCleanup(() => unbindMentions?.());

  const variant = () => props.variant ?? "popover";
  const isInline = () => variant() === "inline";
  const isPlain = () => variant() === "plain";
  const disabled = () => Boolean(props.busy || props.locked);
  const label = () => props.inputLabel ?? t("workspace.reviewComposerCommentLabel");
  const autoResize = () => {
    if (!input) return;
    input.style.height = "auto";
    input.style.height = `${Math.min(140, Math.max(32, input.scrollHeight))}px`;
  };
  createChangeEffect(
    () => [props.active, props.locked] as const,
    ([active, locked]) => {
      if (!input?.isConnected) return;
      if (active && !locked) input.focus({ preventScroll: true });
      autoResize();
    },
  );

  const closeBtn = () =>
    props.onCancel && (
      <button
        type="button"
        class="bare-icon review-composer-close size-6 flex-none"
        aria-label={t("workspace.reviewComposerCancelAria")}
        title={t("common.cancel")}
        disabled={disabled()}
        onClick={() => props.onCancel?.()}
      >
        <Icon name="close" />
      </button>
    );

  return (
    <form
      class={`review-composer flex flex-col gap-1.5 rounded-md px-2.5 py-2 transition-[border-color,background-color] duration-[var(--duration-fast)] ${VARIANT_CLASS[variant()]}${props.class ? ` ${props.class}` : ""}`}
      aria-label={t("workspace.reviewComposerAria")}
      onSubmit={(e) => props.onSubmit(e)}
      onKeyDown={(e) => {
        if (disabled()) return;
        const onEscape = props.onDismiss ?? (isInline() ? undefined : props.onCancel);
        if (e.key === "Escape" && onEscape) {
          e.preventDefault();
          e.stopPropagation();
          onEscape();
        } else if (e.key === "Enter" && !e.shiftKey && !e.isComposing && props.body.trim()) {
          e.preventDefault();
          e.currentTarget.requestSubmit();
        }
      }}
    >
      <Show when={props.source && !isInline()}>
        <div class="review-composer-meta flex items-center justify-between gap-2 text-xs text-ink-muted">
          <span
            class={`review-composer-source truncate text-ink-muted ${isPlain() ? "font-mono text-[11px] font-medium" : "text-xs"}`}
          >
            {props.source}
          </span>
          <div class="flex flex-none items-center gap-2">
            {props.hint && <span class="text-[11px] text-ink-faint">{props.hint}</span>}
            {closeBtn()}
          </div>
        </div>
      </Show>
      <div class="review-composer-row flex min-w-0 items-center gap-1.5 [&>.attachment-composer]:min-w-0 [&>.attachment-composer]:flex-auto [&_.attachment-insert]:flex [&_.attachment-insert]:flex-wrap [&_.attachment-insert]:items-center [&_.attachment-insert]:gap-1 [&_.attachment-text-entry]:min-w-0 [&_.attachment-text-entry]:flex-[1_1_12rem] [&_.attachment-toolbar]:m-0 [&_.attachment-toolbar]:border-0 [&_.attachment-toolbar]:p-0">
        <Show
          when={!isPlain() && props.attachmentScopeKey}
          fallback={
            <Textarea
              ref={(el) => {
                input = el;
              }}
              rows={1}
              class="block min-h-8 w-full flex-1 resize-none border-0 bg-transparent px-1 py-1 font-sans text-xs leading-[1.5] text-ink shadow-none outline-none placeholder:text-ink-faint"
              aria-label={label()}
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
            <TextareaAttachments
              disabled={disabled()}
              scopeKey={scopeKey()}
              privacy="feedback"
              content={props.body}
              onContentChange={props.onBody}
            >
              <label class="review-composer-field m-0 block w-full">
                <span class="sr-only">{label()}</span>
                <Textarea
                  ref={(el) => {
                    input = el;
                    unbindMentions?.();
                    unbindMentions = bindMentions?.(el);
                  }}
                  class="m-0 block max-h-[7.5rem] min-h-8 w-full resize-none rounded-xs border-0 bg-transparent px-1.5 py-1 font-sans text-sm leading-[1.4] text-ink shadow-none focus:outline-none"
                  rows={1}
                  aria-label={label()}
                  value={attachmentText(props.body)}
                  maxlength={2000}
                  disabled={disabled()}
                  placeholder={
                    props.placeholder ??
                    t(
                      isInline()
                        ? "workspace.reviewComposerGeneralPlaceholder"
                        : "workspace.reviewComposerCommentPlaceholder",
                    )
                  }
                  onValueChange={() => {
                    if (input) props.onBody(replaceAttachmentText(props.body, input));
                    autoResize();
                  }}
                />
              </label>
            </TextareaAttachments>
          )}
        </Show>
        <button
          type="submit"
          class="review-composer-send min-h-[1.75rem] flex-none cursor-pointer whitespace-nowrap rounded-pill border-0 bg-[color-mix(in_srgb,var(--color-ink)_9%,transparent)] px-3 py-0 font-sans text-xs font-medium leading-none text-ink shadow-none transition-colors hover:not-disabled:bg-[color-mix(in_srgb,var(--color-ink)_15%,transparent)] disabled:cursor-default disabled:opacity-35"
          aria-label={
            props.submitLabel ??
            t(
              props.busy
                ? "workspace.reviewComposerSavingAria"
                : "workspace.reviewComposerPostAria",
            )
          }
          title={props.submitLabel ?? t("workspace.reviewComposerPostTitle")}
          disabled={disabled() || !props.body.trim()}
        >
          {props.busy ? "…" : (props.submitLabel ?? t("workspace.reviewComposerPost"))}
        </button>
        {!isInline() && !props.source && closeBtn()}
      </div>
      {props.error && (
        <p role="alert" class="m-0 text-xs text-danger">
          {props.error}
        </p>
      )}
      <Show when={props.image && !isInline()}>
        <figure class="review-context-preview is-compact m-0 max-h-24 overflow-hidden rounded-xs [&>img]:mt-1 [&>img]:block [&>img]:max-h-20 [&>img]:max-w-full [&>img]:object-contain [&>img]:object-left">
          <img src={props.image} alt={t("workspace.reviewFrameAltCaptured")} />
        </figure>
      </Show>
    </form>
  );
}

const fmtTime = (value: string) =>
  formatDateTime(value, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
const AuthorByline = (p: { author: string; createdAt: string; title?: string }) => {
  const parts = () => p.author.trim().split(/\s+/);
  return (
    <>
      <span
        class="review-avatar inline-flex size-6 flex-none items-center justify-center rounded-pill bg-[color-mix(in_srgb,var(--color-ink)_8%,transparent)] text-[10.5px] font-semibold text-ink"
        aria-hidden="true"
      >
        {`${parts()[0]?.[0] ?? ""}${parts()[1]?.[0] ?? ""}`.toLocaleUpperCase()}
      </span>
      <div class="review-message-byline flex min-w-0 flex-[1_1_9rem] flex-wrap items-baseline gap-1.5 leading-[var(--leading-label)] [&>strong]:text-sm [&>strong]:font-medium [&>time]:text-xs [&>time]:text-ink-muted">
        <strong>{p.author}</strong>
        <time class="tabular-nums" datetime={p.createdAt} title={p.title}>
          {fmtTime(p.createdAt)}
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
  pinLabel?: string | undefined;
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
  let replyToggle: HTMLButtonElement | undefined;

  const ann = () => props.item.annotation;
  const shortSha = () => props.item.commitSha.slice(0, 8);
  const timeLabel = () =>
    t("workspace.feedbackVideoTime", {
      time: reviewTime(
        ((ann()?.source === "recording" ? (ann() as { timestampMs: number }).timestampMs : 0) ??
          0) / 1000,
        true,
      ),
    });
  const status = () =>
    props.item.state === "implemented"
      ? t("workspace.feedbackStatusReadyToRecheck")
      : props.item.state === "resolved"
        ? t("common.resolved")
        : props.item.correctionState === "running"
          ? t("workspace.feedbackStatusRevisionRunning")
          : undefined;
  const readyForRecheck = () => props.item.kind === "thread" && props.item.state === "implemented";

  return (
    <article
      id={`review-feedback-${props.item.id}`}
      class="review-feedback border-b border-line-subtle px-0 py-3 first:pt-0 focus-visible:outline-2 focus-visible:outline-offset-[3px] focus-visible:outline-focus [&_small]:text-xs"
      tabindex="-1"
      aria-label={t(
        props.item.kind === "thread"
          ? "workspace.feedbackAriaThreadBy"
          : "workspace.feedbackAriaCommentBy",
        { author: props.item.author },
      )}
    >
      <header class="review-message-heading flex flex-wrap items-center gap-2">
        <AuthorByline
          author={props.item.author}
          createdAt={props.item.createdAt}
          title={t(
            props.previous
              ? "workspace.feedbackTimeTitlePrevious"
              : "workspace.feedbackTimeTitleCurrent",
            { time: fmtTime(props.item.createdAt), sha: shortSha() },
          )}
        />
        <Show when={props.item.kind === "thread" && status()}>
          <span
            class={`review-thread-state is-${props.item.state} ms-auto inline-flex items-center rounded-pill bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] px-2 py-0.5 text-[11px] font-medium ${props.item.state === "implemented" ? "text-ink" : "text-ink-muted"}`}
          >
            {status()}
          </span>
        </Show>
      </header>
      <div class="review-message-content ms-[calc(var(--space-6)+var(--space-2))] mt-1">
        <Show when={ann()}>
          {(cur) => (
            <div class="review-source relative flex flex-wrap items-baseline gap-x-3 text-xs text-river-deep">
              <Show when={props.canSeek}>
                <button
                  type="button"
                  class="review-text-action review-seek inline-flex min-h-6 cursor-pointer items-center gap-1 rounded-xs border-0 bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] px-1.5 py-0.5 font-mono text-[11px] font-medium tabular-nums text-ink hover:bg-[color-mix(in_srgb,var(--color-ink)_10%,transparent)] [&>svg]:size-2.5"
                  onClick={() => {
                    setContextOpen(false);
                    props.onSeek();
                  }}
                >
                  <Icon name="play" />
                  {timeLabel()}
                </button>
              </Show>
              <Popover open={contextOpen()} onOpenChange={setContextOpen}>
                <PopoverTrigger
                  class={`${TEXT_ACTION} review-context-trigger max-w-full text-xs`}
                  aria-label={props.canSeek ? t("workspace.feedbackViewSavedFrameAria") : undefined}
                  title={t("workspace.feedbackContextSaved")}
                >
                  <Show when={cur().mediaId}>
                    {(mediaID) => (
                      <img
                        class="review-context-thumbnail h-6 w-8 rounded-xs bg-subpane object-cover"
                        src={props.mediaURL(mediaID())}
                        alt=""
                        loading="lazy"
                      />
                    )}
                  </Show>
                  <Show
                    when={!props.canSeek}
                    fallback={<span class="sr-only">{t("workspace.feedbackSavedQaFrame")}</span>}
                  >
                    {cur().source === "preview"
                      ? cur().element
                        ? t("workspace.feedbackLivePreviewElement", {
                            element: cur().element ?? "",
                          })
                        : t("workspace.feedbackLivePreview")
                      : timeLabel()}
                  </Show>
                </PopoverTrigger>
                <PopoverContent
                  class="review-source-popover max-h-96 w-[min(22rem,calc(100vw-var(--space-6)))]"
                  align="end"
                  aria-label={t("workspace.feedbackContextSaved")}
                >
                  <header class="review-context-heading mb-2 flex items-center justify-between gap-2 [&>strong]:text-sm [&>strong]:font-medium">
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
                    when={cur().mediaId}
                    fallback={<p>{t("workspace.feedbackNoContextImage")}</p>}
                  >
                    {(mediaID) => (
                      <div class="review-frame relative my-2 leading-none">
                        <img
                          class="block h-auto w-full"
                          src={props.mediaURL(mediaID())}
                          alt={t("workspace.reviewFrameAltOriginal")}
                          draggable={false}
                        />
                        <Show when={cur().region}>
                          {(r) => (
                            <span
                              class={`review-region pointer-events-none absolute border-2 border-river-deep ${r().width < 0.01 && r().height < 0.01 ? "is-point size-5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-river-deep" : "h-[var(--review-region-height)] w-[var(--review-region-width)] bg-river-soft"}`}
                              style={{
                                left: `${r().x * 100}%`,
                                top: `${r().y * 100}%`,
                                "--review-region-width": `${r().width * 100}%`,
                                "--review-region-height": `${r().height * 100}%`,
                              }}
                            />
                          )}
                        </Show>
                      </div>
                    )}
                  </Show>
                  <small>{cur().page}</small>
                  {cur().source === "preview" && (
                    <p class="review-context-note text-xs text-ink-muted">
                      {t("workspace.feedbackCapturedLivePreviewNote")}
                    </p>
                  )}
                </PopoverContent>
              </Popover>
            </div>
          )}
        </Show>
        <MarkdownBlock body={props.item.messages[0]?.body ?? ""} class={MESSAGE_BODY} />
        <Show when={props.item.messages.length > 1}>
          <div class="review-replies my-2 border-s border-line-subtle ps-3 grid gap-2">
            <For each={props.item.messages.slice(1)} keyed={(m) => m.id}>
              {(m: Accessor<ReviewFeedback["messages"][number]>) => (
                <div class="review-message">
                  <header class="review-message-heading flex flex-wrap items-center gap-2">
                    <AuthorByline author={m().author} createdAt={m().createdAt} />
                  </header>
                  <MarkdownBlock
                    body={m().body}
                    class={`${MESSAGE_BODY} ms-[calc(var(--space-8)+var(--space-2))]`}
                  />
                </div>
              )}
            </For>
          </div>
        </Show>
        <Show when={!props.readOnly}>
          <div class="review-feedback-actions mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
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
                    ? "review-text-action review-resolve-action is-recheck inline-flex min-h-6 cursor-pointer items-center gap-1 rounded-pill border border-[color-mix(in_srgb,var(--color-success)_32%,transparent)] bg-success-soft px-2 py-0.5 font-semibold text-[color-mix(in_srgb,var(--color-success)_82%,var(--color-ink))]"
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
              {readyForRecheck() && (
                <button
                  type="button"
                  class={`${TEXT_ACTION} review-reopen-action hover:not-disabled:underline`}
                  disabled={props.busy}
                  onClick={() => void props.onAction("reopen")}
                >
                  {t("workspace.feedbackNeedsChanges")}
                </button>
              )}
            </Show>
          </div>
          <Show when={replying()}>
            <ReviewComposer
              variant="inline"
              class="mt-2 border-line-subtle"
              attachmentScopeKey={`feedback:${props.item.id}:reply`}
              body={props.reply}
              busy={props.busy}
              active
              inputLabel={t("workspace.feedbackReplyToAria", { author: props.item.author })}
              placeholder={t("workspace.feedbackReplyToPlaceholder", { author: props.item.author })}
              submitLabel={t("workspace.feedbackReply")}
              onBody={props.onReply}
              onDismiss={() => {
                setReplying(false);
                replyToggle?.focus();
              }}
              onSubmit={async (e) => {
                e.preventDefault();
                const submitted = props.reply;
                if ((await props.onAction("reply", submitted)) && props.reply === submitted) {
                  props.onReply("");
                  setReplying(false);
                  replyToggle?.focus();
                }
              }}
            />
          </Show>
        </Show>
      </div>
    </article>
  );
}
