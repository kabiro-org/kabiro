import type { JSX } from "@solidjs/web";
import {
  type Component,
  createMemo,
  createSignal,
  Errored,
  Loading,
  lazy,
  onSettled,
  Show,
} from "solid-js";
import { plainErrorFor } from "../../shared/command-error";
import { t } from "../i18n/client";
import { Button } from "./button";
import {
  createClipboardFeedback,
  type FeedbackState,
  feedbackAcknowledgementMs,
  joinClass,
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
const COPY_FEEDBACK_KEYS: Record<Exclude<FeedbackState, "idle">, Parameters<typeof t>[0]> = {
  pending: "common.copying",
  success: "common.copied",
  error: "common.copyFailed",
};

const copyLabel = (state: FeedbackState, label?: string) =>
  state === "idle" ? (label ?? t("common.copy")) : t(COPY_FEEDBACK_KEYS[state]);

export function Feedback(props: {
  state: FeedbackState;
  message: string;
  class?: string;
  announce?: boolean;
}) {
  const announce = () => props.announce !== false;
  return (
    <span
      class={joinClass(
        "interaction-feedback inline-flex min-h-[1.35em] max-w-full items-baseline gap-1.5 text-sm leading-[1.35] text-ink-muted [overflow-wrap:anywhere] data-[feedback=error]:text-danger data-[feedback=success]:text-success",
        props.class,
      )}
      data-feedback={props.state}
      role={announce() ? "status" : undefined}
      aria-live={announce() ? "polite" : undefined}
      aria-atomic={announce() ? "true" : undefined}
    >
      <span class="feedback-mark" aria-hidden="true" />
      <span>{props.message}</span>
    </span>
  );
}

function ExpireTimer(props: { onExpire: () => void }) {
  onSettled(() => {
    const timer = setTimeout(props.onExpire, feedbackAcknowledgementMs);
    return () => clearTimeout(timer);
  });
  return null;
}

export function SaveFeedback(props: { state: SaveFeedbackState }) {
  const [expired, setExpired] = createSignal(() => {
    void props.state;
    return false;
  });
  const effective = () => (props.state === "saved" && expired() ? "idle" : props.state);
  const message = () => {
    const k = SAVE_FEEDBACK_KEYS[effective()];
    return k ? t(k) : "";
  };
  return (
    <>
      <Show when={props.state === "saved"}>
        <ExpireTimer onExpire={() => setExpired(true)} />
      </Show>
      <Feedback
        class="save-feedback min-w-[5.5rem]"
        state={SAVE_FEEDBACK_STATE[effective()]}
        message={message()}
      />
    </>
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
    equals: (a, b) => a.value === b.value && Object.is(a.owner, b.owner),
  });
  const clipboard = createClipboardFeedback(scope);
  return (
    <>
      <Button
        class={joinClass(
          "copy-feedback inline-flex items-center justify-center gap-1.5 data-[feedback=error]:text-danger data-[feedback=success]:text-success",
          props.class,
        )}
        aria-label={props.accessibleLabel ?? props.label ?? t("common.copy")}
        title={props.iconOnly ? copyLabel(clipboard.state(), props.label) : undefined}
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
            <span>{copyLabel(clipboard.state(), props.label)}</span>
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
          {props.errorMessage ?? t("common.copyError")}
        </span>
      </Show>
    </>
  );
}

const CHUNK_ERROR_RE =
  /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|Loading chunk|ChunkLoadError/i;
const isChunkLoadError = (cause: unknown) =>
  CHUNK_ERROR_RE.test(
    cause instanceof Error ? cause.message : typeof cause === "string" ? cause : "",
  );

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
        const stale = () => isChunkLoadError(cause());
        return (
          <div
            class={joinClass(
              "pane-error-fallback empty-workspace flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-sm text-ink-muted",
              props.class,
            )}
            role="alert"
          >
            <p class="m-0 max-w-[36ch] [overflow-wrap:anywhere]">
              {stale()
                ? t("common.appUpdatedReload")
                : (props.errorLabel ?? plainErrorFor(cause()))}
            </p>
            <Button
              class="quiet-button"
              onClick={() => (stale() ? window.location.reload() : reset())}
            >
              {stale() ? t("common.reloadPage") : t("common.retry")}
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
              class={joinClass(
                "pane-loading-fallback empty-workspace flex flex-1 items-center justify-center p-6 text-sm text-ink-muted",
                props.class,
              )}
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

export const definePanel = <P extends object>(load: () => Promise<Component<P>>) =>
  lazy(async () => ({ default: await load() }));

export function NotificationBadge(props: {
  count: number;
  tone?: "warning" | "accent";
  class?: string | undefined;
  title?: string | undefined;
}) {
  return (
    <Show when={props.count > 0}>
      <span
        class={joinClass(
          `inline-flex h-4 min-w-4 flex-none items-center justify-center rounded-pill px-1 font-mono text-[10px] font-semibold leading-none text-ink-inverse ${props.tone === "accent" ? "bg-river-deep" : "bg-warning"}`,
          props.class,
        )}
        title={props.title}
        aria-hidden="true"
      >
        {props.count > 99 ? "99+" : props.count}
      </span>
    </Show>
  );
}
