import type { JSX } from "@solidjs/web";
import { type Component, createMemo, createSignal, Errored, Loading, lazy, Show } from "solid-js";
import { createChangeEffect } from "../../shared/change-effect";
import { readSessionText, writeSessionText } from "../../shared/browser-storage";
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

const SAVE_MAP: Record<SaveFeedbackState, readonly [FeedbackState, Parameters<typeof t>[0]?]> = {
  idle: ["idle"],
  dirty: ["idle", "common.saveFeedbackDirty"],
  saving: ["pending", "common.saving"],
  saved: ["success", "common.saved"],
  error: ["error", "common.saveFeedbackError"],
};
const COPY_KEYS = {
  pending: "common.copying",
  success: "common.copied",
  error: "common.copyFailed",
} as const;
const copyLabel = (state: FeedbackState, label?: string) =>
  state === "idle" ? (label ?? t("common.copy")) : t(COPY_KEYS[state]);

const FeedbackMark = (p: { state: FeedbackState; copy?: boolean; hidden?: boolean }) => (
  <span
    class={[
      "feedback-mark inline-grid size-[1em] flex-none place-items-center self-center [&_svg]:size-full",
      { invisible: Boolean(p.hidden) },
    ]}
    aria-hidden="true"
  >
    {p.state === "pending" ? (
      <span class="inline-grid size-full place-items-center animate-spin motion-reduce:animate-none">
        <Icon name="refresh" />
      </span>
    ) : p.state === "success" ? (
      <Icon name="check" />
    ) : p.state === "error" ? (
      <Icon name="alert-circle" />
    ) : p.copy ? (
      <Icon name="copy" />
    ) : (
      <span class="size-[0.42em] rounded-full border border-current" />
    )}
  </span>
);

export const Feedback = (p: {
  state: FeedbackState;
  message: string;
  class?: string;
  announce?: boolean;
}) => {
  const announce = () => p.announce !== false;
  return (
    <span
      class={[
        "interaction-feedback inline-flex min-h-[1.35em] max-w-full items-baseline gap-1.5 text-sm leading-[var(--leading-label)] text-ink-muted [overflow-wrap:anywhere] data-[feedback=error]:text-danger data-[feedback=success]:text-success",
        p.class,
      ]}
      data-feedback={p.state}
      role={announce() ? "status" : undefined}
      aria-live={announce() ? "polite" : undefined}
      aria-atomic={announce() ? "true" : undefined}
    >
      <FeedbackMark state={p.state} hidden={!p.message} />
      <span>{p.message}</span>
    </span>
  );
};

export function SaveFeedback(p: { state: SaveFeedbackState }) {
  const [expired, setExpired] = createSignal(() => {
    void p.state;
    return false;
  });
  createChangeEffect(
    () => p.state,
    (state) => {
      if (state !== "saved") return;
      const timer = setTimeout(() => setExpired(true), feedbackAcknowledgementMs);
      return () => clearTimeout(timer);
    },
  );
  const entry = () => SAVE_MAP[p.state === "saved" && expired() ? "idle" : p.state];
  const msg = () => {
    const key = entry()[1];
    return key ? t(key) : "";
  };
  return <Feedback class="save-feedback min-w-[5.5rem]" state={entry()[0]} message={msg()} />;
}

export function CopyButton(p: {
  value: string;
  label?: string;
  accessibleLabel?: string;
  iconOnly?: boolean;
  scope?: unknown;
  class?: string;
  successMessage?: string;
  errorMessage?: string;
}) {
  const scope = createMemo(() => ({ value: p.value, owner: p.scope }), {
    equals: (a, b) => a.value === b.value && Object.is(a.owner, b.owner),
  });
  const clipboard = createClipboardFeedback(scope);
  return (
    <>
      <Button
        class={joinClass(
          "copy-feedback inline-flex items-center justify-center gap-1.5 data-[feedback=error]:text-danger data-[feedback=success]:text-success data-[icon-only=true]:[&>.feedback-mark]:text-[length:var(--control-icon-size)]",
          p.class,
        )}
        aria-label={p.accessibleLabel ?? p.label ?? t("common.copy")}
        title={p.iconOnly ? copyLabel(clipboard.state(), p.label) : undefined}
        aria-busy={clipboard.state() === "pending" ? "true" : "false"}
        data-feedback={clipboard.state()}
        data-icon-only={p.iconOnly ? "true" : undefined}
        onClick={() => void clipboard.copy(p.value)}
      >
        <FeedbackMark state={clipboard.state()} copy />
        {!p.iconOnly && (
          <span
            class="copy-feedback-label inline-grid [&>span]:[grid-area:1/1] before:invisible before:content-[attr(data-reserve)] before:[grid-area:1/1] after:invisible after:content-[attr(data-reserve-error)] after:[grid-area:1/1]"
            data-reserve={p.label ?? t("common.copy")}
            data-reserve-error={t("common.copyFailed")}
            aria-hidden="true"
          >
            <span>{copyLabel(clipboard.state(), p.label)}</span>
          </span>
        )}
      </Button>
      <span class="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {clipboard.state() === "success" ? (p.successMessage ?? t("common.copied")) : ""}
      </span>
      {clipboard.state() === "error" && (
        <span
          class="copy-feedback-error text-sm leading-[var(--leading-label)] text-danger [overflow-wrap:anywhere]"
          role="alert"
        >
          {p.errorMessage ?? t("common.copyError")}
        </span>
      )}
    </>
  );
}

const CHUNK_ERROR_RE =
  /failed to fetch dynamically imported module|importing a module script failed|error loading dynamically imported module|loading chunk|chunkloaderror|updating|new version/i;
const isChunkLoadError = (cause: unknown) =>
  CHUNK_ERROR_RE.test(cause instanceof Error ? cause.message : String(cause ?? ""));

export function tryChunkReload(err: unknown): boolean {
  if (!isChunkLoadError(err)) return false;
  try {
    const key = "kabiro:chunk-reload";
    if (
      Date.now() - Number(readSessionText(key) ?? "0") > 15_000 &&
      writeSessionText(key, String(Date.now()))
    ) {
      location.reload();
      return true;
    }
  } catch {}
  return false;
}

export const PaneBoundary = (p: {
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
          <Button variant="quiet" size="md" onClick={() => (stale() ? location.reload() : reset())}>
            {stale() ? t("common.reloadPage") : t("common.retry")}
          </Button>
        </div>
      );
    }}
  >
    <Loading
      on={p.loadingOn}
      fallback={
        p.loading ?? (
          <div
            class="pane-loading-fallback empty-workspace flex flex-1 items-center justify-center p-6 text-sm text-ink-muted"
            role="status"
          >
            <p class="m-0">{t("common.loading")}</p>
          </div>
        )
      }
    >
      {p.children}
    </Loading>
  </Errored>
);

export const definePanel = <P extends object>(load: () => Promise<Component<P>>) =>
  lazy(async () => ({ default: await load() }));

export const NotificationBadge = (p: {
  count: number;
  tone?: "warning" | "accent";
  class?: string | undefined;
  title?: string | undefined;
}) => (
  <Show when={p.count > 0}>
    <span
      class={[
        "inline-flex h-4 min-w-4 flex-none items-center justify-center rounded-pill px-1 font-mono text-3xs font-semibold leading-none text-ink-inverse",
        p.tone === "accent" ? "bg-river-deep" : "bg-warning",
        p.class,
      ]}
      title={p.title}
      aria-hidden="true"
    >
      {p.count > 99 ? "99+" : p.count}
    </span>
  </Show>
);
