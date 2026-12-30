import { createMemo, createSignal, For, onCleanup, Show, useContext } from "solid-js";
import type { ReviewFeedback, VisualReview } from "#domain/review";
import { formatDateTime, t } from "../../app/i18n/client";
import { createAsyncRead } from "../../app/realtime/reads";
import { Button } from "../../app/ui/button";
import { MentionContext } from "../../app/ui/client";
import { Icon } from "../../app/ui/icon";
import { Textarea } from "../../app/ui/input";
import { attachmentText, replaceAttachmentText } from "../../planning/attachments/composer";
import { TextareaAttachments } from "../../planning/attachments/ui";
import { markdownHTML } from "../../planning/editor/markdown";
import { rpc } from "../../platform/rpc/client";
import { APIRequestError } from "../../shared/api-client";
import { createChangeEffect } from "../../shared/change-effect";
import { createSettingsAction } from "../../shared/settings-action";
import { buildFeedbackAnnotation, type PanelReviewCapture } from "./panel-state";

type ReviewAnnotation = NonNullable<ReviewFeedback["annotation"]>;
type CreateFeedbackInput = Parameters<typeof rpc.createReviewFeedback>[0]["input"];

export function useReviewFeedback(options: {
  changeID: () => string;
  projectID?: () => string | undefined;
  active?: () => boolean;
  readOnly?: () => boolean;
  scope?: () => string;
  fetch?: boolean;
}) {
  const scopeKey = () => options.scope?.() ?? options.changeID();
  const action = createSettingsAction({
    fallbackError: t("workspace.reviewSaveFailedRetry"),
    scope: scopeKey,
  });
  const [sendingRevision, setSendingRevision] = createSignal(false);
  const [replies, setReplies] = createSignal<Record<string, string>>({});
  createChangeEffect(scopeKey, () => setReplies({}), { defer: true });

  const query = createAsyncRead<VisualReview, string>({
    scope: () => (options.fetch === false ? undefined : options.changeID() || undefined),
    readSource: (changeID) => {
      const projectId = options.projectID?.();
      return projectId && options.active?.() !== false
        ? { projectId, scope: "review", resourceId: changeID }
        : null;
    },
    fetch: (changeID, signal) => rpc.getVisualReview(changeID, signal),
    fallbackError: t("workspace.reviewLoadFailed"),
    onError: () => void (!action.error() && action.setError(t("workspace.reviewLoadFailed"))),
  });

  const runMutation = async (
    kind: "feedback" | "update" | "send" | "sendCarry",
    execute: () => Promise<void>,
  ) => {
    const scope = action.disposed() ? "" : scopeKey();
    if (kind === "send" || kind === "sendCarry") setSendingRevision(true);
    const notices = {
      feedback: t("workspace.reviewFeedbackSavedNotice"),
      send: t("workspace.reviewRevisionRequestedNotice"),
      sendCarry: t("workspace.reviewCarriedRevisionNotice"),
      update: undefined,
    };
    return (
      await action.run(execute, {
        isCurrent: () => !action.disposed() && scopeKey() === scope,
        notice: () => notices[kind],
        onError: (cause) =>
          options.fetch !== false &&
          cause instanceof APIRequestError &&
          cause.status >= 400 &&
          cause.status < 500 &&
          void query.reload().catch(() => {}),
        onFinally: () => (kind === "send" || kind === "sendCarry") && setSendingRevision(false),
      })
    ).ok;
  };

  return {
    query,
    action,
    view: query.data,
    feedback: () => query.data()?.feedback ?? [],
    readOnly: () => Boolean(options.readOnly?.() || query.data()?.readOnly),
    sendingRevision,
    replies,
    setReply: (id: string, value: string) => setReplies((prev) => ({ ...prev, [id]: value })),
    forceReload: async () => {
      action.clearError();
      await query.reload().catch(() => action.setError(t("workspace.reviewLoadFailed")));
    },
    createFeedback: (input: {
      body: string;
      capture?: PanelReviewCapture | undefined;
      annotation?: CreateFeedbackInput["annotation"];
    }) =>
      runMutation("feedback", async () => {
        const changeID = options.changeID();
        const annotation =
          input.annotation ??
          (input.capture
            ? (buildFeedbackAnnotation(input.capture) as CreateFeedbackInput["annotation"])
            : undefined);
        await rpc.createReviewFeedback({
          id: changeID,
          input: {
            body: input.body,
            ...(annotation ? { annotation } : {}),
          },
        });
      }),
    updateFeedback: (
      item: Pick<ReviewFeedback, "id">,
      act: "reply" | "resolve" | "reopen",
      reply?: string,
    ) =>
      runMutation("update", () =>
        rpc
          .updateReviewFeedback({
            id: options.changeID(),
            input: {
              feedbackId: item.id,
              action: act,
              ...(reply ? { body: reply } : {}),
            },
          })
          .then(() => {}),
      ),
    sendRevision: (pending: readonly Pick<ReviewFeedback, "id">[], carryApproval = false) =>
      runMutation(carryApproval ? "sendCarry" : "send", () =>
        rpc
          .sendReviewRevision({
            id: options.changeID(),
            input: {
              feedback: pending.map((i) => ({ id: i.id })),
              ...(carryApproval ? { carryApproval: true } : {}),
            },
          })
          .then(() => {}),
      ),
  };
}

