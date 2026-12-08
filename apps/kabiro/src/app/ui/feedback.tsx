import type { JSX } from "@solidjs/web";
import { createEffect, createMemo, createSignal, Errored, Loading, Show } from "solid-js";
import { plainErrorFor } from "../../shared/command-error";
import { t } from "../i18n/client";
import { Button } from "./button";
import { createClipboardFeedback } from "./clipboard";
import {
  type FeedbackState,
  feedbackAcknowledgementMs,
  type SaveFeedbackState,
  saveFeedback,
} from "./feedback-state";

function localizedSaveFeedbackMessage(state: SaveFeedbackState): string {
  switch (state) {
    case "idle":
      return "";
    case "dirty":
      return t("common.saveFeedbackDirty");
    case "saving":
      return t("common.saving");
    case "saved":
      return t("common.saved");
    case "error":
      return t("common.saveFeedbackError");
  }
}

function localizedCopyFeedbackLabel(state: FeedbackState, label?: string): string {
  switch (state) {
    case "idle":
      return label ?? t("common.copy");
    case "pending":
      return t("common.copying");
    case "success":
      return t("common.copied");
    case "error":
      return t("common.copyFailed");
  }
}

// Presentation only. The caller owns the outcome; nested live regions opt out of announcements.
export function Feedback(props: {
  state: FeedbackState;
  message: string;
  class?: string;
  announce?: boolean;
}) {
  return (
    <span
      class={`interaction-feedback inline-flex min-h-[1.35em] max-w-full items-baseline gap-1.5 text-sm leading-[1.35] text-ink-muted [overflow-wrap:anywhere] data-[feedback=error]:text-danger data-[feedback=success]:text-success${props.class ? ` ${props.class}` : ""}`}
      data-feedback={props.state}
      role={props.announce === false ? undefined : "status"}
      aria-live={props.announce === false ? undefined : "polite"}
      aria-atomic={props.announce === false ? undefined : "true"}
    >
      <span class="feedback-mark" aria-hidden="true" />
      <span>{props.message}</span>
    </span>
  );
}

// Only the acknowledgement expires. This never changes or retries the caller's save.
export function SaveFeedback(props: { state: SaveFeedbackState }) {
  const [expired, setExpired] = createSignal(false);
  createEffect(
    () => props.state,
    (state) => {
      setExpired(false);
      if (state !== "saved") return;
      const timer = setTimeout(() => setExpired(true), feedbackAcknowledgementMs);
      return () => clearTimeout(timer);
    },
  );
  const effectiveState = () => (props.state === "saved" && expired() ? "idle" : props.state);
  const feedback = () => saveFeedback(effectiveState());
  return (
    <Feedback
      class="save-feedback min-w-[5.5rem]"
      state={feedback().state}
      message={localizedSaveFeedbackMessage(effectiveState())}
    />
  );
}

export function CopyButton(props: {
  value: string;
  label?: string;
  accessibleLabel?: string;
  iconOnly?: boolean;
  scope?: unknown;
  class?: string;
  disabled?: boolean;
  successMessage?: string;
  errorMessage?: string;
}) {
  const scope = createMemo(() => ({ value: props.value, owner: props.scope }));
  const clipboard = createClipboardFeedback(scope);
  const error = () => props.errorMessage ?? t("common.copyError");
  return (
    <>
      <Button
        class={`copy-feedback inline-flex items-center justify-center gap-1.5 data-[feedback=error]:text-danger data-[feedback=success]:text-success${props.class ? ` ${props.class}` : ""}`}
        aria-label={props.accessibleLabel ?? props.label ?? t("common.copy")}
        title={
          props.iconOnly ? localizedCopyFeedbackLabel(clipboard.state(), props.label) : undefined
        }
        aria-busy={clipboard.state() === "pending" ? "true" : "false"}
        data-feedback={clipboard.state()}
        data-icon-only={props.iconOnly ? "true" : undefined}
        {...(props.disabled !== undefined ? { disabled: props.disabled } : {})}
        onClick={() => void clipboard.copy(props.value)}
      >
        <span class="feedback-mark" aria-hidden="true" />
        <Show when={!props.iconOnly}>
          <span
            class="copy-feedback-label"
            data-reserve={props.label ?? t("common.copy")}
            data-reserve-error={t("common.copyFailed")}
            aria-hidden="true"
          >
            <span>{localizedCopyFeedbackLabel(clipboard.state(), props.label)}</span>
          </span>
        </Show>
      </Button>
      <span class="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {clipboard.state() === "success" ? (props.successMessage ?? t("common.copied")) : ""}
      </span>
      <Show when={clipboard.state() === "error"}>
        <span
          class="copy-feedback-error text-sm leading-[1.35] text-danger [overflow-wrap:anywhere]"
          role="alert"
        >
          {error()}
        </span>
      </Show>
    </>
  );
}

function isChunkLoadError(cause: unknown): boolean {
  const message = cause instanceof Error ? cause.message : typeof cause === "string" ? cause : "";
  return /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|Loading chunk|ChunkLoadError/i.test(
    message,
  );
}

export function PaneBoundary(props: {
  loading?: JSX.Element;
  loadingOn?: unknown;
  loadingLabel?: string;
  errorLabel?: string;
  class?: string;
  children: JSX.Element;
}) {
  return (
    <Errored
      fallback={(cause, reset) => {
        const staleChunk = () => isChunkLoadError(cause());
        return (
          <div
            class={`pane-error-fallback empty-workspace flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-sm text-ink-muted${props.class ? ` ${props.class}` : ""}`}
            role="alert"
          >
            <p class="m-0 max-w-[36ch] [overflow-wrap:anywhere]">
              {staleChunk()
                ? t("common.appUpdatedReload")
                : (props.errorLabel ?? plainErrorFor(cause()))}
            </p>
            <Button
              class="quiet-button"
              onClick={() => (staleChunk() ? window.location.reload() : reset())}
            >
              {staleChunk() ? t("common.reloadPage") : t("common.retry")}
            </Button>
          </div>
        );
      }}
    >
      <Loading
        on={props.loadingOn}
        fallback={
          props.loading ?? (
            <div
              class={`pane-loading-fallback empty-workspace flex flex-1 items-center justify-center p-6 text-sm text-ink-muted${props.class ? ` ${props.class}` : ""}`}
              role="status"
            >
              <p class="m-0">{props.loadingLabel ?? t("common.loading")}</p>
            </div>
          )
        }
      >
        {props.children}
      </Loading>
    </Errored>
  );
}
