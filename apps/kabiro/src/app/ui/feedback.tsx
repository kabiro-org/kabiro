import type { JSX } from "@solidjs/web";
import {
  type Component,
  createMemo,
  createSignal,
  Errored,
  Loading,
  lazy,
  Match,
  Show,
  Switch,
} from "solid-js";
import { createChangeEffect } from "../../shared/change-effect";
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
import { Icon } from "./icon";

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

const FeedbackMark = (props: { state: FeedbackState; copy?: boolean; hidden?: boolean }) => (
  <span
    class={[
      "feedback-mark inline-grid size-[1em] flex-none place-items-center self-center [&_svg]:size-full",
      { invisible: Boolean(props.hidden) },
    ]}
    aria-hidden="true"
  >
    <Switch
      fallback={
        props.copy ? (
          <Icon name="copy" />
        ) : (
          <span class="size-[0.42em] rounded-full border border-current" />
        )
      }
    >
      <Match when={props.state === "pending"}>
        <span class="inline-grid size-full place-items-center animate-spin motion-reduce:animate-none">
          <Icon name="refresh" />
        </span>
      </Match>
      <Match when={props.state === "success"}>
        <Icon name="check" />
      </Match>
      <Match when={props.state === "error"}>
        <Icon name="alert-circle" />
      </Match>
    </Switch>
  </span>
);

export function Feedback(props: {
  state: FeedbackState;
  message: string;
  class?: string;
  announce?: boolean;
}) {
  const announce = () => props.announce !== false;
  return (
    <span
      class={[
        "interaction-feedback inline-flex min-h-[1.35em] max-w-full items-baseline gap-1.5 text-sm leading-[1.35] text-ink-muted [overflow-wrap:anywhere] data-[feedback=error]:text-danger data-[feedback=success]:text-success",
        props.class,
      ]}
      data-feedback={props.state}
      role={announce() ? "status" : undefined}
      aria-live={announce() ? "polite" : undefined}
      aria-atomic={announce() ? "true" : undefined}
    >
      <FeedbackMark state={props.state} hidden={!props.message} />
      <span>{props.message}</span>
    </span>
  );
}

export function SaveFeedback(props: { state: SaveFeedbackState }) {
  const [expired, setExpired] = createSignal(() => {
    void props.state;
    return false;
  });
  createChangeEffect(
    () => props.state,
    (state) => {
      if (state !== "saved") return;
      const timer = setTimeout(() => setExpired(true), feedbackAcknowledgementMs);
      return () => clearTimeout(timer);
    },
  );

  const effective = () => (props.state === "saved" && expired() ? "idle" : props.state);
  const message = () => {
    const k = SAVE_FEEDBACK_KEYS[effective()];
    return k ? t(k) : "";
  };
  return (
    <Feedback
      class="save-feedback min-w-[5.5rem]"
      state={SAVE_FEEDBACK_STATE[effective()]}
      message={message()}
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
          "copy-feedback inline-flex items-center justify-center gap-1.5 data-[feedback=error]:text-danger data-[feedback=success]:text-success data-[icon-only=true]:[&>.feedback-mark]:text-[length:var(--control-icon-size)]",
          props.class,
        )}
        aria-label={props.accessibleLabel ?? props.label ?? t("common.copy")}
        title={props.iconOnly ? copyLabel(clipboard.state(), props.label) : undefined}
        aria-busy={clipboard.state() === "pending" ? "true" : "false"}
        data-feedback={clipboard.state()}
        data-icon-only={props.iconOnly ? "true" : undefined}
        onClick={() => void clipboard.copy(props.value)}
      >
        <FeedbackMark state={clipboard.state()} copy />
        <Show when={!props.iconOnly}>
          <span
            class="copy-feedback-label inline-grid [&>span]:[grid-area:1/1] before:invisible before:content-[attr(data-reserve)] before:[grid-area:1/1] after:invisible after:content-[attr(data-reserve-error)] after:[grid-area:1/1]"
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
  /failed to fetch dynamically imported module|importing a module script failed|error loading dynamically imported module|loading chunk|chunkloaderror|updating|new version|server function/i;
const isChunkLoadError = (cause: unknown) =>
  CHUNK_ERROR_RE.test(cause instanceof Error ? cause.message : String(cause ?? ""));

export function tryChunkReload(err: unknown): boolean {
  if (typeof window === "undefined" || !isChunkLoadError(err)) return false;
  try {
    const key = "kabiro:chunk-reload";
    if (Date.now() - Number(window.sessionStorage.getItem(key) ?? "0") > 15_000) {
      window.sessionStorage.setItem(key, String(Date.now()));
      window.location.reload();
      return true;
    }
  } catch {
    /* Fall back to timed retry if sessionStorage is unavailable. */
  }
  return false;
}

export const PaneBoundary = (props: {
  loading?: JSX.Element;
  loadingOn?: unknown;
  children: JSX.Element;
}) => (
  <Errored
    fallback={(cause, reset) => {
      const stale = () => isChunkLoadError(cause());
      return (
        <div
          class="pane-error-fallback empty-workspace flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-sm text-ink-muted"
          role="alert"
        >
          <p class="m-0 max-w-[36ch] [overflow-wrap:anywhere]">
            {stale() ? t("common.appUpdatedReload") : plainErrorFor(cause())}
          </p>
          <Button
            variant="quiet"
            size="md"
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
            class="pane-loading-fallback empty-workspace flex flex-1 items-center justify-center p-6 text-sm text-ink-muted"
            role="status"
          >
            <p class="m-0">{t("common.loading")}</p>
          </div>
        )
      }
    >
      {props.children}
    </Loading>
  </Errored>
);

export const definePanel = <P extends object>(load: () => Promise<Component<P>>) =>
  lazy(async () => ({ default: await load() }));

export const NotificationBadge = (props: {
  count: number;
  tone?: "warning" | "accent";
  class?: string | undefined;
  title?: string | undefined;
}) => (
  <Show when={props.count > 0}>
    <span
      class={[
        "inline-flex h-4 min-w-4 flex-none items-center justify-center rounded-pill px-1 font-mono text-[10px] font-semibold leading-none text-ink-inverse",
        props.tone === "accent" ? "bg-river-deep" : "bg-warning",
        props.class,
      ]}
      title={props.title}
      aria-hidden="true"
    >
      {props.count > 99 ? "99+" : props.count}
    </span>
  </Show>
);
