import { createEffect, createSignal, For, lazy, Show, untrack } from "solid-js";
import { t } from "../../app/i18n/client";
import { createChangeEffect } from "../../app/realtime/reads";
import { PaneBoundary } from "../../app/ui/feedback";
import { Icon } from "../../app/ui/icon";
import { Input } from "../../app/ui/input";
import { createWaitElapsed, waitLabel } from "../../app/ui/wait-elapsed";
import { appRuntimeOrigin } from "../../shared/runtime-origins";
import { ReviewPanel } from "../review/panel";
import { PreviewReview } from "../review/preview";
import type { VncConnectionState } from "../review/vnc-stage";
import type { AppPreview, RuntimeAttempt } from "./contracts";
import { appProcessCause, appResponseNotice, previewStatus } from "./runtime-workspace-state";

const VncStage = lazy(() => import("../review/vnc-stage").then((m) => ({ default: m.VncStage })));

export interface RuntimeReviewContext {
  projectID?: string | undefined;
  changeID: string;
  userID: string;
  canDevelop: boolean;
  onOpenTicket?: (() => void) | undefined;
}

type PreviewViewport = "desktop" | "tablet" | "mobile";
type FrameState =
  | {
      kind: "loading";
      delayed: boolean;
      reloadGeneration: number;
      coldBootRetry?: number | undefined;
      documentFailed?: boolean | undefined;
    }
  | { kind: "loaded"; appStatus?: number | undefined; reloadGeneration: number }
  | { kind: "failed"; retryable: boolean; documentFailed: boolean; reloadGeneration: number };

export function shouldKeepCalmColdBootLoading(input: {
  hasLoadedOnce: boolean;
  retryable: boolean;
  autoFrameRetries: number;
  process?: AppPreview["process"] | undefined;
}): boolean {
  return (
    !input.hasLoadedOnce &&
    input.retryable &&
    input.autoFrameRetries < 3 &&
    !appProcessCause(input.process)
  );
}

export function isPreviewAppReady(input: {
  app?: (Pick<AppPreview, "state" | "process"> & { ready?: boolean | undefined }) | undefined;
  attempt?: Partial<Pick<RuntimeAttempt, "appReadyAt">> | undefined;
  appChannel?: string | undefined;
}): boolean {
  const channel = input.appChannel ?? "app";
  return Boolean(
    input.app?.ready === true ||
      input.app?.process?.state === "running" ||
      input.attempt?.appReadyAt?.[channel],
  );
}

export function shouldInstantReloadOnAppReady(input: {
  ready: boolean;
  previouslyReady: boolean | undefined;
  active: boolean;
  reconnecting: boolean;
  hasLoadedOnce: boolean;
  frameKind: FrameState["kind"];
  retryable: boolean;
}): boolean {
  if (!input.ready || input.previouslyReady !== false || !input.active || input.reconnecting)
    return false;
  if (input.frameKind === "loaded" && input.hasLoadedOnce) return false;
  return !input.hasLoadedOnce || input.retryable || input.frameKind === "failed";
}
type VncCapturePayload = {
  id: string;
  frame: Blob;
  context: { source: "preview"; attemptId: string; representation: "original" };
  page: string;
};

const VIEWPORT_FRAME_CLASS: Record<PreviewViewport, string> = {
  desktop: "w-full flex-1",
  tablet: "w-[768px] max-w-full rounded-md border border-line-default shadow-card",
  mobile: "w-[390px] max-w-full rounded-md border border-line-default shadow-card",
};

const VNC_STATUS_DOT: Record<VncConnectionState, string> = {
  connected: "bg-emerald-500",
  connecting: "bg-amber-500 animate-pulse",
  disconnected: "bg-ink-faint",
  failed: "bg-ink-faint",
};

const VNC_STATUS_KEY = {
  connected: "workspace.vncInteractiveConnected",
  connecting: "workspace.vncConnecting",
  disconnected: "workspace.vncDisconnected",
  failed: "workspace.vncDisconnected",
} as const satisfies Record<VncConnectionState, Parameters<typeof t>[0]>;

