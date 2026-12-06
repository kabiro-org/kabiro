import { createEffect, createMemo, createSignal, For, Show, untrack } from "solid-js";
import { workspacePresence } from "#domain/interface/workspace-presence";
import { plainErrorMessage } from "./command-error";
import { t } from "./i18n/client";
import { Icon } from "./icon";
import {
  appProcessCause,
  appResponseNotice,
  boundedCause,
  previewStatus,
  restoreUnknownDetail,
  restoreUnknownHeadline,
} from "./preview-status";
import { ReviewPanel } from "./review/panel";
import { PreviewReview } from "./review/preview";
import { type VncConnectionState, VncStage } from "./review/vnc-stage";
import type { AppPreview, RuntimeAttempt } from "./runtime/contracts";
import { appRuntimeOrigin } from "./runtime-origins";
import {
  retryableMainPreview,
  runtimeReconnecting,
  runtimeWorkspaceURL,
} from "./runtime-workspace-state";
import { createWaitElapsed, waitLabel } from "./wait-elapsed";
import type { WorkspaceTab } from "./workspace-tabs";

const plainFailure = (failure: string | undefined) =>
  failure === undefined ? undefined : plainErrorMessage(failure);

export function RuntimeWorkspaceTabs(props: {
  projectID: string;
  tabs: readonly WorkspaceTab[];
  activeTabID: string | undefined;
  attempts: readonly RuntimeAttempt[];
  previews: readonly AppPreview[];
  pending: boolean;
  userID: string;
  canDevelop: boolean;
  onOpenTicket?(changeID: string): void;
  onRetryMainPreview?: ((tab: WorkspaceTab) => Promise<void>) | undefined;
  onViewLogsInIDE?: ((process?: string) => void) | undefined;
}) {
  const runtimeTabs = () => props.tabs.filter((tab) => tab.view === "preview");
  return (
    <For
      each={runtimeTabs()}
      keyed={(tab) => `${props.projectID}:${tab.id}:${tab.attemptID ?? "pending"}`}
      fallback={
        <div class="runtime-workspace-tab flex min-w-0 min-h-0 col-span-full [&[hidden]]:hidden [&>.runtime-workspace]:relative [&>.runtime-workspace]:flex-1">
          <div class="runtime-workspace runtime-workspace-empty relative flex-1" role="status">
            <p>
              {props.pending
                ? t("workspace.runtimeOpeningPreview")
                : t("workspace.runtimeNoPreview")}
            </p>
          </div>
        </div>
      }
    >
      {(tab) => {
        const active = () => props.activeTabID === tab().id;
        const attempt = () =>
          props.attempts.find(
            (candidate) =>
              candidate.id === tab().attemptID && candidate.projectId === props.projectID,
          );
        const url = createMemo<string | undefined>((attachedURL) =>
          runtimeWorkspaceURL(
            tab(),
            props.projectID,
            props.attempts,
            attachedURL,
            props.previews,
            active(),
          ),
        );
        const app = () =>
          props.previews.find(
            (preview) =>
              preview.attemptID === tab().attemptID &&
              preview.projectID === props.projectID &&
              preview.channel === tab().appChannel,
          );
        const reconnecting = () => runtimeReconnecting(attempt());
        const waited = createWaitElapsed(() =>
          !url() && !reconnecting() ? (attempt()?.state ?? "pending") : undefined,
        );
        const startingPreview = () =>
          ["create-intended", "starting", "pausing", "paused", "resuming"].includes(
            attempt()?.state ?? "",
          ) && !attempt()?.computeWait;
        const review = createMemo(() => {
          const changeID = attempt()?.changeId;
          if (!changeID) return undefined;
          return {
            projectID: props.projectID,
            changeID,
            userID: props.userID,
            canDevelop: props.canDevelop,
            onOpenTicket: props.onOpenTicket ? () => props.onOpenTicket?.(changeID) : undefined,
          };
        });
        const status = () => {
          if (attempt()?.state === "resuming" && attempt()?.failure) return restoreUnknownHeadline;
          if (reconnecting()) return t("workspace.runtimeReconnecting");
          const current = attempt();
          if (current?.state === "cleanup-failed") return t("workspace.runtimeCleanupFailed");
          if (current?.runtimeKind === "staging" && current.state === "failed")
            return t("workspace.runtimeMainPreviewFailed");
          if (current?.computeWait) return t("workspace.runtimeWaitingForWorkspace");
          if (current && startingPreview())
            return previewStatus({
              attempt: current,
              app: app(),
              waited: waited(),
              phase: "loading",
            }).headline;
          if (current) return workspacePresence({ runtimeState: current.state });
          if (props.pending) return t("workspace.runtimeOpeningWorkspace");
          return t("workspace.runtimeStartingPreview");
        };
        return (
          <div
            class="runtime-workspace-tab flex min-w-0 min-h-0 col-span-full [&[hidden]]:hidden [&>.runtime-workspace]:relative [&>.runtime-workspace]:flex-1"
            hidden={!active()}
            inert={!active()}
          >
            <RuntimeWorkspace
              title="Preview"
              attemptID={tab().attemptID}
              appChannel={tab().appChannel}
              url={url()}
              reconnecting={reconnecting()}
              loadingLabel={status()}
              loadingDetail={
                attempt()?.state === "resuming" && attempt()?.failure
                  ? restoreUnknownDetail
                  : startingPreview() && waited() >= 5_000
                    ? ["starting", "create-intended"].includes(attempt()?.state ?? "")
                      ? t("workspace.runtimeStartingFor", { elapsed: waitLabel(waited()) })
                      : t("workspace.runtimeResumingFor", { elapsed: waitLabel(waited()) })
                    : undefined
              }
              attempt={attempt()}
              app={app()}
              failure={
                reconnecting()
                  ? undefined
                  : attempt()?.state === "resuming" && attempt()?.failure
                    ? boundedCause(attempt()?.failure ?? "")
                    : plainFailure(attempt()?.failure ?? tab().preparationFailure)
              }
              onRetry={
                props.onRetryMainPreview && retryableMainPreview(attempt(), props.projectID)
                  ? () => props.onRetryMainPreview?.(tab()) ?? Promise.resolve()
                  : undefined
              }
              active={active()}
              review={review()}
              onViewLogsInIDE={props.onViewLogsInIDE}
            />
          </div>
        );
      }}
    </For>
  );
}

