import { createSignal, onSettled, Show, useContext } from "solid-js";
import { t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Icon } from "../../app/ui/icon";
import { createChangeEffect } from "../../shared/change-effect";
import type { IframeBridge } from "../runtime/runtime-workspace-state";
import { ReviewComposer, useReviewFeedback } from "./feedback-item";
import { createPreviewFeedbackDraft, PreviewFeedbackDraftContext } from "./panel";
import {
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
  bridge: IframeBridge;
  active: boolean;
  demoCredentials?: { username?: string | undefined; password?: string | undefined } | undefined;
  onOpenTicket?: (() => void) | undefined;
}) {
  const review = useReviewFeedback({
    changeID: () => props.changeID,
    readOnly: () => Boolean(props.readOnly),
    fetch: false,
  });
  const [mode, setMode] = createSignal<"idle" | "connecting" | "selecting">("idle");
  const [composerOpen, setComposerOpen] = createSignal(false);
  const draft = useContext(PreviewFeedbackDraftContext) ?? createPreviewFeedbackDraft();
  const draftScope = () => `${props.userID}:${props.changeID}:${props.attemptID}`;
  const body = () => draft.read(draftScope()).body;
  const capture = () => draft.read(draftScope()).capture;
  const setBody = (body: string) => draft.update(draftScope(), { body });
  const setCapture = (capture: PanelReviewCapture | undefined) =>
    draft.update(draftScope(), { capture });
  createChangeEffect(draftScope, (scope) => {
    draft.activate(scope);
    setComposerOpen(Boolean(body().trim() || capture()));
  });
  const [error, setError] = createSignal("");
  const [pos, setPos] = createSignal({ x: 16, y: 64 });
  const token = crypto.randomUUID();
  let readiness: ReturnType<typeof setTimeout> | undefined;

  const commenting = () => mode() !== "idle";
  const send = (data: Record<string, unknown>) => props.bridge.post({ ...data, token });
  const positionPopup = () => {
    const rect = props.frame()?.getBoundingClientRect();
    const pt = capture()?.region ?? { x: 0.5, y: 0.2 };
    setPos(calculatePopoverPosition(rect, rect, pt.x, pt.y));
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

  function receive(raw: unknown) {
    if (!raw || typeof raw !== "object") return;
    const data = raw as Record<string, unknown>;
    if (data["type"] === "kabiro-preview-document-ready") {
      if (commenting() && props.active) send({ type: "kabiro-review-select", mode: "element" });
      return;
    }
    if (data["token"] !== token) return;
    const msg = parseReviewBridgeMessage(data);
    if (!msg) return;
    if (msg.type === "ready") {
      clearTimeout(readiness);
      setError("");
      setMode((c) => (c === "connecting" ? "selecting" : c));
    } else if (msg.type === "cancel") stop();
    else if (msg.type === "selection" && commenting() && props.active) {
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
    const unsub = props.bridge.subscribe(receive);
    document.addEventListener("visibilitychange", hidden);
    window.addEventListener("resize", positionPopup);
    return () => {
      stop();
      unsub();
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
      <div class="pointer-events-auto absolute end-4 bottom-4 flex flex-wrap gap-2">
        <Show when={props.demoCredentials?.username || props.demoCredentials?.password}>
          <Button
            variant="quiet"
            size="md"
            class="rounded-sm bg-popover shadow-float"
            onClick={() =>
              props.bridge.post({
                type: "kabiro-preview-autofill",
                username: props.demoCredentials?.username ?? "",
                password: props.demoCredentials?.password ?? "",
              })
            }
          >
            {t("workspace.previewFillDemoLogin")}
          </Button>
        </Show>
        {props.onOpenTicket && (
          <Button
            variant="quiet"
            size="md"
            class="rounded-sm bg-popover shadow-float"
            onClick={() => props.onOpenTicket?.()}
          >
            <Icon name="ticket" />
            {t("workspace.previewFeedbackInTicket")}
          </Button>
        )}
        {!props.readOnly && (
          <Button
            variant="quiet"
            size="md"
            class="rounded-sm bg-popover shadow-float aria-pressed:bg-river-deep aria-pressed:text-ink-inverse"
            aria-pressed={commenting() ? "true" : "false"}
            onClick={() =>
              commenting() ? stop() : body().trim() || capture() ? setComposerOpen(true) : start()
            }
          >
            <Icon name="comment" />
            {t(
              commenting()
                ? "workspace.previewDoneCommenting"
                : body().trim() || capture()
                  ? "workspace.previewContinueFeedback"
                  : "workspace.recordingComment",
            )}
          </Button>
        )}
      </div>
      {commenting() && !composerOpen() && (
        <p
          class="absolute start-3 top-3 m-0 rounded-xs bg-popover px-3 py-2 text-xs text-ink-muted"
          role="status"
        >
          {t(
            mode() === "selecting"
              ? "workspace.previewHintSelecting"
              : "workspace.previewHintOpening",
          )}
        </p>
      )}
      {error() && (
        <div
          class="pointer-events-auto absolute start-3 bottom-[4.5rem] flex items-center gap-2 rounded-xs border border-line-danger bg-popover px-3 py-2 text-xs text-danger shadow-float"
          role="alert"
        >
          <span>{error()}</span>
          <button
            type="button"
            class="bare-icon size-5"
            aria-label={t("common.close")}
            onClick={() => setError("")}
          >
            <Icon name="close" />
          </button>
        </div>
      )}
      <Show when={props.active && composerOpen()}>
        <section
          class="pointer-events-auto absolute w-80 max-w-[calc(100%-var(--space-6))] overflow-auto rounded-md bg-popover shadow-float max-[780px]:inset-x-3 max-[780px]:bottom-[4.5rem] max-[780px]:w-auto"
          aria-label={t("workspace.previewFeedbackAria")}
          tabindex="-1"
          style={{ left: `${pos().x}px`, top: `${pos().y}px` }}
        >
          <ReviewComposer
            popover
            attachmentScopeKey={`feedback:${props.changeID}:preview`}
            body={body()}
            busy={review.action.busy() || Boolean(props.readOnly)}
            active={props.active}
            source={capture()?.element ?? capture()?.page}
            error={review.action.error() || undefined}
            onBody={setBody}
            onClose={() => {
              setBody("");
              setCapture(undefined);
              setComposerOpen(false);
              stop();
            }}
            onSubmit={async (e) => {
              e.preventDefault();
              const scope = draftScope();
              const submitted = draft.read(scope);
              const text = submitted.body.trim();
              if (
                text &&
                !review.action.busy() &&
                (await review.createFeedback({ body: text, capture: submitted.capture })) &&
                draft.read(scope) === submitted
              ) {
                draft.update(scope, { body: "", capture: undefined });
                setComposerOpen(false);
                if (scope === draftScope() && commenting() && props.active) start();
              }
            }}
          />
        </section>
      </Show>
    </div>
  );
}
