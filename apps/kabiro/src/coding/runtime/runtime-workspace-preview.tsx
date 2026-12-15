import { createMemo, createSignal, For, Loading, lazy, onSettled, Show, untrack } from "solid-js";
import { type TranslationKey, t } from "../../app/i18n/client";
import { createChangeEffect } from "../../app/realtime/reads";
import { createSettledMount } from "../../app/ui/client";
import { PaneBoundary } from "../../app/ui/feedback";
import { Icon, type IconName } from "../../app/ui/icon";
import { Input } from "../../app/ui/input";
import { createWaitElapsed, waitLabel } from "../../app/ui/wait-elapsed";
import { appRuntimeOrigin } from "../../shared/runtime-origins";
import type { VncConnectionState } from "../review/vnc-stage";
import type { AppPreview, RuntimeAttempt } from "./contracts";
import {
  appProcessCause,
  appResponseNotice,
  buildPreviewVncURL,
  createAutoRetry,
  isFailedRuntimeAccessFrame,
  parsePreviewBridgeMessage,
  previewStatus,
} from "./runtime-workspace-state";

const ReviewPanel = lazy(() => import("../review/panel").then((m) => ({ default: m.ReviewPanel })));
const PreviewReview = lazy(() =>
  import("../review/preview").then((m) => ({ default: m.PreviewReview })),
);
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
      reloadGeneration: number;
      coldBootRetry?: number | undefined;
      documentFailed?: boolean | undefined;
    }
  | { kind: "loaded"; appStatus?: number | undefined; reloadGeneration: number }
  | { kind: "failed"; retryable: boolean; documentFailed: boolean; reloadGeneration: number };

type VncCapturePayload = {
  id: string;
  frame: Blob;
  context: { source: "preview"; attemptId: string; representation: "original" };
  page: string;
};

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

function isolatedPreviewURL(accessURL: string, previewOrigin: string, routePath: string): string {
  const safeRoute = routePath.startsWith("/") && !routePath.startsWith("//") ? routePath : "/";
  if (safeRoute !== "/") return `${previewOrigin}${safeRoute}`;
  try {
    const parsed = new URL(accessURL, "http://kabiro.local");
    const rawPath = parsed.searchParams.get("path") ?? "";
    const stripped = rawPath.replace(
      /^\/runtime\/[0-9a-f-]+\/(?:app|preview\/app(?:-[a-z][a-z0-9-]{0,26})?)/,
      "",
    );
    if (stripped.startsWith("/") && !stripped.startsWith("//")) {
      return `${previewOrigin}${stripped}`;
    }
  } catch {
    // Fall back to the isolated preview origin root.
  }
  return `${previewOrigin}/`;
}

export function resolvePreviewReloadTarget(input: {
  accessURL: string;
  previewOrigin: string;
  routePath: string;
  attached: boolean;
  originRedeemed: boolean;
  forceReauth?: boolean;
}): { kind: "post-reload" } | { kind: "navigate"; url: string } {
  if (!input.forceReauth && input.previewOrigin) {
    if (input.attached) return { kind: "post-reload" };
    if (input.originRedeemed) {
      return {
        kind: "navigate",
        url: isolatedPreviewURL(input.accessURL, input.previewOrigin, input.routePath),
      };
    }
  }
  return { kind: "navigate", url: input.accessURL };
}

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

const VNC_STATUS_KEY: Record<VncConnectionState, TranslationKey> = {
  connected: "workspace.vncInteractiveConnected",
  connecting: "workspace.vncConnecting",
  disconnected: "workspace.vncDisconnected",
  failed: "workspace.vncDisconnected",
};

const VIEWPORT_OPTIONS: readonly {
  readonly id: PreviewViewport;
  readonly icon: IconName;
  readonly aria: TranslationKey;
  readonly title: TranslationKey;
}[] = [
  {
    id: "desktop",
    icon: "monitor",
    aria: "workspace.runtimeViewportDesktopAria",
    title: "workspace.runtimeViewportDesktopTitle",
  },
  {
    id: "tablet",
    icon: "tablet",
    aria: "workspace.runtimeViewportTabletAria",
    title: "workspace.runtimeViewportTabletTitle",
  },
  {
    id: "mobile",
    icon: "smartphone",
    aria: "workspace.runtimeViewportMobileAria",
    title: "workspace.runtimeViewportMobileTitle",
  },
];

