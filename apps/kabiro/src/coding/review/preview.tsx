import { createMemo, createSignal, onCleanup, onSettled, Show, untrack } from "solid-js";
import { t } from "../../app/i18n/client";
import { Icon } from "../../app/ui/icon";
import { FeedbackItem, ReviewComposer, useReviewFeedback } from "./feedback-item";
import {
  buildPreviewPins,
  calculatePopoverPosition,
  createPreviewCapture,
  type PreviewBridgeMode,
  type PreviewDocumentState,
  type PreviewDraftState,
  type PreviewPopoverState,
  parsePreviewBridgeMessage,
  reviewMediaURL,
} from "./panel-state";

export function PreviewReview(props: {
  projectID?: string | undefined;
  changeID: string;
  attemptID: string;
  userID: string;
  canDevelop: boolean;
  frame(): HTMLIFrameElement | undefined;
  runtimeOrigin: string;
  active: boolean;
  onOpenTicket?: (() => void) | undefined;
}) {
  const review = useReviewFeedback({
    changeID: () => props.changeID,
    projectID: () => props.projectID,
    active: () => props.active,
  });

  const [bridgeMode, setBridgeMode] = createSignal<PreviewBridgeMode>({ kind: "idle" });
  const [popover, setPopover] = createSignal<PreviewPopoverState>({ kind: "unmounted" });
  const [previewDoc, setPreviewDoc] = createSignal<PreviewDocumentState>({ kind: "unloaded" });
  const [draft, setDraft] = createSignal<PreviewDraftState>({ capture: undefined, dirty: false });
  const [body, setBody] = createSignal("");
  const [error, setError] = createSignal("");
  const [position, setPosition] = createSignal({ x: 16, y: 64 });
  const token = crypto.randomUUID();
  let toggle: HTMLButtonElement | undefined;
  let readiness: ReturnType<typeof setTimeout> | undefined;

  const commenting = () => bridgeMode().kind !== "idle";
  const popup = () => popover().kind === "composer" || popover().kind === "feedback";
  const feedbackID = () => {
    const s = popover();
    return s.kind === "feedback" ? s.feedbackID : undefined;
  };
  const selectedFeedback = createMemo(() => {
    const id = feedbackID();
    return id ? review.feedback().find((item) => item.id === id) : undefined;
  });
  const hasDraft = () => draft().dirty || Boolean(draft().capture);
  const send = (data: Record<string, unknown>) => {
    if (props.runtimeOrigin)
      props.frame()?.contentWindow?.postMessage({ ...data, token }, props.runtimeOrigin);
  };
  const positionPopup = () => {
    const rect = props.frame()?.getBoundingClientRect();
    const pt = draft().capture?.region ?? { x: 0.5, y: 0.2 };
    setPosition(calculatePopoverPosition(rect, rect, pt.x, pt.y));
  };
  const stop = () => {
    clearTimeout(readiness);
    setBridgeMode({ kind: "idle" });
    send({ type: "kabiro-review-select", mode: "" });
  };
  const start = () => {
    if (review.readOnly()) return;
    setPopover((prev) => (prev.kind === "unmounted" ? { kind: "closed" } : prev));
    setBridgeMode({ kind: "connecting" });
    setError("");
    send({ type: "kabiro-review-select", mode: "element" });
    clearTimeout(readiness);
    readiness = setTimeout(() => {
      setError(t("workspace.previewSelectionUnavailable"));
      setPopover({ kind: "composer" });
      stop();
    }, 3_000);
    props.frame()?.focus();
  };
  const dismissComposer = (clearDraft: boolean) => {
    if (clearDraft) {
      setBody("");
      setDraft({ capture: undefined, dirty: false });
    }
    setPopover({ kind: "closed" });
    stop();
    toggle?.focus({ preventScroll: true });
  };
  const closeFeedback = () => {
    const [id, doc] = [feedbackID(), previewDoc()];
    setPopover({ kind: "closed" });
    toggle?.focus({ preventScroll: true });
    if (id && props.active)
      send({
        type: "kabiro-review-focus-feedback",
        feedbackId: id,
        documentId: doc.kind === "loaded" ? doc.documentID : "",
      });
  };

  const openFeedback = (documentId: string, id: string) => {
    const doc = previewDoc();
    if (doc.kind !== "loaded" || documentId !== doc.documentID) return;
    if (hasDraft()) return void setError(t("workspace.previewFinishDraftFirst"));
    if (!review.feedback().some((c) => c.id === id)) return;
    setError("");
    setPopover({ kind: "feedback", feedbackID: id });
    positionPopup();
  };

  const applySelection = (
    payload: Extract<
      NonNullable<ReturnType<typeof parsePreviewBridgeMessage>>,
      { type: "selection" }
    >["payload"],
  ) => {
    if (!commenting() || !props.active) return;
    if (draft().dirty) return void setError(t("workspace.previewFinishDraftFirst"));
    clearTimeout(readiness);
    setError("");
    setPreviewDoc({ kind: "loaded", documentID: payload.documentId, page: payload.page });
    setBridgeMode({ kind: "selecting" });
    setDraft((prev) => ({ ...prev, capture: createPreviewCapture(payload, props.attemptID) }));
    positionPopup();
    setPopover({ kind: "composer" });
  };

  function receive(event: MessageEvent) {
    if (event.source !== props.frame()?.contentWindow || event.origin !== props.runtimeOrigin)
      return;
    if (event.data?.type === "kabiro-preview-document-ready") {
      if (commenting() && props.active) send({ type: "kabiro-review-select", mode: "element" });
      return;
    }
    if (event.data?.token !== token) return;
    const msg = parsePreviewBridgeMessage(event.data);
    if (!msg) return;
    if (msg.type === "ready") {
      clearTimeout(readiness);
      setError("");
      setPreviewDoc({ kind: "loaded", documentID: msg.documentId, page: msg.page });
      setBridgeMode((cur) => (cur.kind === "connecting" ? { kind: "selecting" } : cur));
    } else if (msg.type === "cancel") {
      stop();
      toggle?.focus({ preventScroll: true });
    } else if (msg.type === "open-feedback") openFeedback(msg.documentId, msg.feedbackId);
    else if (msg.type === "selection") applySelection(msg.payload);
  }

  async function submitFeedback(event: SubmitEvent) {
    event.preventDefault();
    const text = body().trim();
    if (!text || review.action.busy()) return;
    if (await review.createFeedback({ body: text, kind: "thread", capture: draft().capture })) {
      setBody("");
      setDraft({ capture: undefined, dirty: false });
      setPopover({ kind: "closed" });
      if (commenting() && props.active) start();
    }
  }

  const pinSync = createMemo(() => {
    const doc = previewDoc();
    if (doc.kind !== "loaded") return undefined;
    const pins = buildPreviewPins(
      review.feedback(),
      props.attemptID,
      doc,
      commenting() && props.active && !review.readOnly(),
    );
    return { key: `${doc.documentID}\0${JSON.stringify(pins)}`, documentId: doc.documentID, pins };
  });

  onSettled(() => {
    const frame = props.frame();
    const onLoad = () => {
      setPreviewDoc({ kind: "unloaded" });
      if (commenting() && props.active) start();
    };
    const hidden = () => {
      if (document.visibilityState === "hidden") stop();
    };
    frame?.addEventListener("load", onLoad);
    window.addEventListener("message", receive);
    document.addEventListener("visibilitychange", hidden);
    window.addEventListener("resize", positionPopup);
    return () => {
      stop();
      frame?.removeEventListener("load", onLoad);
      window.removeEventListener("message", receive);
      window.removeEventListener("resize", positionPopup);
      document.removeEventListener("visibilitychange", hidden);
    };
  });

  return (
    <div
      class={[
        "preview-review pointer-events-none absolute inset-0 z-10",
        { "is-commenting": commenting() },
      ]}
    >
      <Show when={props.active && !review.readOnly() ? "active" : undefined} keyed>
        {(_active) => {
          onCleanup(stop);
          return null;
        }}
      </Show>
      <Show when={pinSync()?.key} keyed>
        {(_key) => {
          const msg = untrack(pinSync);
          if (msg)
            onSettled(() =>
              send({ type: "kabiro-review-pins", documentId: msg.documentId, pins: msg.pins }),
            );
          return null;
        }}
      </Show>
      <div class="preview-review-toolbar pointer-events-auto absolute end-4 bottom-4 flex flex-wrap items-center gap-2">
        <Show when={props.onOpenTicket}>
          <button
            type="button"
            class="quiet-button inline-flex items-center gap-2 rounded-sm bg-popover shadow-float"
            onClick={() => props.onOpenTicket?.()}
          >
            <Icon name="ticket" />
            {t("workspace.previewFeedbackInTicket")}
          </button>
        </Show>
        <Show when={!review.readOnly()}>
          <button
            ref={toggle}
            type="button"
            class="quiet-button preview-comment-toggle inline-flex items-center gap-2 rounded-sm bg-popover shadow-float aria-pressed:bg-river-deep aria-pressed:text-ink-inverse"
            aria-pressed={commenting() ? "true" : "false"}
            onClick={() =>
              commenting() ? stop() : hasDraft() ? setPopover({ kind: "composer" }) : start()
            }
          >
            <Icon name="comment" />
            {t(
              commenting()
                ? "workspace.previewDoneCommenting"
                : hasDraft()
                  ? "workspace.previewContinueFeedback"
                  : "workspace.recordingComment",
            )}
          </button>
        </Show>
      </div>
      <Show when={commenting() && !popup()}>
        <p
          class="preview-comment-hint absolute start-3 top-3 m-0 max-w-[calc(100%-var(--space-6))] rounded-xs bg-popover px-3 py-2 text-xs text-ink-muted"
          role="status"
        >
          {t(
            bridgeMode().kind === "selecting"
              ? "workspace.previewHintSelecting"
              : "workspace.previewHintOpening",
          )}
        </p>
      </Show>
      <Show when={error()}>
        <div
          class="preview-comment-error pointer-events-auto absolute start-3 bottom-[4.5rem] flex max-w-[calc(100%-var(--space-6))] items-center gap-2 rounded-xs border border-line-danger bg-popover px-3 py-2 text-xs text-danger shadow-float"
          role="alert"
        >
          <span class="min-w-0 flex-1">{error()}</span>
          <button
            type="button"
            class="inline-grid size-5 min-h-0 min-w-0 flex-none cursor-pointer place-items-center rounded-full border-0 bg-transparent p-0 text-danger/80 shadow-none hover:bg-danger-surface hover:text-danger"
            aria-label={t("common.close")}
            onClick={() => setError("")}
          >
            <Icon name="close" />
          </button>
        </div>
      </Show>
      <Show when={props.active && popup()}>
        <section
          class="preview-comment-popover pointer-events-auto absolute left-[var(--review-popover-x)] top-[var(--review-popover-y)] max-h-[calc(100%-5rem)] w-80 max-w-[calc(100%-var(--space-6))] overflow-auto rounded-md bg-popover shadow-float max-[780px]:inset-x-3 max-[780px]:top-auto max-[780px]:bottom-[4.5rem] max-[780px]:max-h-[65%] max-[780px]:w-auto max-[780px]:max-w-none"
          aria-label={t("workspace.previewFeedbackAria")}
          tabindex="-1"
          style={{
            "--review-popover-x": `${position().x}px`,
            "--review-popover-y": `${position().y}px`,
          }}
          onKeyDown={(e) => {
            if (e.key !== "Escape" || !feedbackID()) return;
            e.preventDefault();
            e.stopPropagation();
            closeFeedback();
          }}
        >
          <Show when={review.action.error()}>
            <p role="alert" class="m-0 px-3 pt-2 text-xs text-danger">
              {review.action.error()}
            </p>
          </Show>
          <Show
            when={feedbackID()}
            fallback={
              <ReviewComposer
                attachmentScopeKey={`feedback:${props.changeID}:preview`}
                body={body()}
                busy={review.action.busy()}
                locked={!review.view() || review.readOnly()}
                active={props.active}
                source={draft().capture?.element ?? draft().capture?.page}
                onBody={(next) => {
                  setBody(next);
                  setDraft((prev) => ({ ...prev, dirty: Boolean(next.trim()) }));
                }}
                onSubmit={(e) => void submitFeedback(e)}
                onDismiss={() => dismissComposer(false)}
                onCancel={() => dismissComposer(true)}
              />
            }
          >
            <header class="preview-feedback-heading flex items-center justify-between gap-2 px-3 pt-3 pb-0 font-sans text-sm font-medium leading-[1.5] text-ink">
              <h3 class="m-0 [font:inherit]">{t("common.feedback")}</h3>
              <button
                type="button"
                class="quiet-button icon-button"
                aria-label={t("workspace.previewCloseFeedback")}
                title={t("workspace.previewCloseFeedback")}
                onClick={closeFeedback}
              >
                <Icon name="close" />
              </button>
            </header>
            <div class="px-3 py-2">
              <Show
                when={selectedFeedback()}
                fallback={
                  <p class="review-empty m-0 text-xs text-ink-muted">
                    {t("workspace.reviewFeedbackUnavailable")}
                  </p>
                }
              >
                {(item) => (
                  <FeedbackItem
                    item={item()}
                    mediaURL={(id) => reviewMediaURL(props.changeID, id)}
                    readOnly={review.readOnly()}
                    canResolve={props.canDevelop || props.userID === item().authorId}
                    busy={review.action.busy()}
                    previous={Boolean(
                      review.view()?.currentCommitSha &&
                        item().commitSha !== review.view()?.currentCommitSha,
                    )}
                    pinLabel={String(review.feedback().findIndex((e) => e.id === item().id) + 1)}
                    reply={review.replies()[item().id] ?? ""}
                    onReply={(val) => review.setReply(item().id, val)}
                    canSeek={false}
                    onSeek={() => {}}
                    onAction={(act, reply) => review.updateFeedback(item(), act, reply)}
                  />
                )}
              </Show>
            </div>
          </Show>
        </section>
      </Show>
    </div>
  );
}
