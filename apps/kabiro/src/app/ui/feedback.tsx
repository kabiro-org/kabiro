import type { JSX } from "@solidjs/web";
import {
  type Component,
  createEffect,
  createMemo,
  createSignal,
  Errored,
  Loading,
  lazy,
  Show,
} from "solid-js";
import { plainErrorFor } from "../../shared/command-error";
import { ensureI18nNamespaces, type LazyI18nNamespace, t } from "../i18n/client";
import { Button } from "./button";
import {
  createClipboardFeedback,
  type FeedbackState,
  feedbackAcknowledgementMs,
  type SaveFeedbackState,
} from "./client";

const SAVE_FEEDBACK_STATE: Record<SaveFeedbackState, FeedbackState> = {
  idle: "idle",
  dirty: "idle",
  saving: "pending",
  saved: "success",
  error: "error",
};

const SAVE_FEEDBACK_KEYS: Partial<Record<SaveFeedbackState, Parameters<typeof t>[0]>> = {
  dirty: "common.saveFeedbackDirty",
  saving: "common.saving",
  saved: "common.saved",
  error: "common.saveFeedbackError",
};

const localizedSaveFeedbackMessage = (state: SaveFeedbackState) => {
  const key = SAVE_FEEDBACK_KEYS[state];
  return key ? t(key) : "";
};

const COPY_FEEDBACK_KEYS: Record<Exclude<FeedbackState, "idle">, Parameters<typeof t>[0]> = {
  pending: "common.copying",
  success: "common.copied",
  error: "common.copyFailed",
};

const localizedCopyFeedbackLabel = (state: FeedbackState, label?: string) =>
  state === "idle" ? (label ?? t("common.copy")) : t(COPY_FEEDBACK_KEYS[state]);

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
  const state = createMemo(() => props.state);
  createEffect(state, (currentState) => {
    setExpired(false);
    if (currentState !== "saved") return;
    const timer = setTimeout(() => setExpired(true), feedbackAcknowledgementMs);
    return () => clearTimeout(timer);
  });
  const effectiveState = () => (props.state === "saved" && expired() ? "idle" : props.state);
  return (
    <Feedback
      class="save-feedback min-w-[5.5rem]"
      state={SAVE_FEEDBACK_STATE[effectiveState()]}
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
  const scope = createMemo(() => ({ value: props.value, owner: props.scope }), {
    equals: (prev, next) => prev.value === next.value && Object.is(prev.owner, next.owner),
  });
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

/**
 * Shared lazy-panel factory that pairs dynamic component imports with their
 * required i18n namespaces and exposes a unified `.preload()` helper.
 */
export function definePanel<P extends object>(
  namespaces: readonly LazyI18nNamespace[],
  load: () => Promise<Component<P>>,
) {
  const loadWithI18n = async () => {
    const [, component] = await Promise.all([
      namespaces.length > 0 ? ensureI18nNamespaces(...namespaces) : Promise.resolve(),
      load(),
    ]);
    return component;
  };
  return {
    View: lazy(async () => ({ default: await loadWithI18n() })),
    preload: () => void loadWithI18n().catch(() => {}),
  };
}

export function NotificationBadge(props: {
  count: number;
  tone?: "warning" | "accent";
  class?: string | undefined;
  title?: string | undefined;
}) {
  return (
    <Show when={props.count > 0}>
      <span
        class={`inline-flex h-4 min-w-4 flex-none items-center justify-center rounded-pill px-1 font-mono text-[10px] font-semibold leading-none text-ink-inverse ${
          props.tone === "accent" ? "bg-river-deep" : "bg-warning"
        }${props.class ? ` ${props.class}` : ""}`}
        title={props.title}
        aria-hidden="true"
      >
        {props.count > 99 ? "99+" : props.count}
      </span>
    </Show>
  );
}