const VIEWPORT_OPTIONS = [
  {
    id: "desktop" as const,
    aria: "workspace.runtimeViewportDesktopAria" as const,
    title: "workspace.runtimeViewportDesktopTitle" as const,
  },
  {
    id: "tablet" as const,
    aria: "workspace.runtimeViewportTabletAria" as const,
    title: "workspace.runtimeViewportTabletTitle" as const,
  },
  {
    id: "mobile" as const,
    aria: "workspace.runtimeViewportMobileAria" as const,
    title: "workspace.runtimeViewportMobileTitle" as const,
  },
];

function ViewportIcon(props: { id: PreviewViewport }) {
  return (
    <svg
      viewBox="0 0 16 16"
      class="size-3.5"
      fill="none"
      stroke="currentColor"
      stroke-width="1.4"
      aria-hidden="true"
    >
      <Show when={props.id === "desktop"}>
        <rect x="2" y="2.5" width="12" height="8.5" rx="1.2" />
        <path d="M5.5 13.5h5M8 11v2.5" stroke-linecap="round" />
      </Show>
      <Show when={props.id === "tablet"}>
        <rect x="3.2" y="2" width="9.6" height="12" rx="1.4" />
        <circle cx="8" cy="11.8" r="0.6" fill="currentColor" stroke="none" />
      </Show>
      <Show when={props.id === "mobile"}>
        <rect x="4.5" y="1.8" width="7" height="12.4" rx="1.4" />
        <path d="M7.2 12h1.6" stroke-linecap="round" />
      </Show>
    </svg>
  );
}

function parsePreviewBridgeMessage(
  event: MessageEvent,
  origin: string,
  frameWindow: Window | null | undefined,
) {
  if (
    event.origin !== origin ||
    event.source !== frameWindow ||
    !event.data ||
    typeof event.data !== "object"
  )
    return undefined;
  const data = event.data as Record<string, unknown>;
  if (
    data["type"] === "kabiro-preview-location" &&
    typeof data["path"] === "string" &&
    data["path"].startsWith("/")
  )
    return { kind: "location" as const, path: data["path"] };
  if (data["type"] === "kabiro-preview-document-failed")
    return { kind: "failed" as const, retryable: data["retryable"] === true };
  if (data["type"] === "kabiro-preview-document-ready")
    return {
      kind: "ready" as const,
      status: typeof data["status"] === "number" ? data["status"] : undefined,
    };
  return undefined;
}