const NAV_BTN_CLASS =
  "bare-icon inline-grid size-6 place-items-center rounded-xs border-0 bg-transparent p-0 text-ink-muted hover:bg-[color-mix(in_srgb,var(--color-ink)_8%,transparent)] hover:text-ink [&_svg]:size-3.5";
const TOOLBAR_PILL_BASE =
  "inline-flex h-6 min-h-0 flex-none items-center gap-1 rounded-pill border border-line-subtle px-2 py-0 text-[11px] font-medium transition-colors cursor-pointer";

function RuntimeFrameStatusOverlay(props: {
  frameState: FrameState;
  attempt?: Pick<RuntimeAttempt, "state" | "failure" | "computeWait"> | undefined;
  app?: AppPreview | undefined;
  appStatus: number | undefined;
  waited: number;
  reconnecting: boolean;
  overlayMounted: boolean;
  overlayActive: boolean;
  appChannel?: string | undefined;
  onReload: () => void;
  onViewLogsInIDE?: ((process?: string) => void) | undefined;
}) {
  const isDelayed = () => props.frameState.kind === "loading" && props.waited >= 35_000;
  const isFailed = () => props.frameState.kind === "failed";
  const isRetryable = () => props.frameState.kind === "failed" && props.frameState.retryable;
  const status = () =>
    previewStatus({
      attempt: props.attempt,
      app: props.app,
      waited: isDelayed() ? Math.max(props.waited, 30_000) : Math.min(props.waited, 29_999),
      phase: isFailed() ? "failed" : "loading",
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
              {isRetryable() && !appProcessCause(props.app?.process)
                ? t("workspace.runtimePreviewUnreachable")
                : status().headline}
            </p>
            <Show when={status().cause}>{(cause) => <p role="note">{cause()}</p>}</Show>
            <Show when={isFailed() || isDelayed() ? status().detail : undefined}>
              {(detail) => <p>{detail()}</p>}
            </Show>
            <Show when={props.waited >= 5_000}>
              <p aria-live="off">
                {t(isFailed() ? "workspace.runtimeTryingFor" : "workspace.runtimeWaitingFor", {
                  elapsed: waitLabel(props.waited),
                })}
              </p>
            </Show>
          </Show>
          <Show when={!props.reconnecting && (isFailed() || isDelayed())}>
            <div class="flex flex-wrap items-center gap-2">
              <button
                type="button"
                class={isFailed() ? "primary-button" : "quiet-button"}
                onClick={props.onReload}
              >
                {t("workspace.runtimeReloadView")}
              </button>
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
  const [frameState, setFrameState] = createSignal<FrameState>((prev) => {
    props.url;
    return {
      kind: "loading",
      reloadGeneration: prev?.reloadGeneration ?? 0,
    };
  });
  const [routePath, setRoutePath] = createSignal(() => {
    props.url;
    return "/";
  });
  const [draftPath, setDraftPath] = createSignal(() => {
    props.url;
    return "/";
  });
  const [editingRoute, setEditingRoute] = createSignal(() => {
    props.url;
    return false;
  });
  const [viewport, setViewport] = createSignal<PreviewViewport>("desktop");
  const [previewSurface, setPreviewSurface] = createSignal<"browser" | "desktop">("browser");
  const [vncStatus, setVncStatus] = createSignal<VncConnectionState>("disconnected");
  const [vncAttempt, setVncAttempt] = createSignal(0);
  const [vncCapture, setVncCapture] = createSignal<VncCapturePayload | undefined>(undefined);
  const [vncError, setVncError] = createSignal("");
  const [hasLoadedOnce, setHasLoadedOnce] = createSignal(() => {
    props.url;
    return false;
  });

  let attached = false;
  let originRedeemed = false;
  const frameRetries = createAutoRetry([1_000, 2_000, 4_000, 8_000, 10_000]);
  let frame: HTMLIFrameElement | undefined;
  let captureVncFrame: (() => Promise<void>) | undefined;

  const previewOrigin = createMemo(() =>
    props.attemptID
      ? appRuntimeOrigin(location.origin, props.attemptID, props.appChannel ?? "app")
      : "",
  );
  const desktopAttemptID = () => (previewSurface() === "desktop" ? props.attemptID : undefined);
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
  const isBrowserLoading = () =>
    previewSurface() === "browser" &&
    (frameState().kind === "loading" || Boolean(props.reconnecting));
  const frameInert = () =>
    frameState().kind === "failed" ||
    (!hasLoadedOnce() && frameState().kind !== "loaded") ||
    Boolean(props.reconnecting);
  const overlayActive = () =>
    previewSurface() === "browser" &&
    (Boolean(props.reconnecting) ||
      frameState().kind === "failed" ||
      (frameState().kind === "loading" && !hasLoadedOnce()));
  const overlayMounted = createSettledMount(overlayActive);

  const postToFrame = (message: Record<string, unknown>, attemptID = props.attemptID) => {
    if (!attemptID || !attached) return;
    frame?.contentWindow?.postMessage(
      message,
      appRuntimeOrigin(location.origin, attemptID, props.appChannel ?? "app"),
    );
  };
  const notifyUse = (attemptID = activePreviewID()) =>
    postToFrame({ type: "kabiro-runtime-use" }, attemptID);
  const navigateFrame = (action: "back" | "forward" | "goto", path?: string) =>
    postToFrame({ type: "kabiro-preview-navigate", action, ...(path ? { path } : {}) });

  function markDocumentFailed(retryable: boolean) {
    if (
      shouldKeepCalmColdBootLoading({
        hasLoadedOnce: untrack(hasLoadedOnce),
        retryable,
        autoFrameRetries: frameRetries.count,
        process: props.app?.process,
      })
    ) {
      setFrameState((prev) => ({
        kind: "loading",
        reloadGeneration: prev.reloadGeneration,
        coldBootRetry: (prev.kind === "loading" ? (prev.coldBootRetry ?? 0) : 0) + 1,
        documentFailed: true,
      }));
      return;
    }
    setFrameState((prev) => ({
      kind: "failed",
      retryable,
      documentFailed: true,
      reloadGeneration: prev.reloadGeneration,
    }));
  }

  function reload(resetBackoff = true) {
    frameRetries.cancel();
    if (!frame) return;
    const forceReauth = resetBackoff && untrack(frameState).kind === "failed";
    const target = resolvePreviewReloadTarget({
      accessURL: props.url,
      previewOrigin: untrack(previewOrigin),
      routePath: untrack(routePath),
      attached,
      originRedeemed,
      forceReauth,
    });
    if (resetBackoff) {
      frameRetries.reset();
    }
    setFrameState((prev) => ({
      kind: "loading",
      reloadGeneration: resetBackoff ? prev.reloadGeneration + 1 : prev.reloadGeneration,
    }));
    if (target.kind === "post-reload") {
      postToFrame({ type: "kabiro-preview-navigate", action: "reload" });
      if (resetBackoff) attached = false;
      return;
    }
    if (resetBackoff) {
      attached = false;
      if (forceReauth) originRedeemed = false;
    }
    frame.src = target.url;
  }

  function submitRoute(event: SubmitEvent) {
    event.preventDefault();
    const raw = draftPath().trim();
    const normalized = raw.startsWith("/") ? raw : `/${raw}`;
    if (normalized.startsWith("//")) return;
    setEditingRoute(false);
    setRoutePath(normalized);
    setDraftPath(normalized);
    if (!attached) {
      reload();
      return;
    }
    navigateFrame("goto", normalized);
  }

  function handleFrameLoad() {
    if (!props.url || props.url === "about:blank") return;
    if (isFailedRuntimeAccessFrame(frame)) {
      originRedeemed = false;
      markDocumentFailed(!attached);
      return;
    }
    const current = frameState();
    if ((current.kind === "failed" || current.kind === "loading") && current.documentFailed) return;
    setHasLoadedOnce(true);
    setFrameState({
      kind: "loaded",
      appStatus: current.kind === "loaded" ? current.appStatus : undefined,
      reloadGeneration: current.reloadGeneration,
    });
    notifyUse();
  }

  // Effect 1: URL reset of non-reactive refs, active-use heartbeat, and instant reload when app becomes ready.
  createChangeEffect(
    () => ({
      url: props.url,
      activeID: activePreviewID(),
      ready: isPreviewAppReady({
        app: props.app,
        attempt: props.attempt,
        appChannel: props.appChannel,
      }),
      attemptState: props.attempt?.state,
      active: props.active !== false,
      reconnecting: Boolean(props.reconnecting),
    }),
    (current, previous) => {
      if (previous && previous.url !== current.url) {
        attached = false;
        originRedeemed = false;
        frameRetries.reset();
      }
      if (!previous || previous.activeID !== current.activeID) notifyUse(current.activeID);
      const previouslyReady =
        previous?.url === current.url
          ? previous.ready && previous.active && !previous.reconnecting
          : undefined;
      const appBecameReady = shouldInstantReloadOnAppReady({
        ready: current.ready,
        previouslyReady,
        active: current.active,
        reconnecting: current.reconnecting,
        hasLoadedOnce: untrack(hasLoadedOnce),
        frameKind: untrack(frameState).kind,
        retryable: untrack(isRetryable),
      });
      const attemptBecameReady =
        previous?.attemptState !== "ready" &&
        current.attemptState === "ready" &&
        current.active &&
        untrack(isRetryable);
      if (appBecameReady || attemptBecameReady) {
        frameRetries.reset();
        reload(false);
      }
    },
  );
  // Effect 2: Bounded auto-retries for genuine connection-refused errors.
  createChangeEffect(
    () => ({
      retryable: isRetryable(),
      retryNonce: coldBootRetryNonce(),
      active: props.active !== false,
      reconnecting: props.reconnecting,
    }),
    (current) => {
      frameRetries.cancel();
      if (!current.retryable || !current.active || current.reconnecting) return;
      frameRetries.schedule(() => reload(false));
      return frameRetries.cancel;
    },
  );
  onSettled(() => {
    const onMessage = (event: MessageEvent) => {
      const origin = untrack(previewOrigin);
      if (!origin) return;
      const parsed = parsePreviewBridgeMessage(event, origin, frame?.contentWindow);
      if (!parsed) return;
      if (parsed.kind === "location") {
        originRedeemed = true;
        setRoutePath(parsed.path);
        if (!untrack(editingRoute)) setDraftPath(parsed.path);
        return;
      }
      if (parsed.kind === "failed") {
        originRedeemed = parsed.retryable;
        markDocumentFailed(!attached && parsed.retryable);
        return;
      }
      attached = true;
      originRedeemed = true;
      setHasLoadedOnce(true);
      setFrameState((prev) => ({
        kind: "loaded",
        appStatus: parsed.status,
        reloadGeneration: prev.reloadGeneration,
      }));
      notifyUse();
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  });

  const resetRouteDraft = () => {
    setEditingRoute(false);
    setDraftPath(routePath());
  };
  const switchSurface = (surface: "browser" | "desktop") => {
    setVncCapture(undefined);
    setVncError("");
    setPreviewSurface(surface);
  };
  const navActions: readonly { icon: IconName; label: TranslationKey; onClick: () => void }[] = [
    { icon: "chevron-left", label: "common.back", onClick: () => navigateFrame("back") },
    {
      icon: "chevron-right",
      label: "workspace.runtimeForward",
      onClick: () => navigateFrame("forward"),
    },
    { icon: "refresh", label: "workspace.runtimeReloadPreview", onClick: () => reload() },
  ];

  return (
    <div class="runtime-preview-shell flex flex-1 min-w-0 min-h-0 flex-col">
      <div
        class="runtime-preview-devbar flex h-[34px] min-h-[34px] flex-none items-center gap-1.5 border-b border-line-subtle bg-[color-mix(in_srgb,var(--color-ink)_2%,transparent)] px-2"
        role="toolbar"
        aria-label={t("workspace.runtimePreviewNavAria")}
      >
        <Show
          when={previewSurface() === "desktop"}
          fallback={
            <>
              <div class="flex flex-none items-center gap-0.5">
                <For each={navActions}>
                  {(action) => (
                    <button
                      type="button"
                      class={NAV_BTN_CLASS}
                      aria-label={t(action.label)}
                      title={t(action.label)}
                      onClick={action.onClick}
                    >
                      <Icon name={action.icon} />
                    </button>
                  )}
                </For>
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
                  class={`${TOOLBAR_PILL_BASE} gap-1.5 hover:opacity-90 ${
                    startingProcess()
                      ? "bg-chrome text-ink-muted hover:text-ink"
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
                    {t(
                      startingProcess()
                        ? "workspace.runtimeStartingShort"
                        : "workspace.runtimeLogsShort",
                    )}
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
                      class={`inline-grid size-[22px] min-h-0 place-items-center rounded-pill border-0 p-0 transition-colors [&_svg]:size-3.5 ${
                        viewport() === option.id
                          ? "bg-segment-active text-ink shadow-segment-active"
                          : "bg-transparent text-ink-muted hover:text-ink"
                      }`}
                      aria-label={t(option.aria)}
                      aria-pressed={viewport() === option.id ? "true" : "false"}
                      title={t(option.title)}
                      onClick={() => setViewport(option.id)}
                    >
                      <Icon name={option.icon} />
                    </button>
                  )}
                </For>
              </fieldset>
              <Show when={props.attemptID}>
                <button
                  type="button"
                  class={`${TOOLBAR_PILL_BASE} bg-[color-mix(in_srgb,var(--material-chrome)_40%,transparent)] text-ink-muted hover:text-ink`}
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
            class={`${TOOLBAR_PILL_BASE} bg-card text-ink hover:border-line-strong`}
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
                class={`${TOOLBAR_PILL_BASE} bg-transparent text-ink-muted hover:text-ink disabled:opacity-40 [&>svg]:size-3`}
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
                class={`${TOOLBAR_PILL_BASE} bg-transparent text-ink-muted hover:text-ink`}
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
        aria-busy={isBrowserLoading() ? "true" : "false"}
      >
        <Show when={isBrowserLoading()}>
          <div
            class="pointer-events-none absolute inset-x-0 top-0 z-20 h-0.5 overflow-hidden bg-[color-mix(in_srgb,var(--color-river-deep)_18%,transparent)]"
            aria-hidden="true"
          >
            <div class="h-full w-1/3 animate-pulse rounded-pill bg-river-deep" />
          </div>
        </Show>
        <Show when={desktopAttemptID()} keyed>
          {(attemptID) => (
            <div class="relative flex-1 min-w-0 min-h-0 w-full h-full">
              <PaneBoundary>
                <VncStage
                  url={buildPreviewVncURL(attemptID)}
                  active={props.active !== false}
                  connectAttempt={vncAttempt()}
                  onStatusChange={(next) => {
                    setVncStatus(next);
                    if (next === "connected") setVncError("");
                  }}
                  onError={setVncError}
                  onRegisterCapture={(fn) => {
                    captureVncFrame = fn;
                  }}
                  onCaptureFrame={(captured) => {
                    setVncError("");
                    setVncCapture({
                      id: crypto.randomUUID(),
                      frame: captured,
                      context: {
                        source: "preview",
                        attemptId: attemptID,
                        representation: "original",
                      },
                      page: `Remote Desktop · ${routePath()}`,
                    });
                  }}
                />
              </PaneBoundary>
              <Show when={vncError()}>
                <p
                  class="preview-comment-error absolute start-3 bottom-4 z-20 max-w-[calc(100%-var(--space-6))] m-0 px-3 py-2 rounded-xs bg-popover text-ink-muted text-xs"
                  role="status"
                >
                  {vncError()}
                </p>
              </Show>
              <Show when={Boolean(props.review && vncCapture())}>
                <section
                  class="preview-comment-popover absolute end-4 bottom-4 z-20 w-80 max-w-[calc(100%-var(--space-6))] max-h-[calc(100%-5rem)] overflow-auto rounded-md bg-popover shadow-float"
                  aria-label={t("workspace.previewFeedbackAria")}
                >
                  <Loading fallback={null}>
                    <ReviewPanel
                      projectID={props.review?.projectID}
                      changeID={props.review?.changeID ?? ""}
                      userID={props.review?.userID ?? ""}
                      canDevelop={props.review?.canDevelop ?? false}
                      capture={vncCapture()}
                      active={props.active !== false}
                      compact
                      viewID={`${attemptID}:desktop-vnc`}
                      onCaptureCleared={() => setVncCapture(undefined)}
                      onClose={() => setVncCapture(undefined)}
                    />
                  </Loading>
                </section>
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
          inert={frameInert()}
          aria-hidden={frameInert() ? "true" : undefined}
          onLoad={handleFrameLoad}
          onError={() => {
            originRedeemed = false;
            setFrameState((prev) => ({
              kind: "failed",
              retryable: false,
              documentFailed: false,
              reloadGeneration: prev.reloadGeneration,
            }));
          }}
        />
        <Show
          when={
            previewSurface() === "browser" &&
            Boolean(props.review && props.attemptID && frameState().kind === "loaded")
          }
        >
          <Loading fallback={null}>
            <PreviewReview
              projectID={props.review?.projectID}
              changeID={props.review?.changeID ?? ""}
              attemptID={props.attemptID ?? ""}
              userID={props.review?.userID ?? ""}
              canDevelop={props.review?.canDevelop ?? false}
              active={props.active !== false}
              onOpenTicket={props.review?.onOpenTicket}
              frame={() => frame}
              runtimeOrigin={previewOrigin()}
            />
          </Loading>
        </Show>
        <RuntimeFrameStatusOverlay
          frameState={frameState()}
          attempt={props.attempt}
          app={props.app}
          appStatus={appStatus()}
          waited={waited()}
          reconnecting={Boolean(props.reconnecting)}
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
