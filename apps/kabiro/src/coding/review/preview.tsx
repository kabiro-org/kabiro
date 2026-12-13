import { createEffect, createSignal, onCleanup, Show } from "solid-js";
import { t } from "../../app/i18n/client";
import { createChangeEffect } from "../../app/realtime/reads";
import { Icon } from "../../app/ui/icon";
import { ReviewPanel } from "./panel";
import {
  buildPreviewPins,
  calculatePreviewPopoverPosition,
  createPreviewCapture,
  type PreviewBridgeMode,
  type PreviewDocumentState,
  type PreviewDraftState,
  type PreviewPopoverState,
  type PreviewReviewData,
  parsePreviewBridgeMessage,
  readPreviewTheme,
} from "./panel-state";

function localizedToggleLabel(mode: PreviewBridgeMode, draft: PreviewDraftState): string {
  if (mode.kind !== "idle") return t("workspace.previewDoneCommenting");
  return draft.dirty || draft.capture
    ? t("workspace.previewContinueFeedback")
    : t("workspace.recordingComment");
}

function localizedHintMessage(mode: PreviewBridgeMode): string {
  return mode.kind === "selecting"
    ? t("workspace.previewHintSelecting")
    : t("workspace.previewHintOpening");
}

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
  const [bridgeMode, setBridgeMode] = createSignal<PreviewBridgeMode>({ kind: "idle" });
  const [popover, setPopover] = createSignal<PreviewPopoverState>({ kind: "unmounted" });
  const [previewDoc, setPreviewDoc] = createSignal<PreviewDocumentState>({ kind: "unloaded" });
  const [draft, setDraft] = createSignal<PreviewDraftState>({ capture: undefined, dirty: false });
  const [reviewData, setReviewData] = createSignal<PreviewReviewData>({
    feedback: [],
    readOnly: false,
  });
  const [error, setError] = createSignal("");
  const [position, setPosition] = createSignal({ x: 16, y: 64 });
  const token = crypto.randomUUID();
  let toggle: HTMLButtonElement | undefined;
  let feedbackHeading: HTMLHeadingElement | undefined;
  let readiness: ReturnType<typeof setTimeout> | undefined;

  const commenting = () => bridgeMode().kind !== "idle";
  const popup = () => {
    const state = popover();
    return state.kind === "composer" || state.kind === "feedback";
  };
  const feedbackID = () => {
    const state = popover();
    return state.kind === "feedback" ? state.feedbackID : undefined;
  };
  const hasDraft = () => draft().dirty || Boolean(draft().capture);
  const send = (data: Record<string, unknown>) => {
    if (!props.runtimeOrigin) return;
    props.frame()?.contentWindow?.postMessage({ ...data, token }, props.runtimeOrigin);
  };

  function sendSelectMode() {
    send({
      type: "kabiro-review-select",
      mode: "element",
      theme: readPreviewTheme(toggle ?? document.body),
    });
  }

  function positionPopup() {
    const next = calculatePreviewPopoverPosition(
      props.frame()?.getBoundingClientRect(),
      draft().capture,
    );
    if (next) setPosition(next);
  }

  function stop() {
    clearTimeout(readiness);
    setBridgeMode({ kind: "idle" });
    send({ type: "kabiro-review-select", mode: "" });
  }

  function start() {
    if (reviewData().readOnly) return;
    setPopover((prev) => (prev.kind === "unmounted" ? { kind: "closed" } : prev));
    setBridgeMode({ kind: "connecting" });
    setError("");
    sendSelectMode();
    clearTimeout(readiness);
    readiness = setTimeout(() => {
      setError(t("workspace.previewSelectionUnavailable"));
      setPopover({ kind: "composer" });
      setBridgeMode({ kind: "idle" });
      send({ type: "kabiro-review-select", mode: "" });
    }, 3_000);
    props.frame()?.focus();
  }

  function openFeedback(id: string) {
    if (hasDraft()) {
      setError(t("workspace.previewFinishDraftFirst"));
      return;
    }
    if (!reviewData().feedback.some((candidate) => candidate.id === id)) return;
    setError("");
    setPopover({ kind: "feedback", feedbackID: id });
    positionPopup();
  }

  function closeFeedback() {
    const id = feedbackID();
    const doc = previewDoc();
    setPopover({ kind: "closed" });
    toggle?.focus({ preventScroll: true });
    if (id && props.active)
      send({
        type: "kabiro-review-focus-feedback",
        feedbackId: id,
        documentId: doc.kind === "loaded" ? doc.documentID : "",
      });
  }

  createEffect(
    () => Boolean(feedbackID() && popup() && props.active),
    (visible) => {
      if (visible) queueMicrotask(() => feedbackHeading?.focus({ preventScroll: true }));
    },
  );

  function handleSelection(value: Parameters<typeof createPreviewCapture>[0]) {
    if (!commenting() || !props.active) return;
    if (draft().dirty) {
      setError(t("workspace.previewFinishDraftFirst"));
      return;
    }
    clearTimeout(readiness);
    setError("");
    setPreviewDoc({ kind: "loaded", documentID: value.documentId, page: value.page });
    setBridgeMode({ kind: "selecting" });
    setDraft((prev) => ({
      ...prev,
      capture: createPreviewCapture(value, props.attemptID),
    }));
    positionPopup();
    setPopover({ kind: "composer" });
  }

  function receive(event: MessageEvent) {
    if (event.source !== props.frame()?.contentWindow || event.origin !== props.runtimeOrigin)
      return;
    if (event.data?.type === "kabiro-preview-document-ready") {
      if (commenting() && props.active) sendSelectMode();
      return;
    }
    if (event.data?.token !== token) return;
    const message = parsePreviewBridgeMessage(event.data);
    if (!message) return;
    switch (message.type) {
      case "ready":
        clearTimeout(readiness);
        setError("");
        setPreviewDoc({ kind: "loaded", documentID: message.documentId, page: message.page });
        setBridgeMode((current) =>
          current.kind === "connecting" ? { kind: "selecting" } : current,
        );
        return;
      case "cancel":
        stop();
        toggle?.focus({ preventScroll: true });
        return;
      case "open-feedback": {
        const doc = previewDoc();
        if (doc.kind === "loaded" && message.documentId === doc.documentID)
          openFeedback(message.feedbackId);
        return;
      }
      case "selection":
        handleSelection(message.payload);
        return;
    }
  }

  const reload = () => {
    setPreviewDoc({ kind: "unloaded" });
    if (commenting() && props.active) start();
  };
  createEffect(
    () => props.frame(),
    (frame) => {
      frame?.addEventListener("load", reload);
      return () => frame?.removeEventListener("load", reload);
    },
  );
  createChangeEffect(
    () => props.active,
    (active) => {
      if (!active) stop();
    },
  );
  createChangeEffect(
    () => ({ doc: previewDoc(), items: reviewData().feedback, active: commenting() }),
    ({ doc, items, active }) => {
      if (doc.kind !== "loaded") return;
      send({
        type: "kabiro-review-pins",
        documentId: doc.documentID,
        pins: buildPreviewPins(items, props.attemptID, doc, active),
      });
    },
  );

  const hidden = () => {
    if (document.visibilityState === "hidden") stop();
  };
  window.addEventListener("message", receive);
  document.addEventListener("visibilitychange", hidden);
  window.addEventListener("resize", positionPopup);
  onCleanup(() => {
    stop();
    window.removeEventListener("message", receive);
    window.removeEventListener("resize", positionPopup);
    document.removeEventListener("visibilitychange", hidden);
  });

  return (
    <div
      class={`preview-review ${commenting() ? "is-commenting" : ""} absolute inset-0 z-10 pointer-events-none pointer-coarse:[&_button]:min-h-11 pointer-coarse:[&_.bare-icon]:size-[var(--touch-target)] [&_button>svg]:size-[var(--control-icon-size)] [&_button>svg]:fill-none [&_button>svg]:stroke-current [&_button>svg]:[stroke-width:1.6] [&_button>svg]:[stroke-linecap:round] [&_button>svg]:[stroke-linejoin:round] [&_button>svg]:flex-none [&_.quiet-button]:inline-flex [&_.quiet-button]:items-center [&_.quiet-button]:gap-2`}
    >
      <div class="preview-review-toolbar flex items-center flex-wrap gap-2 absolute end-4 bottom-4 pointer-events-auto">
        <Show when={props.onOpenTicket}>
          <button
            type="button"
            class="quiet-button bg-popover rounded-sm shadow-float"
            onClick={props.onOpenTicket}
          >
            <Icon name="ticket" />
            {t("workspace.previewFeedbackInTicket")}
          </button>
        </Show>
        <Show when={!reviewData().readOnly}>
          <button
            ref={toggle}
            type="button"
            class="quiet-button preview-comment-toggle bg-popover rounded-sm shadow-float aria-pressed:bg-river-deep aria-pressed:text-ink-inverse"
            aria-pressed={commenting() ? "true" : "false"}
            onClick={() => {
              if (commenting()) stop();
              else if (hasDraft()) setPopover({ kind: "composer" });
              else start();
            }}
          >
            <Icon name="comment" />
            {localizedToggleLabel(bridgeMode(), draft())}
          </button>
        </Show>
      </div>
      <Show when={commenting() && !popup()}>
        <p
          class="preview-comment-hint absolute start-3 top-3 max-w-[calc(100%-var(--space-6))] m-0 px-3 py-2 rounded-xs bg-popover text-ink-muted text-xs"
          role="status"
        >
          {localizedHintMessage(bridgeMode())}
        </p>
      </Show>
      <Show when={error()}>
        <p
          class="preview-comment-error absolute start-3 top-auto bottom-[4.5rem] max-w-[calc(100%-var(--space-6))] m-0 px-3 py-2 rounded-xs bg-popover text-ink-muted text-xs"
          role="status"
        >
          {error()}
        </p>
      </Show>
      <Show when={props.active || popover().kind !== "unmounted"}>
        <section
          class="preview-comment-popover absolute left-[var(--review-popover-x)] top-[var(--review-popover-y)] w-80 max-w-[calc(100%-var(--space-6))] max-h-[calc(100%-5rem)] overflow-auto pointer-events-auto rounded-md bg-popover shadow-float max-[780px]:top-auto max-[780px]:bottom-[4.5rem] max-[780px]:left-3 max-[780px]:right-3 max-[780px]:w-auto max-[780px]:max-w-none max-[780px]:max-h-[65%]"
          aria-label={t("workspace.previewFeedbackAria")}
          tabindex="-1"
          hidden={!popup()}
          style={{
            "--review-popover-x": `${position().x}px`,
            "--review-popover-y": `${position().y}px`,
          }}
          onKeyDown={(event) => {
            if (event.key !== "Escape" || !feedbackID()) return;
            event.preventDefault();
            event.stopPropagation();
            closeFeedback();
          }}
        >
          <Show when={feedbackID()}>
            <header class="preview-feedback-heading flex items-center justify-between gap-2 px-3 pt-3 pb-0 text-ink font-sans text-sm font-medium leading-[1.5]">
              <h3
                ref={feedbackHeading}
                class="m-0 [font:inherit] focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-[3px]"
                tabindex="-1"
              >
                {t("common.feedback")}
              </h3>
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
          </Show>
          <ReviewPanel
            projectID={props.projectID}
            changeID={props.changeID}
            userID={props.userID}
            canDevelop={props.canDevelop}
            capture={draft().capture}
            feedbackID={feedbackID()}
            active={props.active && popup()}
            compact
            viewID={`${props.attemptID}:${props.frame()?.src ?? "preview"}`}
            onDraftChange={(dirty) => {
              setDraft((prev) => ({ ...prev, dirty }));
            }}
            onFeedback={(items, closed) => {
              setReviewData({ feedback: items, readOnly: closed });
              if (closed) stop();
            }}
            onCaptureCleared={() => {
              setDraft((prev) => ({ ...prev, capture: undefined }));
              setPopover({ kind: "closed" });
              if (commenting() && props.active) start();
            }}
            onClose={() => {
              setPopover({ kind: "closed" });
              stop();
              toggle?.focus({ preventScroll: true });
            }}
          />
        </section>
      </Show>
    </div>
  );
}