export function RuntimeWorkspace(props: {
  title: "Preview";
  attemptID?: string | undefined;
  appChannel?: string | undefined;
  url?: string | undefined;
  loadingLabel: string;
  loadingDetail?: string | undefined;
  attempt?: Pick<RuntimeAttempt, "state" | "failure" | "computeWait"> | undefined;
  app?: AppPreview | undefined;
  failure?: string | null | undefined;
  onRetry?: (() => Promise<void>) | undefined;
  reconnecting?: boolean;
  active?: boolean | undefined;
  review?:
    | {
        projectID?: string | undefined;
        changeID: string;
        userID: string;
        canDevelop: boolean;
        onOpenTicket?: (() => void) | undefined;
      }
    | undefined;
  onViewLogsInIDE?: ((process?: string) => void) | undefined;
}) {
  const [retrying, setRetrying] = createSignal(false);
  const [retryError, setRetryError] = createSignal("");
  const [standaloneDesktop, setStandaloneDesktop] = createSignal(false);
  let autoRetries = 0;
  let lastAttemptKey: string | undefined;
  async function retry() {
    if (retrying() || !props.onRetry) return;
    setRetrying(true);
    setRetryError("");
    try {
      await props.onRetry();
    } catch (cause) {
      setRetryError(
        cause instanceof Error
          ? plainErrorMessage(cause.message)
          : t("workspace.runtimeMainPreviewUnconfirmed"),
      );
    } finally {
      setRetrying(false);
    }
  }
  createEffect(
    () => [props.url, props.attemptID, Boolean(props.onRetry), retrying(), props.active] as const,
    ([url, attemptID, hasRetry, isRetrying, active]) => {
      if (url) {
        autoRetries = 0;
        setRetryError("");
        return;
      }
      if (attemptID !== lastAttemptKey) {
        lastAttemptKey = attemptID;
        autoRetries = 0;
        setRetryError("");
      }
      if (active === false || !hasRetry || isRetrying || autoRetries >= 3) return;
      const delay = [1_500, 4_000, 10_000][autoRetries] ?? 10_000;
      autoRetries++;
      const timer = setTimeout(() => void retry(), delay);
      return () => clearTimeout(timer);
    },
  );
  return (
    <div class="runtime-workspace relative flex-1">
      <Show
        when={props.url}
        fallback={
          <Show
            when={standaloneDesktop() && props.attemptID && props.attempt?.state === "ready"}
            fallback={
              <div class="empty-workspace runtime-start-state" role="status">
                <p>{retrying() ? t("workspace.runtimeStartingMainPreview") : props.loadingLabel}</p>
                <Show when={props.loadingDetail}>
                  {(detail) => <p aria-live="off">{detail()}</p>}
                </Show>
                <Show when={props.failure}>{(failure) => <p role="note">{failure()}</p>}</Show>
                <Show when={retryError()}>{(error) => <p role="alert">{error()}</p>}</Show>
                <Show when={props.attemptID && props.attempt?.state === "ready"}>
                  <button
                    type="button"
                    class="quiet-button"
                    onClick={() => setStandaloneDesktop(true)}
                  >
                    {t("workspace.runtimeOpenRemoteDesktop")}
                  </button>
                </Show>
                <Show when={props.onRetry && (props.failure || retryError())}>
                  <button
                    type="button"
                    class="quiet-button"
                    disabled={retrying()}
                    onClick={() => {
                      autoRetries = 0;
                      void retry();
                    }}
                  >
                    {t("common.retry")}
                  </button>
                </Show>
              </div>
            }
          >
            <VncStage
              url={`${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}/runtime/${encodeURIComponent(props.attemptID ?? "")}/desktop/vnc`}
              mode="preview"
              active={props.active !== false}
            />
          </Show>
        }
      >
        {(url) => (
          <AttachedRuntimeFrame
            title={props.title}
            attemptID={props.attemptID}
            appChannel={props.appChannel}
            attempt={props.attempt}
            app={props.app}
            url={url()}
            reconnecting={Boolean(props.reconnecting)}
            review={props.review}
            active={props.active}
            onViewLogsInIDE={props.onViewLogsInIDE}
          />
        )}
      </Show>
    </div>
  );
}

