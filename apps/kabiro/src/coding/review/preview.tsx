import { createSignal, onSettled, Show } from "solid-js";
import { t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Icon } from "../../app/ui/icon";
import { rpc } from "../../platform/rpc/client";
import { createChangeEffect } from "../../shared/change-effect";
import { createSettingsAction } from "../../shared/settings-action";
import { ReviewComposer } from "./feedback-item";
import {
  buildFeedbackAnnotation,
  calculatePopoverPosition,
  createPreviewCapture,
  type PanelReviewCapture,
  parseReviewBridgeMessage,
} from "./panel-state";

export function PreviewReview(props: {
  projectID?: string | undefined;
  changeID: string;
  attemptID: string;
  userID: string;
  canDevelop: boolean;
  readOnly?: boolean | undefined;
  frame(): HTMLIFrameElement | undefined;
  runtimeOrigin: string;
  active: boolean;
  onOpenTicket?: (() => void) | undefined;
}) {
  const action = createSettingsAction({
    fallbackError: t("workspace.reviewSaveFailedRetry"),
    scope: () => props.changeID,
  });
  const [mode, setMode] = createSignal<"idle" | "connecting" | "selecting">("idle");
  const [composerOpen, setComposerOpen] = createSignal(false);
  const [capture, setCapture] = createSignal<PanelReviewCapture | undefined>(undefined);
  const [body, setBody] = createSignal("");
  const [error, setError] = createSignal("");
  const [position, setPosition] = createSignal({ x: 16, y: 64 });
  const token = crypto.randomUUID();
  let toggle: HTMLButtonElement | undefined;
  let readiness: ReturnType<typeof setTimeout> | undefined;

  const commenting = () => mode() !== "idle";
  const hasDraft = () => Boolean(body().trim() || capture());
  const send = (data: Record<string, unknown>) =>
    props.runtimeOrigin &&
    props.frame()?.contentWindow?.postMessage({ ...data, token }, props.runtimeOrigin);
  const positionPopup = () => {
    const rect = props.frame()?.getBoundingClientRect();
    const pt = capture()?.region ?? { x: 0.5, y: 0.2 };
    setPosition(calculatePopoverPosition(rect, rect, pt.x, pt.y));
  };
  const stop = () => {
    clearTimeout(readiness);
    setMode("idle");
    send({ type: "kabiro-review-select", mode: "" });
  };
  const start = () => {
    if (props.readOnly) return;
    setMode("connecting");
    setError("");
    send({ type: "kabiro-review-select", mode: "element" });
    clearTimeout(readiness);
    readiness = setTimeout(() => {
      setError(t("workspace.previewSelectionUnavailable"));
      setComposerOpen(true);
      stop();
    }, 3_000);
    props.frame()?.focus();
  };
  const dismiss = (clearDraft: boolean) => {
    if (clearDraft) {
      setBody("");
      setCapture(undefined);
    }
    setComposerOpen(false);
    stop();
    toggle?.focus({ preventScroll: true });
  };

  function receive(event: MessageEvent) {
    if (event.source !== props.frame()?.contentWindow || event.origin !== props.runtimeOrigin)
      return;
    if (event.data?.type === "kabiro-preview-document-ready") {
      if (commenting() && props.active) send({ type: "kabiro-review-select", mode: "element" });
      return;
    }
    if (event.data?.token !== token) return;
    const msg = parseReviewBridgeMessage(event.data);
    if (!msg) return;
    if (msg.type === "ready") {
      clearTimeout(readiness);
      setError("");
      setMode((c) => (c === "connecting" ? "selecting" : c));
    } else if (msg.type === "cancel") {
      stop();
      toggle?.focus({ preventScroll: true });
    } else if (msg.type === "selection" && commenting() && props.active) {
      if (body().trim()) return void setError(t("workspace.previewFinishDraftFirst"));
      clearTimeout(readiness);
      setError("");
      setMode("selecting");
      setCapture(createPreviewCapture(msg.payload, props.attemptID));
      positionPopup();
      setComposerOpen(true);
    }
  }

  createChangeEffect(
    () => props.frame(),
    (frame) => {
      if (!frame) return;
      const onLoad = () => commenting() && props.active && start();
      frame.addEventListener("load", onLoad);
      return () => frame.removeEventListener("load", onLoad);
    },
  );
  onSettled(() => {
    const hidden = () => document.visibilityState === "hidden" && stop();
    window.addEventListener("message", receive);
    document.addEventListener("visibilitychange", hidden);
    window.addEventListener("resize", positionPopup);
    return () => {
      stop();
      window.removeEventListener("message", receive);
      window.removeEventListener("resize", positionPopup);
      document.removeEventListener("visibilitychange", hidden);
    };
  });
  createChangeEffect(
    () => props.active && !props.readOnly,
    (active) => void (!active && stop()),
  );

  return (
    <div
      class={[
        "preview-review pointer-events-none absolute inset-0 z-10",
        { "is-commenting": commenting() },
      ]}
    >
      <div class="preview-review-toolbar pointer-events-auto absolute end-4 bottom-4 flex flex-wrap items-center gap-2">
        <Show when={props.onOpenTicket}>
          <Button
            variant="quiet"
            size="md"
            class="inline-flex items-center gap-2 rounded-sm bg-popover shadow-float"
            onClick={() => props.onOpenTicket?.()}
          >
            <Icon name="ticket" />
            {t("workspace.previewFeedbackInTicket")}
          </Button>
        </Show>
        <Show when={!props.readOnly}>
          <Button
            ref={toggle}
            variant="quiet"
            size="md"
            class="preview-comment-toggle inline-flex items-center gap-2 rounded-sm bg-popover shadow-float aria-pressed:bg-river-deep aria-pressed:text-ink-inverse"
            aria-pressed={commenting() ? "true" : "false"}
            onClick={() => (commenting() ? stop() : hasDraft() ? setComposerOpen(true) : start())}
          >
            <Icon name="comment" />
            {t(
              commenting()
                ? "workspace.previewDoneCommenting"
                : hasDraft()
                  ? "workspace.previewContinueFeedback"
                  : "workspace.recordingComment",
            )}
          </Button>
        </Show>
      </div>
      <Show when={commenting() && !composerOpen()}>
        <p
          class="preview-comment-hint absolute start-3 top-3 m-0 max-w-[calc(100%-var(--space-6))] rounded-xs bg-popover px-3 py-2 text-xs text-ink-muted"
          role="status"
        >
          {t(
            mode() === "selecting"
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
            class="inline-grid size-5 flex-none cursor-pointer place-items-center rounded-full border-0 bg-transparent p-0 text-danger/80 hover:bg-danger-surface hover:text-danger"
            aria-label={t("common.close")}
            onClick={() => setError("")}
          >
            <Icon name="close" />
          </button>
        </div>
      </Show>
      <Show when={props.active && composerOpen()}>
        <section
          class="preview-comment-popover pointer-events-auto absolute left-[var(--review-popover-x)] top-[var(--review-popover-y)] max-h-[calc(100%-5rem)] w-80 max-w-[calc(100%-var(--space-6))] overflow-auto rounded-md bg-popover shadow-float max-[780px]:inset-x-3 max-[780px]:top-auto max-[780px]:bottom-[4.5rem] max-[780px]:max-h-[65%] max-[780px]:w-auto max-[780px]:max-w-none"
          aria-label={t("workspace.previewFeedbackAria")}
          tabindex="-1"
          style={{
            "--review-popover-x": `${position().x}px`,
            "--review-popover-y": `${position().y}px`,
          }}
        >
          <ReviewComposer
            variant="popover"
            attachmentScopeKey={`feedback:${props.changeID}:preview`}
            body={body()}
            busy={action.busy() || Boolean(props.readOnly)}
            active={props.active}
            source={capture()?.element ?? capture()?.page}
            error={action.error() || undefined}
            onBody={setBody}
            onDismiss={() => dismiss(false)}
            onCancel={() => dismiss(true)}
            onSubmit={async (e) => {
              e.preventDefault();
              const text = body().trim();
              if (!text || action.busy()) return;
              const cur = capture();
              const annotation = cur ? buildFeedbackAnnotation(cur, undefined) : undefined;
              const res = await action.run(() =>
                rpc.createReviewFeedback({
                  id: props.changeID,
                  input: {
                    commandId: crypto.randomUUID(),
                    kind: "thread",
                    body: text,
                    ...(annotation ? { annotation } : {}),
                  } as Parameters<typeof rpc.createReviewFeedback>[0]["input"],
                }),
              );
              if (res.ok) {
                setBody("");
                setCapture(undefined);
                setComposerOpen(false);
                if (commenting() && props.active) start();
              }
            }}
          />
        </section>
      </Show>
    </div>
  );
}