const TEXT_ACT =
  "inline-flex items-center gap-1 p-0 border-0 bg-transparent text-ink-muted cursor-pointer hover:text-ink";
const fmtTime = (value: string) =>
  formatDateTime(value, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
const Markdown = (p: { body: string }) => {
  const html = createMemo(() => markdownHTML(p.body));
  return (
    <div
      class="markdown-body whitespace-normal [&>:first-child]:mt-0 [&>:last-child]:mb-0"
      innerHTML={html()}
    />
  );
};

export function ReviewComposer(props: {
  popover?: boolean | undefined;
  attachmentScopeKey?: string | undefined;
  body: string;
  busy: boolean;
  active: boolean;
  placeholder?: string | undefined;
  inputLabel?: string | undefined;
  submitLabel?: string | undefined;
  source?: string | undefined;
  error?: string | undefined;
  image?: string | undefined;
  onBody(value: string): void;
  onSubmit(event: SubmitEvent): void;
  onClose?: (() => void) | undefined;
}) {
  let input: HTMLTextAreaElement | undefined;
  let unbindMentions: (() => void) | undefined;
  const bindMentions = useContext(MentionContext);
  onCleanup(() => unbindMentions?.());

  const withAtt = () => Boolean(props.attachmentScopeKey);
  createChangeEffect(
    () => [props.active, props.busy] as const,
    ([active, busy]) => {
      if (input?.isConnected && active && !busy) input.focus({ preventScroll: true });
    },
  );

  const field = () => (
    <Textarea
      ref={(el) => {
        input = el;
        if (withAtt()) {
          if (props.body) attachmentText(props.body, el);
          unbindMentions?.();
          unbindMentions = bindMentions?.(el);
        }
      }}
      rows={props.popover ? 3 : 2}
      maxlength={withAtt() ? 2000 : undefined}
      class={`m-0 block max-h-[9rem] w-full resize-none border-0 bg-transparent px-0.5 py-0.5 font-sans text-sm leading-relaxed text-ink shadow-none outline-none placeholder:text-ink-faint ${props.popover ? "min-h-[4.25rem]" : "min-h-[3.25rem]"}`}
      aria-label={props.inputLabel ?? t("workspace.reviewComposerCommentLabel")}
      value={withAtt() ? attachmentText(props.body, input) : props.body}
      disabled={props.busy}
      placeholder={props.placeholder ?? t("workspace.reviewComposerCommentPlaceholder")}
      onValueChange={(next) =>
        props.onBody(withAtt() && input ? replaceAttachmentText(props.body, input) : next)
      }
    />
  );

  return (
    <form
      class={`review-composer flex flex-col gap-2 rounded-md border px-3 py-2.5 ${props.popover ? "glass-popover border-glass-border-strong bg-popover shadow-float" : "border-line-default bg-input focus-within:border-line-accent"}`}
      aria-label={t("workspace.reviewComposerAria")}
      onSubmit={(e) => props.onSubmit(e)}
      onKeyDown={(e) => {
        if (props.busy) return;
        if (e.key === "Escape" && props.onClose) {
          e.preventDefault();
          e.stopPropagation();
          props.onClose();
        } else if (e.key === "Enter" && !e.shiftKey && !e.isComposing && props.body.trim()) {
          e.preventDefault();
          e.currentTarget.requestSubmit();
        }
      }}
    >
      {props.source && (
        <div class="flex items-center justify-between gap-2 border-b border-line-subtle/70 pb-1.5 text-xs font-medium text-ink-muted">
          <span class="truncate">{props.source}</span>
          {props.onClose && (
            <button
              type="button"
              class="bare-icon size-5 flex-none"
              aria-label={t("workspace.reviewComposerCancelAria")}
              disabled={props.busy}
              onClick={() => props.onClose?.()}
            >
              <Icon name="close" />
            </button>
          )}
        </div>
      )}
      <div class="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] gap-x-2 gap-y-1.5 [grid-template-areas:'files_files'_'input_input'_'attach_send'] [&_.attachment-composer]:contents [&_.attachment-insert]:contents [&_.attachment-files]:[grid-area:files] [&_.attachment-text-entry]:[grid-area:input] [&_.attachment-text-entry]:min-w-0 [&_.attachment-toolbar]:[grid-area:attach] [&_.attachment-toolbar]:w-auto [&_.attachment-toolbar]:items-center">
        <Show
          when={props.attachmentScopeKey}
          fallback={<div class="[grid-area:input] w-full">{field()}</div>}
        >
          {(scopeKey) => (
            <TextareaAttachments
              disabled={props.busy}
              scopeKey={scopeKey()}
              privacy="feedback"
              content={props.body}
              onContentChange={props.onBody}
            >
              <div class="w-full">{field()}</div>
            </TextareaAttachments>
          )}
        </Show>
        <div class="[grid-area:send] flex items-center justify-end gap-1.5">
          <Button
            type="submit"
            variant="primary"
            size="xs"
            class="h-7 min-h-7 px-3 text-xs whitespace-nowrap"
            aria-label={
              props.submitLabel ??
              t(
                props.busy
                  ? "workspace.reviewComposerSavingAria"
                  : "workspace.reviewComposerPostAria",
              )
            }
            disabled={props.busy || !props.body.trim()}
          >
            {props.busy ? "…" : (props.submitLabel ?? t("workspace.reviewComposerPost"))}
          </Button>
        </div>
      </div>
      {props.error && (
        <p role="alert" class="m-0 text-xs text-danger">
          {props.error}
        </p>
      )}
      {props.image && (
        <img
          class="max-h-20 max-w-full rounded-xs object-contain"
          src={props.image}
          alt={t("workspace.reviewFrameAltCaptured")}
        />
      )}
    </form>
  );
}

export function FeedbackItem(props: {
  item: ReviewFeedback;
  mediaURL(id: string): string;
  canResolve: boolean;
  readOnly: boolean;
  reply: string;
  onReply(value: string): void;
  canJump: boolean;
  onJump(): void;
  busy: boolean;
  onAction(action: "reply" | "resolve" | "reopen", body?: string): Promise<boolean>;
}) {
  const [replying, setReplying] = createSignal(Boolean(props.reply));
  const [frameOpen, setFrameOpen] = createSignal(false);
  const ann = () => props.item.annotation;
  const rootMessage = () => props.item.messages[0];
  const replyMessages = () => props.item.messages.slice(1);
  return (
    <article
      id={`review-feedback-${props.item.id}`}
      class="review-feedback py-2.5 first:pt-0"
      tabindex="-1"
      aria-label={t("workspace.feedbackAriaThreadBy", { author: props.item.author })}
    >
      <div class="rounded-md border border-line-subtle bg-chrome/70 px-3.5 py-2.5">
        <header class="flex flex-wrap items-baseline gap-2">
          <strong class="text-sm font-medium text-ink">{props.item.author}</strong>
          <time class="text-xs tabular-nums text-ink-muted" datetime={props.item.createdAt}>
            {fmtTime(props.item.createdAt)}
          </time>
          {props.item.state === "resolved" && (
            <span class="ms-auto rounded-pill bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] px-2 py-0.5 text-[11px] text-ink-muted">
              {t("common.resolved")}
            </span>
          )}
        </header>
        <div class="mt-1.5 grid gap-1.5">
          <Show when={ann()}>
            {(a) => (
              <Show
                when={a().source === "code" ? a() : undefined}
                fallback={
                  <>
                    <div class="flex flex-wrap items-center gap-2 text-xs text-river-deep">
                      <Show when={props.canJump && a().source === "evidence"}>
                        <button
                          type="button"
                          class="inline-flex min-h-6 cursor-pointer items-center gap-1 rounded-xs border-0 bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] px-1.5 font-mono text-[11px] text-ink"
                          onClick={() => props.onJump()}
                        >
                          {(a() as Extract<ReviewAnnotation, { source: "evidence" }>).scenarioId}
                        </button>
                      </Show>
                      <Show
                        when={
                          a().source === "evidence"
                            ? (a() as Extract<ReviewAnnotation, { source: "evidence" }>).mediaId
                            : undefined
                        }
                      >
                        {(mediaID) => (
                          <button
                            type="button"
                            class={TEXT_ACT}
                            aria-label={t("workspace.feedbackViewSavedFrameAria")}
                            onClick={() => setFrameOpen((v) => !v)}
                          >
                            <img
                              class="h-6 w-8 rounded-xs bg-subpane object-cover"
                              src={props.mediaURL(mediaID())}
                              alt=""
                              loading="lazy"
                            />
                          </button>
                        )}
                      </Show>
                      <Show when={a().source === "preview"}>
                        <span class="text-ink-muted">
                          {(a() as Extract<ReviewAnnotation, { source: "preview" }>).element ??
                            t("workspace.feedbackLivePreview")}
                        </span>
                      </Show>
                    </div>
                    <Show
                      when={
                        frameOpen() && a().source === "evidence"
                          ? (a() as Extract<ReviewAnnotation, { source: "evidence" }>).mediaId
                          : undefined
                      }
                    >
                      {(mediaID) => (
                        <div class="relative max-w-sm overflow-hidden rounded-xs border border-line-subtle">
                          <img
                            class="block h-auto w-full"
                            src={props.mediaURL(mediaID())}
                            alt={t("workspace.reviewFrameAltOriginal")}
                            draggable={false}
                          />
                          <Show
                            when={
                              a().source !== "code"
                                ? (a() as Exclude<ReviewAnnotation, { source: "code" }>).region
                                : undefined
                            }
                          >
                            {(region) => {
                              const isPoint = () => region().width < 0.01 && region().height < 0.01;
                              return (
                                <span
                                  class={`pointer-events-none absolute border-2 border-river-deep ${isPoint() ? "size-5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-river-deep" : "bg-river-soft"}`}
                                  style={{
                                    left: `${region().x * 100}%`,
                                    top: `${region().y * 100}%`,
                                    ...(isPoint()
                                      ? {}
                                      : {
                                          width: `${region().width * 100}%`,
                                          height: `${region().height * 100}%`,
                                        }),
                                  }}
                                />
                              );
                            }}
                          </Show>
                        </div>
                      )}
                    </Show>
                  </>
                }
              >
                {(codeAnn) => {
                  const c = () => codeAnn() as Extract<ReviewAnnotation, { source: "code" }>;
                  return (
                    <span class="w-fit rounded-xs bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] px-1.5 py-0.5 font-mono text-[11px] text-ink-muted">
                      {c().path}
                      {c().line ? `:L${c().line}` : ""}
                    </span>
                  );
                }}
              </Show>
            )}
          </Show>
          <Show when={rootMessage()}>{(root) => <Markdown body={root().body} />}</Show>
          {!props.readOnly && (
            <div class="flex flex-wrap gap-3 pt-0.5 text-xs">
              <button
                type="button"
                class={TEXT_ACT}
                aria-expanded={replying() ? "true" : "false"}
                disabled={props.busy}
                onClick={() => setReplying((v) => !v)}
              >
                {t("workspace.feedbackReply")}
              </button>
              {props.canResolve && (
                <button
                  type="button"
                  class={TEXT_ACT}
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
              )}
            </div>
          )}
        </div>
      </div>

      <Show when={replyMessages().length > 0}>
        <div class="flex flex-col ps-4">
          <For each={replyMessages()} keyed={(m) => m.id}>
            {(m, i) => {
              const isLast = () => i() === replyMessages().length - 1;
              return (
                <div class="relative flex items-start">
                  <Show when={!isLast()}>
                    <span
                      aria-hidden="true"
                      class="pointer-events-none absolute top-0 bottom-0 left-[7px] w-[1.5px] bg-line-default"
                    />
                  </Show>
                  <svg
                    class="flex-none text-line-default"
                    width="22"
                    height="26"
                    viewBox="0 0 22 26"
                    fill="none"
                    aria-hidden="true"
                  >
                    <path
                      d="M 7.75 0 V 13 Q 7.75 21 15.75 21 H 22"
                      stroke="currentColor"
                      stroke-width="1.5"
                      stroke-linecap="round"
                    />
                  </svg>
                  <div class="mt-1.5 min-w-0 flex-1 rounded-md border border-line-subtle/75 bg-subpane/70 px-3 py-2">
                    <div class="flex items-baseline gap-1.5 text-xs">
                      <strong class="font-medium text-ink">{m().author}</strong>
                      <time class="tabular-nums text-ink-muted" datetime={m().createdAt}>
                        {fmtTime(m().createdAt)}
                      </time>
                    </div>
                    <div class="mt-0.5 text-sm">
                      <Markdown body={m().body} />
                    </div>
                  </div>
                </div>
              );
            }}
          </For>
        </div>
      </Show>

      {!props.readOnly && replying() && (
        <div class="mt-2 ps-9">
          <ReviewComposer
            attachmentScopeKey={`feedback:${props.item.id}:reply`}
            body={props.reply}
            busy={props.busy}
            active
            inputLabel={t("workspace.feedbackReplyToAria", { author: props.item.author })}
            placeholder={t("workspace.feedbackReplyToPlaceholder", {
              author: props.item.author,
            })}
            submitLabel={t("workspace.feedbackReply")}
            onBody={props.onReply}
            onClose={() => setReplying(false)}
            onSubmit={async (e) => {
              e.preventDefault();
              const submitted = props.reply;
              if ((await props.onAction("reply", submitted)) && props.reply === submitted) {
                props.onReply("");
                setReplying(false);
              }
            }}
          />
        </div>
      )}
    </article>
  );
}