function buildPreviewVncURL(attemptID: string) {
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${location.host}/runtime/${encodeURIComponent(attemptID)}/desktop/vnc`;
}

function RuntimeFrameStatusOverlay(props: {
  frameState: FrameState;
  attempt?: Pick<RuntimeAttempt, "state" | "failure" | "computeWait"> | undefined;
  app?: AppPreview | undefined;
  appStatus: number | undefined;
  waited: number;
  reconnecting: boolean;
  restoreUnknown: boolean;
  overlayMounted: boolean;
  overlayActive: boolean;
  appChannel?: string | undefined;
  onReload: () => void;
  onViewLogsInIDE?: ((process?: string) => void) | undefined;
}) {
  const isDelayed = () => props.frameState.kind === "loading" && props.frameState.delayed;
  const isRetryable = () => props.frameState.kind === "failed" && props.frameState.retryable;
  const status = () =>
    previewStatus({
      attempt: props.attempt,
      app: props.app,
      waited: isDelayed() ? Math.max(props.waited, 30_000) : Math.min(props.waited, 29_999),
      phase: props.frameState.kind === "failed" ? "failed" : "loading",
      unreachable: isRetryable(),
    });

  return (
    <>
      <Show
        when={
          props.frameState.kind === "loaded"
            ? appResponseNotice(props.appStatus, props.app)
            : undefined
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
      <Show when={props.overlayMounted}>
        <div
          class="runtime-frame-state empty-workspace absolute inset-0 bg-document-popover text-ink-muted p-6"
          data-settled={!props.overlayActive ? "true" : undefined}
          aria-hidden={!props.overlayActive ? "true" : undefined}
          role="status"
          aria-label={t("workspace.runtimePreviewConnectionAria")}
        >
          <Show when={!props.reconnecting} fallback={<p>{t("workspace.runtimeReconnecting")}</p>}>
            <p>
              {props.frameState.kind === "failed" &&
              isRetryable() &&
              !appProcessCause(props.app?.process)
                ? t("workspace.runtimePreviewUnreachable")
                : status().headline}
            </p>
            <Show when={status().cause}>{(cause) => <p role="note">{cause()}</p>}</Show>
            <Show
              when={props.frameState.kind === "failed" || isDelayed() ? status().detail : undefined}
            >
              {(detail) => <p>{detail()}</p>}
            </Show>
            <Show when={props.waited >= 5_000}>
              <p aria-live="off">
                {props.frameState.kind === "failed"
                  ? t("workspace.runtimeTryingFor", { elapsed: waitLabel(props.waited) })
                  : t("workspace.runtimeWaitingFor", { elapsed: waitLabel(props.waited) })}
              </p>
            </Show>
          </Show>
          <Show
            when={
              !props.reconnecting &&
              (props.frameState.kind === "failed" || isDelayed()) &&
              (!props.restoreUnknown || props.onViewLogsInIDE)
            }
          >
            <div class="flex flex-wrap items-center gap-2">
              <Show when={!props.restoreUnknown}>
                <button
                  type="button"
                  class={props.frameState.kind === "failed" ? "primary-button" : "quiet-button"}
                  onClick={props.onReload}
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
    </>
  );
}

export function AttachedRuntimeFrame(props: {
  title: string;
  attemptID: string | undefined;
  appChannel?: string | undefined;
  attempt?:
    | (Pick<RuntimeAttempt, "state" | "failure" | "computeWait"> &
        Partial<Pick<RuntimeAttempt, "appReadyAt">>)
    | undefined;
  app?: (AppPreview & { ready?: boolean | undefined }) | undefined;
  url: string;
  reconnecting?: boolean;
  active?: boolean | undefined;
  review?: RuntimeReviewContext | undefined;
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
  const [viewport, setViewport] = createSignal<PreviewViewport>("desktop");
  const [previewSurface, setPreviewSurface] = createSignal<"browser" | "desktop">("browser");
  const [vncStatus, setVncStatus] = createSignal<VncConnectionState>("disconnected");
  const [vncAttempt, setVncAttempt] = createSignal(0);
  const [vncCapture, setVncCapture] = createSignal<VncCapturePayload | undefined>(undefined);

  let attached = false;
  let retryDelay = 1000;
  let autoFrameRetries = 0;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let frame: HTMLIFrameElement | undefined;
  let captureVncFrame: (() => Promise<void>) | undefined;

  function clearPendingRetryTimer() {
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
  }

  const isRetryable = () => {
    const current = frameState();
    return (
      (current.kind === "failed" && current.retryable) ||
      (current.kind === "loading" && Boolean(current.coldBootRetry))
    );
  };
  const coldBootRetryNonce = () => {
    const current = frameState();
    return current.kind === "loading" ? (current.coldBootRetry ?? 0) : 0;
  };
  const appStatus = () => {
    const current = frameState();
    return current.kind === "loaded" ? current.appStatus : undefined;
  };
  const waited = createWaitElapsed(() => {
    const current = frameState();
    return current.kind === "loaded" ? undefined : `${props.url}:${current.reloadGeneration}`;
  });
  const activePreviewID = () => (props.active !== false ? props.attemptID : undefined);
  const processState = () => props.app?.process?.state;
  const startingProcess = () => processState() === "starting";
  const unhealthyProcess = () =>
    processState() === "failed" || processState() === "stopped" || startingProcess();
  const restoreUnknown = () =>
    props.attempt?.state === "resuming" && Boolean(props.attempt?.failure);
  const [hasLoadedOnce, setHasLoadedOnce] = createSignal(false);
  const overlayActive = () =>
    previewSurface() === "browser" &&
    (Boolean(props.reconnecting) ||
      frameState().kind === "failed" ||
      (frameState().kind === "loading" && !hasLoadedOnce()));
  const [overlayMounted, setOverlayMounted] = createSignal(untrack(overlayActive));

  const postToFrame = (message: Record<string, unknown>, attemptID = props.attemptID) => {
    if (!attemptID) return;
    frame?.contentWindow?.postMessage(
      message,
      appRuntimeOrigin(location.origin, attemptID, props.appChannel ?? "app"),
    );
  };
  const notifyUse = (attemptID = activePreviewID()) =>
    postToFrame({ type: "kabiro-runtime-use" }, attemptID);
  const navigateFrame = (action: "back" | "forward" | "reload" | "goto", path?: string) =>
    postToFrame({ type: "kabiro-preview-navigate", action, ...(path ? { path } : {}) });

  function reload(resetBackoff = true) {
    clearPendingRetryTimer();
    if (!frame) return;
    if (resetBackoff) {
      attached = false;
      retryDelay = 2000;
      autoFrameRetries = 0;
    }
    setFrameState((previous) => ({
      kind: "loading",
      delayed: false,
      reloadGeneration: resetBackoff ? previous.reloadGeneration + 1 : previous.reloadGeneration,
    }));
    frame.src = props.url;
  }

  function submitRoute(event: SubmitEvent) {
    event.preventDefault();
    const raw = draftPath().trim();
    const normalized = raw.startsWith("/") ? raw : `/${raw}`;
    if (normalized.startsWith("//")) return;
    setEditingRoute(false);
    setRoutePath(normalized);
    setDraftPath(normalized);
    navigateFrame("goto", normalized);
  }

  function handleFrameLoad() {
    if (!props.url || props.url === "about:blank") return;
    const current = frameState();
    if (
      (current.kind === "failed" && current.documentFailed) ||
      (current.kind === "loading" && current.documentFailed)
    )
      return;
    setHasLoadedOnce(true);
    setFrameState({
      kind: "loaded",
      appStatus: current.kind === "loaded" ? current.appStatus : undefined,
      reloadGeneration: current.reloadGeneration,
    });
    notifyUse();
  }

  createEffect(activePreviewID, notifyUse);
  createChangeEffect(
    () => props.url,
    () => {
      attached = false;
      retryDelay = 2000;
      autoFrameRetries = 0;
      setHasLoadedOnce(false);
      setRoutePath("/");
      setDraftPath("/");
      setEditingRoute(false);
      setFrameState((previous) => ({
        kind: "loading",
        delayed: false,
        reloadGeneration: previous.reloadGeneration,
      }));
    },
    { defer: true },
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
      const timer = setTimeout(
        () =>
          setFrameState((previous) =>
            previous.kind === "loading" ? { ...previous, delayed: true } : previous,
          ),
        35_000,
      );
      return () => clearTimeout(timer);
    },
  );
  const appReady = () =>
    isPreviewAppReady({
      app: props.app,
      attempt: props.attempt,
      appChannel: props.appChannel,
    });
  createChangeEffect(
    () => ({
      url: props.url,
      ready: appReady(),
      active: props.active !== false,
      reconnecting: Boolean(props.reconnecting),
    }),
    (current, previous) => {
      const previouslyReady =
        previous?.url === current.url
          ? previous.ready && previous.active && !previous.reconnecting
          : undefined;
      if (
        shouldInstantReloadOnAppReady({
          ready: current.ready,
          previouslyReady,
          active: current.active,
          reconnecting: current.reconnecting,
          hasLoadedOnce: untrack(hasLoadedOnce),
          frameKind: untrack(frameState).kind,
          retryable: untrack(isRetryable),
        })
      ) {
        clearPendingRetryTimer();
        retryDelay = 2000;
        autoFrameRetries = 0;
        reload(false);
      }
    },
  );
  createEffect(
    () => props.attempt?.state,
    (attemptState, previousState) => {
      if (
        previousState !== "ready" &&
        attemptState === "ready" &&
        props.active !== false &&
        untrack(isRetryable)
      ) {
        autoFrameRetries = 0;
        reload(false);
      }
    },
  );
  createChangeEffect(
    () => ({
      retryable: isRetryable(),
      retryNonce: coldBootRetryNonce(),
      active: props.active !== false,
      reconnecting: props.reconnecting,
    }),
    (current) => {
      clearPendingRetryTimer();
      // Bound auto-retries to genuine connection-refused errors without flooding slow dev SSR builds.
      if (!current.retryable || !current.active || current.reconnecting || autoFrameRetries >= 5)
        return;
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        autoFrameRetries++;
        retryDelay = Math.min(retryDelay * 2, 10_000);
        reload(false);
      }, retryDelay);
      return clearPendingRetryTimer;
    },
  );
  createChangeEffect(
    () => ({ attemptID: props.attemptID, appChannel: props.appChannel }),
    (current) => {
      if (!current.attemptID) return;
      const origin = appRuntimeOrigin(
        location.origin,
        current.attemptID,
        current.appChannel ?? "app",
      );
      const onMessage = (event: MessageEvent) => {
        const parsed = parsePreviewBridgeMessage(event, origin, frame?.contentWindow);
        if (!parsed) return;
        if (parsed.kind === "location") {
          setRoutePath(parsed.path);
          if (!untrack(editingRoute)) setDraftPath(parsed.path);
          return;
        }
        if (parsed.kind === "failed") {
          const retryable = !attached && parsed.retryable;
          if (
            shouldKeepCalmColdBootLoading({
              hasLoadedOnce: untrack(hasLoadedOnce),
              retryable,
              autoFrameRetries,
              process: props.app?.process,
            })
          ) {
            setFrameState((previous) => ({
              kind: "loading",
              delayed: previous.kind === "loading" ? previous.delayed : false,
              reloadGeneration: previous.reloadGeneration,
              coldBootRetry: (previous.kind === "loading" ? (previous.coldBootRetry ?? 0) : 0) + 1,
              documentFailed: true,
            }));
            return;
          }
          setFrameState((previous) => ({
            kind: "failed",
            retryable,
            documentFailed: true,
            reloadGeneration: previous.reloadGeneration,
          }));
          return;
        }
        attached = true;
        setHasLoadedOnce(true);
        setFrameState((previous) => ({
          kind: "loaded",
          appStatus: parsed.status,
          reloadGeneration: previous.reloadGeneration,
        }));
        notifyUse();
      };
      window.addEventListener("message", onMessage);
      return () => window.removeEventListener("message", onMessage);
    },
  );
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

  const resetRouteDraft = () => {
    setEditingRoute(false);
    setDraftPath(routePath());
  };
  const switchSurface = (surface: "browser" | "desktop") => {
    setVncCapture(undefined);
    setPreviewSurface(surface);
  };
  const navBtnClass =
    "bare-icon inline-grid size-6 place-items-center rounded-xs border-0 bg-transparent p-0 text-ink-muted hover:bg-[color-mix(in_srgb,var(--color-ink)_8%,transparent)] hover:text-ink";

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
                  class={navBtnClass}
                  aria-label={t("common.back")}
                  title={t("common.back")}
                  onClick={() => navigateFrame("back")}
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
                  class={navBtnClass}
                  aria-label={t("workspace.runtimeForward")}
                  title={t("workspace.runtimeForward")}
                  onClick={() => navigateFrame("forward")}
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
                  class={`${navBtnClass} [&_svg]:size-3.5`}
                  aria-label={t("workspace.runtimeReloadPreview")}
                  title={t("workspace.runtimeReloadPreview")}
                  onClick={() => reload()}
                >
                  <Icon name="refresh" />
                </button>
              </div>
              <form class="flex min-w-0 flex-1 items-center" onSubmit={submitRoute}>
                <Input
                  type="text"
                  class="h-6 min-h-0 w-full min-w-0 rounded-pill border border-line-subtle bg-[color-mix(in_srgb,var(--material-input)_78%,transparent)] px-2.5 py-0 font-mono text-[11.5px] text-ink shadow-none outline-none transition-[border-color,background-color] duration-150 focus:border-line-accent focus:bg-input"
                  aria-label={t("workspace.runtimePreviewPathAria")}
                  value={draftPath()}
                  onFocus={(event) => {
                    setEditingRoute(true);
                    event.currentTarget.select();
                  }}
                  onBlur={resetRouteDraft}
                  onValueChange={setDraftPath}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") {
                      resetRouteDraft();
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
                <For each={VIEWPORT_OPTIONS}>
                  {(option) => (
                    <button
                      type="button"
                      class={`inline-grid size-[22px] min-h-0 place-items-center rounded-pill border-0 p-0 transition-colors ${
                        viewport() === option.id
                          ? "bg-segment-active text-ink shadow-segment-active"
                          : "bg-transparent text-ink-muted hover:text-ink"
                      }`}
                      aria-label={t(option.aria)}
                      aria-pressed={viewport() === option.id ? "true" : "false"}
                      title={t(option.title)}
                      onClick={() => setViewport(option.id)}
                    >
                      <ViewportIcon id={option.id} />
                    </button>
                  )}
                </For>
              </fieldset>
              <Show when={props.attemptID}>
                <button
                  type="button"
                  class="inline-flex h-6 min-h-0 flex-none items-center gap-1 rounded-pill border border-line-subtle bg-[color-mix(in_srgb,var(--material-chrome)_40%,transparent)] px-2 py-0 text-[11px] font-medium text-ink-muted hover:text-ink transition-colors cursor-pointer"
                  title={t("workspace.runtimeRemoteDesktopTitle")}
                  onClick={() => switchSurface("desktop")}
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
            onClick={() => switchSurface("browser")}
          >
            <span>{t("workspace.runtimeRemoteDesktopActive")}</span>
          </button>
          <div class="flex min-w-0 flex-1 items-center gap-2 px-1 text-xs text-ink-muted">
            <span
              class={`inline-block size-2 rounded-full flex-none ${VNC_STATUS_DOT[vncStatus()]}`}
              aria-hidden="true"
            />
            <span class="truncate">{t(VNC_STATUS_KEY[vncStatus()])}</span>
          </div>
          <div class="flex flex-none items-center gap-1.5">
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
            <Show when={vncStatus() === "disconnected" || vncStatus() === "failed"}>
              <button
                type="button"
                class="inline-flex h-6 min-h-0 items-center px-2 py-0 rounded-pill border border-line-subtle bg-transparent text-[11px] font-medium text-ink-muted hover:text-ink cursor-pointer"
                onClick={() => setVncAttempt((n) => n + 1)}
              >
                {t("workspace.vncReconnect")}
              </button>
            </Show>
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
        <Show
          when={
            previewSurface() === "browser" &&
            (frameState().kind === "loading" || Boolean(props.reconnecting))
          }
        >
          <div
            class="pointer-events-none absolute inset-x-0 top-0 z-20 h-0.5 overflow-hidden bg-[color-mix(in_srgb,var(--color-river-deep)_18%,transparent)]"
            aria-hidden="true"
          >
            <div class="h-full w-1/3 animate-pulse rounded-pill bg-river-deep" />
          </div>
        </Show>
        <Show when={previewSurface() === "desktop" && props.attemptID}>
          {(attemptID) => (
            <div class="relative flex-1 min-w-0 min-h-0 w-full h-full">
              <PaneBoundary>
                <VncStage
                  url={buildPreviewVncURL(attemptID())}
                  active={props.active !== false}
                  connectAttempt={vncAttempt()}
                  onStatusChange={setVncStatus}
                  onRegisterCapture={(fn) => {
                    captureVncFrame = fn;
                  }}
                  onCaptureFrame={(captured) => {
                    setVncCapture({
                      id: crypto.randomUUID(),
                      frame: captured,
                      context: {
                        source: "preview",
                        attemptId: attemptID(),
                        representation: "original",
                      },
                      page: `Remote Desktop · ${routePath()}`,
                    });
                  }}
                />
              </PaneBoundary>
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
          ref={(element) => {
            frame = element;
          }}
          hidden={previewSurface() !== "browser"}
          class={`min-w-0 h-full min-h-0 border-0 bg-[var(--terminal-background)] [&[inert]]:invisible ${VIEWPORT_FRAME_CLASS[viewport()]}`}
          title={t("workspace.runtimeKabiroPreview")}
          data-runtime-attempt-id={props.attemptID}
          src={props.url}
          inert={
            frameState().kind === "failed" ||
            (!hasLoadedOnce() && frameState().kind !== "loaded") ||
            props.reconnecting
          }
          aria-hidden={
            frameState().kind === "failed" ||
            (!hasLoadedOnce() && frameState().kind !== "loaded") ||
            props.reconnecting
              ? "true"
              : undefined
          }
          onLoad={handleFrameLoad}
          onError={() =>
            setFrameState((previous) => ({
              kind: "failed",
              retryable: false,
              documentFailed: false,
              reloadGeneration: previous.reloadGeneration,
            }))
          }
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
        <RuntimeFrameStatusOverlay
          frameState={frameState()}
          attempt={props.attempt}
          app={props.app}
          appStatus={appStatus()}
          waited={waited()}
          reconnecting={Boolean(props.reconnecting)}
          restoreUnknown={restoreUnknown()}
          overlayMounted={overlayMounted()}
          overlayActive={overlayActive()}
          appChannel={props.appChannel}
          onReload={() => reload()}
          onViewLogsInIDE={props.onViewLogsInIDE}
        />
      </div>
    </div>
  );
}