type FrameState =
  | { kind: "loading"; delayed: boolean; reloadGeneration: number }
  | { kind: "loaded"; appStatus?: number | undefined; reloadGeneration: number }
  | { kind: "failed"; retryable: boolean; documentFailed: boolean; reloadGeneration: number };

function AttachedRuntimeFrame(props: {
  title: "Preview";
  attemptID: string | undefined;
  appChannel?: string | undefined;
  attempt?: Pick<RuntimeAttempt, "state" | "failure" | "computeWait"> | undefined;
  app?: AppPreview | undefined;
  url: string;
  reconnecting?: boolean;
  active?: boolean | undefined;
  review?:
    | {
        projectID?: string | undefined;
        changeID: string;
        userID: string;
        canDevelop: boolean;
        onOpenTicket?: (() => void) | undefined;
      }
    | undefined;
  onViewLogsInIDE?: ((process?: string) => void) | undefined;
}) {
  const [frameState, setFrameState] = createSignal<FrameState>({
    kind: "loading",
    delayed: false,
    reloadGeneration: 0,
  });
  const [routePath, setRoutePath] = createSignal("/");
  const [draftPath, setDraftPath] = createSignal("/");
  const [editingRoute, setEditingRoute] = createSignal(false);
  const [viewport, setViewport] = createSignal<"desktop" | "tablet" | "mobile">("desktop");
  const isDelayed = () => {
    const current = frameState();
    return current.kind === "loading" && current.delayed;
  };
  const isRetryable = () => {
    const current = frameState();
    return current.kind === "failed" && current.retryable;
  };
  const appStatus = () => {
    const current = frameState();
    return current.kind === "loaded" ? current.appStatus : undefined;
  };
  const waited = createWaitElapsed(() => {
    const current = frameState();
    return current.kind === "loaded" ? undefined : `${props.url}:${current.reloadGeneration}`;
  });
  const status = () => {
    const current = frameState();
    return previewStatus({
      attempt: props.attempt,
      app: props.app,
      waited:
        current.kind === "loading" && current.delayed
          ? Math.max(waited(), 30_000)
          : Math.min(waited(), 29_999),
      phase: current.kind === "failed" ? "failed" : "loading",
      unreachable: current.kind === "failed" && current.retryable,
    });
  };
  let attached = false;
  let retryDelay = 1000;
  let frame: HTMLIFrameElement | undefined;
  const activePreviewID = () => (props.active !== false ? props.attemptID : undefined);
  function usePreview(attemptID: string | undefined) {
    if (!attemptID) return;
    frame?.contentWindow?.postMessage(
      { type: "kabiro-runtime-use" },
      appRuntimeOrigin(location.origin, attemptID, props.appChannel ?? "app"),
    );
  }
  createEffect(activePreviewID, usePreview);
  createEffect(
    () => props.url,
    () => {
      attached = false;
      retryDelay = 1000;
      setRoutePath("/");
      setDraftPath("/");
      setEditingRoute(false);
      setFrameState((previous) => ({
        kind: "loading",
        delayed: false,
        reloadGeneration: previous.reloadGeneration,
      }));
    },
  );
  createEffect(
    () => {
      const current = frameState();
      return current.kind === "loading" && !current.delayed
        ? `${props.url}:${current.reloadGeneration}`
        : undefined;
    },
    (waitingKey) => {
      if (!waitingKey) return;
      // Silence is not a failed navigation. Keep waiting on the same document;
      // offer a local reload without replaying App work or starting compute.
      const timer = setTimeout(
        () =>
          setFrameState((previous) =>
            previous.kind === "loading" ? { ...previous, delayed: true } : previous,
          ),
        12_000,
      );
      return () => clearTimeout(timer);
    },
  );
  let autoFrameRetries = 0;
  createEffect(
    () => props.url,
    () => {
      autoFrameRetries = 0;
    },
  );
  createEffect(
    () => props.attempt?.state,
    (attemptState, previousState) => {
      if (
        previousState !== "ready" &&
        attemptState === "ready" &&
        props.active !== false &&
        untrack(() => isRetryable())
      ) {
        autoFrameRetries = 0;
        reload(false);
      }
    },
  );
  createEffect(
    () => ({
      retryable: isRetryable(),
      active: props.active !== false,
      reconnecting: props.reconnecting,
    }),
    (current) => {
      if (!current.retryable || !current.active || current.reconnecting) return;
      if (autoFrameRetries >= 12) return;
      // Only Kabiro-confirmed initial document unavailability can retry.
      // Reconnect the same GET attachment, never Start, App writes or an
      // already attached document that may contain unsaved human input.
      const timer = setTimeout(() => {
        autoFrameRetries++;
        retryDelay = Math.min(retryDelay * 2, 5_000);
        reload(false);
      }, retryDelay);
      return () => clearTimeout(timer);
    },
  );
  createEffect(
    () => ({
      attemptID: props.attemptID,
      appChannel: props.appChannel,
    }),
    (current) => {
      if (!current.attemptID) return;
      const origin = appRuntimeOrigin(
        location.origin,
        current.attemptID,
        current.appChannel ?? "app",
      );
      const ready = (event: MessageEvent) => {
        if (
          event.origin !== origin ||
          event.source !== frame?.contentWindow ||
          !event.data ||
          typeof event.data !== "object"
        )
          return;
        if (
          event.data.type === "kabiro-preview-location" &&
          typeof event.data.path === "string" &&
          event.data.path.startsWith("/")
        ) {
          setRoutePath(event.data.path);
          if (!untrack(editingRoute)) setDraftPath(event.data.path);
          return;
        }
        if (
          !["kabiro-preview-document-ready", "kabiro-preview-document-failed"].includes(
            event.data.type,
          )
        )
          return;
        if (event.data.type === "kabiro-preview-document-failed") {
          setFrameState((previous) => ({
            kind: "failed",
            retryable: !attached && event.data.retryable === true,
            documentFailed: true,
            reloadGeneration: previous.reloadGeneration,
          }));
          return;
        }
        // The document is attached even if a nonessential image is still loading.
        // This is not App health, runtime readiness or review evidence.
        attached = true;
        const status = typeof event.data.status === "number" ? event.data.status : undefined;
        setFrameState((previous) => ({
          kind: "loaded",
          appStatus: status,
          reloadGeneration: previous.reloadGeneration,
        }));
        usePreview(activePreviewID());
      };
      window.addEventListener("message", ready);
      return () => window.removeEventListener("message", ready);
    },
  );

  function navigatePreview(action: "back" | "forward" | "reload" | "goto", path?: string) {
    if (!props.attemptID || !frame?.contentWindow) return;
    const targetOrigin = appRuntimeOrigin(
      location.origin,
      props.attemptID,
      props.appChannel ?? "app",
    );
    frame.contentWindow.postMessage(
      { type: "kabiro-preview-navigate", action, ...(path ? { path } : {}) },
      targetOrigin,
    );
  }

  function submitRoute(event: SubmitEvent) {
    event.preventDefault();
    const raw = draftPath().trim();
    const normalized = raw.startsWith("/") ? raw : `/${raw}`;
    if (normalized.startsWith("//")) return;
    setEditingRoute(false);
    setRoutePath(normalized);
    setDraftPath(normalized);
    navigatePreview("goto", normalized);
  }

  function reload(resetBackoff = true) {
    if (!frame) return;
    if (resetBackoff) {
      attached = false;
      retryDelay = 1000;
    }
    setFrameState((previous) => ({
      kind: "loading",
      delayed: false,
      reloadGeneration: resetBackoff ? previous.reloadGeneration + 1 : previous.reloadGeneration,
    }));
    frame.src = props.url;
  }

  const processState = () => props.app?.process?.state;
  const startingProcess = () => processState() === "starting";
  const unhealthyProcess = () =>
    processState() === "failed" || processState() === "stopped" || startingProcess();
  const restoreUnknown = () =>
    props.attempt?.state === "resuming" && Boolean(props.attempt?.failure);
  const [previewSurface, setPreviewSurface] = createSignal<"browser" | "desktop">("browser");
  const [vncStatus, setVncStatus] = createSignal<VncConnectionState>("disconnected");
  const [vncScaleFit, setVncScaleFit] = createSignal(true);
  const [vncAttempt, setVncAttempt] = createSignal(0);
  let captureVncFrame: (() => Promise<void>) | undefined;
  const [vncCapture, setVncCapture] = createSignal<
    | {
        id: string;
        frame: Blob;
        context: { source: "preview"; attemptId: string; representation: "original" };
        page: string;
      }
    | undefined
  >(undefined);
  const previewVncURL = () => {
    if (!props.attemptID) return "";
    const protocol = location.protocol === "https:" ? "wss:" : "ws:";
    return `${protocol}//${location.host}/runtime/${encodeURIComponent(props.attemptID)}/desktop/vnc`;
  };
  const overlayActive = () =>
    previewSurface() === "browser" &&
    (frameState().kind !== "loaded" || Boolean(props.reconnecting));
  const [overlayMounted, setOverlayMounted] = createSignal(untrack(overlayActive));
  createEffect(overlayActive, (active) => {
    if (active) {
      setOverlayMounted(true);
      return;
    }
    const reducedMotion =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const timer = setTimeout(() => setOverlayMounted(false), reducedMotion ? 1 : 140);
    return () => clearTimeout(timer);
  });

  return (
    <div class="runtime-preview-shell flex flex-1 min-w-0 min-h-0 flex-col">
      <div
        class="runtime-preview-devbar flex h-[34px] min-h-[34px] flex-none items-center gap-1.5 border-b border-line-subtle bg-[color-mix(in_srgb,var(--material-chrome)_44%,transparent)] px-2"
        role="toolbar"
        aria-label={t("workspace.runtimePreviewNavAria")}
      >
        <Show
          when={previewSurface() === "desktop"}
          fallback={
            <>
              <div class="flex flex-none items-center gap-0.5">
                <button
                  type="button"
                  class="bare-icon inline-grid size-6 place-items-center rounded-xs border-0 bg-transparent p-0 text-ink-muted hover:bg-[color-mix(in_srgb,var(--color-ink)_8%,transparent)] hover:text-ink"
                  aria-label={t("common.back")}
                  title={t("common.back")}
                  onClick={() => navigatePreview("back")}
                >
                  <svg
                    viewBox="0 0 16 16"
                    class="size-3.5"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="1.6"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    aria-hidden="true"
                  >
                    <path d="M10 3.5 5.5 8 10 12.5" />
                  </svg>
                </button>
                <button
                  type="button"
                  class="bare-icon inline-grid size-6 place-items-center rounded-xs border-0 bg-transparent p-0 text-ink-muted hover:bg-[color-mix(in_srgb,var(--color-ink)_8%,transparent)] hover:text-ink"
                  aria-label={t("workspace.runtimeForward")}
                  title={t("workspace.runtimeForward")}
                  onClick={() => navigatePreview("forward")}
                >
                  <svg
                    viewBox="0 0 16 16"
                    class="size-3.5"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="1.6"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    aria-hidden="true"
                  >
                    <path d="M6 3.5 10.5 8 6 12.5" />
                  </svg>
                </button>
                <button
                  type="button"
                  class="bare-icon inline-grid size-6 place-items-center rounded-xs border-0 bg-transparent p-0 text-ink-muted hover:bg-[color-mix(in_srgb,var(--color-ink)_8%,transparent)] hover:text-ink [&_svg]:size-3.5"
                  aria-label={t("workspace.runtimeReloadPreview")}
                  title={t("workspace.runtimeReloadPreview")}
                  onClick={() => reload()}
                >
                  <Icon name="refresh" />
                </button>
              </div>

              <form class="flex min-w-0 flex-1 items-center" onSubmit={submitRoute}>
                <input
                  type="text"
                  class="h-6 min-h-0 w-full min-w-0 rounded-pill border border-line-subtle bg-[color-mix(in_srgb,var(--material-input)_78%,transparent)] px-2.5 py-0 font-mono text-[11.5px] text-ink shadow-none outline-none transition-[border-color,background-color] duration-150 focus:border-line-accent focus:bg-input"
                  aria-label={t("workspace.runtimePreviewPathAria")}
                  value={draftPath()}
                  onFocus={(event) => {
                    setEditingRoute(true);
                    event.currentTarget.select();
                  }}
                  onBlur={() => {
                    setEditingRoute(false);
                    setDraftPath(routePath());
                  }}
                  onInput={(event) => setDraftPath(event.currentTarget.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") {
                      setEditingRoute(false);
                      setDraftPath(routePath());
                      event.currentTarget.blur();
                    }
                  }}
                />
              </form>

              <Show when={unhealthyProcess() && props.onViewLogsInIDE}>
                <button
                  type="button"
                  class={`inline-flex h-6 min-h-0 flex-none items-center gap-1.5 rounded-pill border px-2 py-0 text-[11px] font-medium hover:opacity-90 ${
                    startingProcess()
                      ? "border-line-subtle bg-chrome text-ink-muted hover:text-ink"
                      : "border-line-danger bg-danger-soft text-danger"
                  }`}
                  onClick={() => props.onViewLogsInIDE?.(props.appChannel ?? "app")}
                  title={t("workspace.runtimeOpenIdeLogsTitle")}
                >
                  <span
                    class={`size-1.5 rounded-pill ${startingProcess() ? "bg-ink-faint" : "bg-danger"}`}
                    aria-hidden="true"
                  />
                  <span>
                    {startingProcess()
                      ? t("workspace.runtimeStartingShort")
                      : t("workspace.runtimeLogsShort")}
                  </span>
                </button>
              </Show>

              <fieldset
                class="m-0 flex flex-none items-center gap-0.5 rounded-pill border border-line-subtle bg-[color-mix(in_srgb,var(--material-chrome)_40%,transparent)] p-0.5"
                aria-label={t("workspace.runtimeViewportSizeAria")}
              >
                <button
                  type="button"
                  class={`inline-grid size-[22px] min-h-0 place-items-center rounded-pill border-0 p-0 transition-colors ${
                    viewport() === "desktop"
                      ? "bg-segment-active text-ink shadow-segment-active"
                      : "bg-transparent text-ink-muted hover:text-ink"
                  }`}
                  aria-label={t("workspace.runtimeViewportDesktopAria")}
                  aria-pressed={viewport() === "desktop" ? "true" : "false"}
                  title={t("workspace.runtimeViewportDesktopTitle")}
                  onClick={() => setViewport("desktop")}
                >
                  <svg
                    viewBox="0 0 16 16"
                    class="size-3.5"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="1.4"
                    aria-hidden="true"
                  >
                    <rect x="2" y="2.5" width="12" height="8.5" rx="1.2" />
                    <path d="M5.5 13.5h5M8 11v2.5" stroke-linecap="round" />
                  </svg>
                </button>
                <button
                  type="button"
                  class={`inline-grid size-[22px] min-h-0 place-items-center rounded-pill border-0 p-0 transition-colors ${
                    viewport() === "tablet"
                      ? "bg-segment-active text-ink shadow-segment-active"
                      : "bg-transparent text-ink-muted hover:text-ink"
                  }`}
                  aria-label={t("workspace.runtimeViewportTabletAria")}
                  aria-pressed={viewport() === "tablet" ? "true" : "false"}
                  title={t("workspace.runtimeViewportTabletTitle")}
                  onClick={() => setViewport("tablet")}
                >
                  <svg
                    viewBox="0 0 16 16"
                    class="size-3.5"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="1.4"
                    aria-hidden="true"
                  >
                    <rect x="3.2" y="2" width="9.6" height="12" rx="1.4" />
                    <circle cx="8" cy="11.8" r="0.6" fill="currentColor" stroke="none" />
                  </svg>
                </button>
                <button
                  type="button"
                  class={`inline-grid size-[22px] min-h-0 place-items-center rounded-pill border-0 p-0 transition-colors ${
                    viewport() === "mobile"
                      ? "bg-segment-active text-ink shadow-segment-active"
                      : "bg-transparent text-ink-muted hover:text-ink"
                  }`}
                  aria-label={t("workspace.runtimeViewportMobileAria")}
                  aria-pressed={viewport() === "mobile" ? "true" : "false"}
                  title={t("workspace.runtimeViewportMobileTitle")}
                  onClick={() => setViewport("mobile")}
                >
                  <svg
                    viewBox="0 0 16 16"
                    class="size-3.5"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="1.4"
                    aria-hidden="true"
                  >
                    <rect x="4.5" y="1.8" width="7" height="12.4" rx="1.4" />
                    <path d="M7.2 12h1.6" stroke-linecap="round" />
                  </svg>
                </button>
              </fieldset>
              <Show when={props.attemptID}>
                <button
                  type="button"
                  class="inline-flex h-6 min-h-0 flex-none items-center gap-1 rounded-pill border border-line-subtle bg-[color-mix(in_srgb,var(--material-chrome)_40%,transparent)] px-2 py-0 text-[11px] font-medium text-ink-muted hover:text-ink transition-colors cursor-pointer"
                  title={t("workspace.runtimeRemoteDesktopTitle")}
                  onClick={() => {
                    setVncCapture(undefined);
                    setPreviewSurface("desktop");
                  }}
                >
                  <span>{t("workspace.runtimeRemoteDesktop")}</span>
                </button>
              </Show>
            </>
          }
        >
          <button
            type="button"
            class="inline-flex h-6 min-h-0 flex-none items-center gap-1 rounded-pill border border-line-subtle bg-card px-2 py-0 text-[11px] font-medium text-ink hover:border-line-strong transition-colors cursor-pointer"
            title={t("workspace.runtimeRemoteDesktopTitle")}
            onClick={() => {
              setVncCapture(undefined);
              setPreviewSurface("browser");
            }}
          >
            <span>{t("workspace.runtimeRemoteDesktopActive")}</span>
          </button>
          <div class="flex min-w-0 flex-1 items-center gap-2 px-1 text-xs text-ink-muted">
            <span
              class={`inline-block size-2 rounded-full flex-none ${
                vncStatus() === "connected"
                  ? "bg-emerald-500"
                  : vncStatus() === "connecting"
                    ? "bg-amber-500 animate-pulse"
                    : "bg-ink-faint"
              }`}
              aria-hidden="true"
            />
            <span class="truncate">
              {vncStatus() === "connected"
                ? t("workspace.vncInteractiveConnected")
                : vncStatus() === "connecting"
                  ? t("workspace.vncConnecting")
                  : t("workspace.vncDisconnected")}
            </span>
          </div>
          <div class="flex flex-none items-center gap-1">
            <button
              type="button"
              class="inline-flex h-6 min-h-0 items-center px-2 py-0 rounded-pill border border-line-subtle bg-transparent text-[11px] font-medium text-ink-muted hover:text-ink cursor-pointer"
              aria-pressed={vncScaleFit() ? "true" : "false"}
              onClick={() => setVncScaleFit((prev) => !prev)}
            >
              {vncScaleFit() ? t("workspace.vncScaleFit") : t("workspace.vncScaleActual")}
            </button>
            <Show when={props.review}>
              <button
                type="button"
                class="inline-flex h-6 min-h-0 items-center gap-1 px-2 py-0 rounded-pill border border-line-subtle bg-transparent text-[11px] font-medium text-ink-muted hover:text-ink disabled:opacity-40 cursor-pointer [&>svg]:size-3 [&>svg]:fill-none [&>svg]:stroke-current [&>svg]:[stroke-width:1.6]"
                disabled={vncStatus() !== "connected"}
                onClick={() => void captureVncFrame?.()}
              >
                <Icon name="comment" />
                <span>{t("workspace.recordingComment")}</span>
              </button>
            </Show>
            <button
              type="button"
              class="inline-flex h-6 min-h-0 items-center px-2 py-0 rounded-pill border border-line-subtle bg-transparent text-[11px] font-medium text-ink-muted hover:text-ink cursor-pointer"
              onClick={() => setVncAttempt((n) => n + 1)}
            >
              {t("workspace.vncReconnect")}
            </button>
          </div>
        </Show>
      </div>

      <div
        class={`runtime-frame relative flex flex-1 min-w-0 min-h-0 justify-center overflow-auto ${
          previewSurface() === "browser" && viewport() !== "desktop"
            ? "p-3 bg-[color-mix(in_srgb,var(--material-panel)_35%,transparent)]"
            : ""
        }`}
        aria-busy={
          previewSurface() === "browser" && (frameState().kind === "loading" || props.reconnecting)
            ? "true"
            : "false"
        }
      >
        <Show when={previewSurface() === "desktop" && props.attemptID}>
          {(attemptID) => (
            <div class="relative flex-1 min-w-0 min-h-0 w-full h-full">
              <VncStage
                url={previewVncURL()}
                mode="preview"
                active={props.active !== false}
                hideToolbar
                scaleToFit={vncScaleFit()}
                connectAttempt={vncAttempt()}
                onStatusChange={setVncStatus}
                onRegisterCapture={(fn) => {
                  captureVncFrame = fn;
                }}
                canComment={Boolean(props.review)}
                onCaptureFrame={(frame) => {
                  setVncCapture({
                    id: crypto.randomUUID(),
                    frame,
                    context: {
                      source: "preview",
                      attemptId: attemptID(),
                      representation: "original",
                    },
                    page: `Remote Desktop · ${routePath()}`,
                  });
                }}
              />
              <Show when={props.review && vncCapture()}>
                {(capture) => (
                  <section
                    class="preview-comment-popover absolute end-4 bottom-4 z-20 w-80 max-w-[calc(100%-var(--space-6))] max-h-[calc(100%-5rem)] overflow-auto rounded-md bg-popover shadow-float"
                    aria-label={t("workspace.previewFeedbackAria")}
                  >
                    <ReviewPanel
                      projectID={props.review?.projectID}
                      changeID={props.review?.changeID ?? ""}
                      userID={props.review?.userID ?? ""}
                      canDevelop={props.review?.canDevelop ?? false}
                      capture={capture()}
                      active={props.active !== false}
                      compact
                      viewID={`${attemptID()}:desktop-vnc`}
                      onCaptureCleared={() => setVncCapture(undefined)}
                      onClose={() => setVncCapture(undefined)}
                    />
                  </section>
                )}
              </Show>
            </div>
          )}
        </Show>
        <iframe
          ref={frame}
          hidden={previewSurface() !== "browser"}
          class={`min-w-0 h-full min-h-0 border-0 bg-[var(--terminal-background)] [&[inert]]:invisible ${
            viewport() === "desktop"
              ? "w-full flex-1"
              : viewport() === "tablet"
                ? "w-[768px] max-w-full rounded-md border border-line-default shadow-card"
                : "w-[390px] max-w-full rounded-md border border-line-default shadow-card"
          }`}
          title={t("workspace.runtimeKabiroPreview")}
          data-runtime-attempt-id={props.attemptID}
          src={props.url}
          inert={frameState().kind !== "loaded" || props.reconnecting}
          aria-hidden={frameState().kind !== "loaded" || props.reconnecting ? "true" : undefined}
          onLoad={(event) => {
            // The initial same-origin blank document is not an attachment. A routed document
            // may be cross-origin; contentDocument is null there. Load proves document delivery,
            // not application health or readiness of an App's JavaScript.
            const document = event.currentTarget.contentDocument;
            if (document?.URL === "about:blank") return;
            // Access rejection returns Kabiro JSON rather than redirecting to the runtime.
            // Browsers still fire load for that HTTP error. Do not expose it as an attached Preview.
            const accessRejected =
              document?.contentType === "application/json" &&
              new URL(document.URL).pathname === "/api/runtime-access";
            const current = frameState();
            // A failed cross-origin document also fires load. Only the Preview
            // bridge can confirm attachment and suppress retries over human work.
            if (accessRejected) {
              setFrameState((previous) => ({
                kind: "failed",
                retryable: false,
                documentFailed: false,
                reloadGeneration: previous.reloadGeneration,
              }));
              return;
            }
            if (current.kind === "failed" && current.documentFailed) return;
            setFrameState((previous) => ({
              kind: "loaded",
              appStatus: previous.kind === "loaded" ? previous.appStatus : undefined,
              reloadGeneration: previous.reloadGeneration,
            }));
            usePreview(activePreviewID());
          }}
          onError={() => {
            setFrameState((previous) => ({
              kind: "failed",
              retryable: false,
              documentFailed: false,
              reloadGeneration: previous.reloadGeneration,
            }));
          }}
        />
        <Show
          when={
            previewSurface() === "browser" &&
            props.review &&
            props.attemptID &&
            frameState().kind === "loaded"
              ? { review: props.review, attemptID: props.attemptID }
              : undefined
          }
        >
          {(context) => (
            <PreviewReview
              projectID={context().review.projectID}
              changeID={context().review.changeID}
              attemptID={context().attemptID}
              userID={context().review.userID}
              canDevelop={context().review.canDevelop}
              active={props.active !== false}
              onOpenTicket={context().review.onOpenTicket}
              frame={() => frame}
              runtimeOrigin={appRuntimeOrigin(
                location.origin,
                context().attemptID,
                props.appChannel ?? "app",
              )}
            />
          )}
        </Show>
        <Show
          when={
            frameState().kind === "loaded" ? appResponseNotice(appStatus(), props.app) : undefined
          }
        >
          {(notice) => (
            <div
              class="runtime-app-notice absolute end-3 bottom-3 flex items-center gap-2.5 px-3 py-2 rounded-xs bg-document-popover text-ink-muted text-sm max-w-[calc(100%-var(--space-6))]"
              role="status"
            >
              <span>{notice()}</span>
              <Show when={props.onViewLogsInIDE}>
                <button
                  type="button"
                  class="quiet-button flex-none text-xs"
                  onClick={() => props.onViewLogsInIDE?.(props.appChannel ?? "app")}
                >
                  {t("workspace.runtimeViewLogs")}
                </button>
              </Show>
            </div>
          )}
        </Show>
        <Show when={overlayMounted()}>
          <div
            class="runtime-frame-state empty-workspace absolute inset-0 bg-document-popover text-ink-muted p-6"
            data-settled={!overlayActive() ? "true" : undefined}
            aria-hidden={!overlayActive() ? "true" : undefined}
            role="status"
            aria-label={t("workspace.runtimePreviewConnectionAria")}
          >
            <Show when={!props.reconnecting} fallback={<p>{t("workspace.runtimeReconnecting")}</p>}>
              <p>
                {frameState().kind === "failed" &&
                isRetryable() &&
                !appProcessCause(props.app?.process)
                  ? t("workspace.runtimePreviewUnreachable")
                  : status().headline}
              </p>
              <Show when={status().cause}>{(cause) => <p role="note">{cause()}</p>}</Show>
              <Show
                when={frameState().kind === "failed" || isDelayed() ? status().detail : undefined}
              >
                {(detail) => <p>{detail()}</p>}
              </Show>
              <Show when={waited() >= 5_000}>
                <p aria-live="off">
                  {frameState().kind === "failed"
                    ? t("workspace.runtimeTryingFor", { elapsed: waitLabel(waited()) })
                    : t("workspace.runtimeWaitingFor", { elapsed: waitLabel(waited()) })}
                </p>
              </Show>
            </Show>
            <Show
              when={
                !props.reconnecting &&
                (frameState().kind === "failed" || isDelayed()) &&
                (!restoreUnknown() || props.onViewLogsInIDE)
              }
            >
              <div class="flex flex-wrap items-center gap-2">
                <Show when={!restoreUnknown()}>
                  <button
                    type="button"
                    class={frameState().kind === "failed" ? "primary-button" : "quiet-button"}
                    onClick={() => reload()}
                  >
                    {t("workspace.runtimeReloadView")}
                  </button>
                </Show>
                <Show when={props.onViewLogsInIDE}>
                  <button
                    type="button"
                    class="quiet-button"
                    onClick={() => props.onViewLogsInIDE?.(props.appChannel ?? "app")}
                  >
                    {t("workspace.runtimeViewLogsInIde")}
                  </button>
                </Show>
              </div>
            </Show>
          </div>
        </Show>
      </div>
    </div>
  );
}
