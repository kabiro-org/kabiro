import {
  createMemo,
  createSignal,
  For,
  Loading,
  lazy,
  onCleanup,
  onSettled,
  Show,
  untrack,
} from "solid-js";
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
type FrameState = {
  kind: "loading" | "loaded" | "failed";
  gen: number;
  loadedOnce: boolean;
  retry?: number | undefined;
  appStatus?: number | undefined;
};
type VncCapturePayload = {
  id: string;
  frame: Blob;
  context: { source: "preview"; attemptId: string; representation: "original" };
  page: string;
};

const shouldKeepCalmColdBootLoading = (input: {
  hasLoadedOnce: boolean;
  retryable: boolean;
  autoFrameRetries: number;
  process?: AppPreview["process"] | undefined;
}): boolean =>
  !input.hasLoadedOnce &&
  input.retryable &&
  input.autoFrameRetries < 3 &&
  !appProcessCause(input.process);

const isPreviewAppReady = (input: {
  app?: (Pick<AppPreview, "state" | "process"> & { ready?: boolean | undefined }) | undefined;
  attempt?: Partial<Pick<RuntimeAttempt, "appReadyAt">> | undefined;
  appChannel?: string | undefined;
}): boolean =>
  Boolean(
    input.app?.ready === true ||
      input.app?.process?.state === "running" ||
      input.attempt?.appReadyAt?.[input.appChannel ?? "app"],
  );

const shouldInstantReloadOnAppReady = (input: {
  ready: boolean;
  previouslyReady: boolean | undefined;
  active: boolean;
  reconnecting: boolean;
  hasLoadedOnce: boolean;
  frameKind: FrameState["kind"];
  retryable: boolean;
}): boolean =>
  input.ready &&
  input.previouslyReady === false &&
  input.active &&
  !input.reconnecting &&
  !(input.frameKind === "loaded" && input.hasLoadedOnce) &&
  (!input.hasLoadedOnce || input.retryable || input.frameKind === "failed");

function isolatedPreviewURL(accessURL: string, previewOrigin: string, routePath: string): string {
  const safeRoute = routePath.startsWith("/") && !routePath.startsWith("//") ? routePath : "/";
  if (safeRoute !== "/") return `${previewOrigin}${safeRoute}`;
  try {
    const rawPath = new URL(accessURL, "http://kabiro.local").searchParams.get("path") ?? "";
    const stripped = rawPath.replace(
      /^\/runtime\/[0-9a-f-]+\/(?:app|preview\/app(?:-[a-z][a-z0-9-]{0,26})?)/,
      "",
    );
    if (stripped.startsWith("/") && !stripped.startsWith("//"))
      return `${previewOrigin}${stripped}`;
  } catch {
    /* Fall back to isolated preview origin root. */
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
    if (input.originRedeemed)
      return {
        kind: "navigate",
        url: isolatedPreviewURL(input.accessURL, input.previewOrigin, input.routePath),
      };
  }
  return { kind: "navigate", url: input.accessURL };
}

const VIEWPORT_FRAME_CLASS: Record<PreviewViewport, string> = {
  desktop: "w-full flex-1",
  tablet: "w-[768px] max-w-full rounded-md border border-line-default shadow-card",
  mobile: "w-[390px] max-w-full rounded-md border border-line-default shadow-card",
};
const VNC_STATUS: Record<VncConnectionState, { dot: string; label: TranslationKey }> = {
  connected: { dot: "bg-emerald-500", label: "workspace.vncInteractiveConnected" },
  connecting: { dot: "bg-amber-500 animate-pulse", label: "workspace.vncConnecting" },
  disconnected: { dot: "bg-ink-faint", label: "workspace.vncDisconnected" },
  failed: { dot: "bg-ink-faint", label: "workspace.vncDisconnected" },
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
const TOOLBAR_PILL =
  "inline-flex h-6 min-h-0 flex-none items-center gap-1 rounded-pill border border-line-subtle px-2 py-0 text-[11px] font-medium transition-colors cursor-pointer";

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
    return { kind: "loading", gen: prev?.gen ?? 0, loadedOnce: false };
  });
  const [routePath, setRoutePath] = createSignal(() => {
    props.url;
    return "/";
  });
  const [routeDraft, setRouteDraft] = createSignal<string | undefined>(() => {
    props.url;
    return undefined;
  });
  const [viewport, setViewport] = createSignal<PreviewViewport>("desktop");
  const [surface, setSurface] = createSignal<"browser" | "desktop">("browser");
  const [vncStatus, setVncStatus] = createSignal<VncConnectionState>("disconnected");
  const [vncAttempt, setVncAttempt] = createSignal(0);
  const [vncCapture, setVncCapture] = createSignal<VncCapturePayload | undefined>(undefined);
  const [vncError, setVncError] = createSignal("");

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
  const waited = createWaitElapsed(() => {
    const cur = frameState();
    return cur.kind === "loaded" ? undefined : `${props.url}:${cur.gen}`;
  });
  const processState = () => props.app?.process?.state;
  const startingProcess = () => processState() === "starting";
  const isBrowserLoading = () =>
    surface() === "browser" && (frameState().kind === "loading" || Boolean(props.reconnecting));
  const frameInert = () =>
    frameState().kind === "failed" || !frameState().loadedOnce || Boolean(props.reconnecting);
  const overlayActive = () => surface() === "browser" && frameInert();
  const overlayMounted = createSettledMount(overlayActive);
  const isFailed = () => frameState().kind === "failed";
  const isDelayed = () => frameState().kind === "loading" && waited() >= 35_000;
  const isRetryableFailure = () => isFailed() && frameState().retry !== undefined;
  const status = createMemo(() =>
    previewStatus({
      attempt: props.attempt,
      app: props.app,
      waited: isDelayed() ? Math.max(waited(), 30_000) : Math.min(waited(), 29_999),
      phase: isFailed() ? "failed" : "loading",
      unreachable: isRetryableFailure(),
    }),
  );
  const openLogs = () =>
    props.onViewLogsInIDE ? () => props.onViewLogsInIDE?.(props.appChannel ?? "app") : undefined;

  const postToFrame = (message: Record<string, unknown>, attemptID = props.attemptID) => {
    if (!attemptID || !attached) return;
    const origin =
      attemptID === props.attemptID
        ? previewOrigin()
        : appRuntimeOrigin(location.origin, attemptID, props.appChannel ?? "app");
    if (origin) frame?.contentWindow?.postMessage(message, origin);
  };
  const notifyUse = (attemptID = props.active !== false ? props.attemptID : undefined) =>
    postToFrame({ type: "kabiro-runtime-use" }, attemptID);
  const navigateFrame = (action: "back" | "forward" | "goto", path?: string) =>
    postToFrame({ type: "kabiro-preview-navigate", action, ...(path ? { path } : {}) });

  function markDocumentFailed(retryable: boolean) {
    setFrameState((prev) => {
      const calm = shouldKeepCalmColdBootLoading({
        hasLoadedOnce: prev.loadedOnce,
        retryable,
        autoFrameRetries: frameRetries.count,
        process: props.app?.process,
      });
      return {
        ...prev,
        kind: calm ? "loading" : "failed",
        retry: retryable ? (prev.retry ?? 0) + 1 : undefined,
      };
    });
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
    if (resetBackoff) frameRetries.reset();
    setFrameState((prev) => ({
      kind: "loading",
      gen: resetBackoff ? prev.gen + 1 : prev.gen,
      loadedOnce: prev.loadedOnce,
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
    const raw = (routeDraft() ?? routePath()).trim();
    const normalized = raw.startsWith("/") ? raw : `/${raw}`;
    if (normalized.startsWith("//")) return;
    setRouteDraft(undefined);
    setRoutePath(normalized);
    if (!attached) return reload();
    navigateFrame("goto", normalized);
  }

  function handleFrameLoad() {
    if (!props.url || props.url === "about:blank") return;
    if (isFailedRuntimeAccessFrame(frame)) {
      originRedeemed = false;
      return markDocumentFailed(!attached);
    }
    const cur = frameState();
    if (cur.kind === "failed" || cur.retry !== undefined) return;
    setFrameState({ kind: "loaded", gen: cur.gen, loadedOnce: true, appStatus: cur.appStatus });
    notifyUse();
  }

  createChangeEffect(
    () => ({
      url: props.url,
      activeID: props.active !== false ? props.attemptID : undefined,
      ready: isPreviewAppReady({
        app: props.app,
        attempt: props.attempt,
        appChannel: props.appChannel,
      }),
      attemptState: props.attempt?.state,
      retry: frameState().retry,
      active: props.active !== false,
      reconnecting: Boolean(props.reconnecting),
    }),
    (cur, prev) => {
      if (prev && prev.url !== cur.url) {
        attached = false;
        originRedeemed = false;
        frameRetries.reset();
      }
      if (!prev || prev.activeID !== cur.activeID) notifyUse(cur.activeID);
      const fs = untrack(frameState);
      const retryable = fs.retry !== undefined;
      const appReady = shouldInstantReloadOnAppReady({
        ready: cur.ready,
        previouslyReady:
          prev?.url === cur.url ? prev.ready && prev.active && !prev.reconnecting : undefined,
        active: cur.active,
        reconnecting: cur.reconnecting,
        hasLoadedOnce: fs.loadedOnce,
        frameKind: fs.kind,
        retryable,
      });
      const attemptReady =
        prev?.attemptState !== "ready" && cur.attemptState === "ready" && cur.active && retryable;
      if (appReady || attemptReady) {
        frameRetries.reset();
        reload(false);
        return;
      }
      if (
        prev &&
        prev.retry === cur.retry &&
        prev.active === cur.active &&
        prev.reconnecting === cur.reconnecting
      )
        return;
      frameRetries.cancel();
      if (cur.retry !== undefined && cur.active && !cur.reconnecting) {
        frameRetries.schedule(() => reload(false));
      }
    },
  );
  onCleanup(frameRetries.cancel);

  onSettled(() => {
    const onMessage = (event: MessageEvent) => {
      const origin = untrack(previewOrigin);
      const parsed = origin
        ? parsePreviewBridgeMessage(event, origin, frame?.contentWindow)
        : undefined;
      if (!parsed) return;
      if (parsed.kind === "location") {
        originRedeemed = true;
        return setRoutePath(parsed.path);
      }
      if (parsed.kind === "failed") {
        originRedeemed = parsed.retryable;
        return markDocumentFailed(!attached && parsed.retryable);
      }
      attached = true;
      originRedeemed = true;
      setFrameState((prev) => ({
        kind: "loaded",
        gen: prev.gen,
        loadedOnce: true,
        appStatus: parsed.status,
      }));
      notifyUse();
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  });

  const switchSurface = (next: "browser" | "desktop") => {
    if (next === "browser") captureVncFrame = undefined;
    setVncCapture(undefined);
    setVncError("");
    setSurface(next);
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
          when={surface() === "desktop"}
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
                  value={routeDraft() ?? routePath()}
                  onFocus={(e) => {
                    setRouteDraft(routePath());
                    e.currentTarget.select();
                  }}
                  onBlur={() => setRouteDraft(undefined)}
                  onValueChange={setRouteDraft}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") {
                      setRouteDraft(undefined);
                      e.currentTarget.blur();
                    }
                  }}
                />
              </form>
              <Show
                when={
                  (processState() === "failed" ||
                    processState() === "stopped" ||
                    startingProcess()) &&
                  openLogs()
                }
              >
                {(logs) => (
                  <button
                    type="button"
                    class={[
                      TOOLBAR_PILL,
                      "gap-1.5 hover:opacity-90",
                      startingProcess()
                        ? "bg-chrome text-ink-muted hover:text-ink"
                        : "border-line-danger bg-danger-soft text-danger",
                    ]}
                    onClick={() => logs()()}
                    title={t("workspace.runtimeOpenIdeLogsTitle")}
                  >
                    <span
                      class={[
                        "size-1.5 rounded-pill",
                        startingProcess() ? "bg-ink-faint" : "bg-danger",
                      ]}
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
                )}
              </Show>
              <fieldset
                class="m-0 flex flex-none items-center gap-0.5 rounded-pill border border-line-subtle bg-[color-mix(in_srgb,var(--material-chrome)_40%,transparent)] p-0.5"
                aria-label={t("workspace.runtimeViewportSizeAria")}
              >
                <For each={VIEWPORT_OPTIONS}>
                  {(option) => (
                    <button
                      type="button"
                      class={[
                        "inline-grid size-[22px] min-h-0 place-items-center rounded-pill border-0 p-0 transition-colors [&_svg]:size-3.5",
                        viewport() === option.id
                          ? "bg-segment-active text-ink shadow-segment-active"
                          : "bg-transparent text-ink-muted hover:text-ink",
                      ]}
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
                  class={[
                    TOOLBAR_PILL,
                    "bg-[color-mix(in_srgb,var(--material-chrome)_40%,transparent)] text-ink-muted hover:text-ink",
                  ]}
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
            class={[TOOLBAR_PILL, "bg-card text-ink hover:border-line-strong"]}
            title={t("workspace.runtimeRemoteDesktopTitle")}
            onClick={() => switchSurface("browser")}
          >
            <span>{t("workspace.runtimeRemoteDesktopActive")}</span>
          </button>
          <div class="flex min-w-0 flex-1 items-center gap-2 px-1 text-xs text-ink-muted">
            <span
              class={["inline-block size-2 rounded-full flex-none", VNC_STATUS[vncStatus()].dot]}
              aria-hidden="true"
            />
            <span class="truncate">{t(VNC_STATUS[vncStatus()].label)}</span>
          </div>
          <div class="flex flex-none items-center gap-1.5">
            <Show when={props.review}>
              <button
                type="button"
                class={[
                  TOOLBAR_PILL,
                  "bg-transparent text-ink-muted hover:text-ink disabled:opacity-40 [&>svg]:size-3",
                ]}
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
                class={[TOOLBAR_PILL, "bg-transparent text-ink-muted hover:text-ink"]}
                onClick={() => setVncAttempt((n) => n + 1)}
              >
                {t("workspace.vncReconnect")}
              </button>
            </Show>
          </div>
        </Show>
      </div>

      <div
        class={[
          "runtime-frame relative flex flex-1 min-w-0 min-h-0 justify-center overflow-auto",
          {
            "p-3 bg-[color-mix(in_srgb,var(--material-panel)_35%,transparent)]": Boolean(
              surface() === "browser" && viewport() !== "desktop",
            ),
          },
        ]}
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
        <Show when={surface() === "desktop" ? props.attemptID : undefined} keyed>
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
              <Show when={vncCapture() && props.review}>
                {(review) => (
                  <section
                    class="preview-comment-popover absolute end-4 bottom-4 z-20 w-80 max-w-[calc(100%-var(--space-6))] max-h-[calc(100%-5rem)] overflow-auto rounded-md bg-popover shadow-float"
                    aria-label={t("workspace.previewFeedbackAria")}
                  >
                    <Loading fallback={null}>
                      <ReviewPanel
                        projectID={review().projectID}
                        changeID={review().changeID}
                        userID={review().userID}
                        canDevelop={review().canDevelop}
                        capture={vncCapture()}
                        active={props.active !== false}
                        compact
                        viewID={`${attemptID}:desktop-vnc`}
                        onCaptureCleared={() => setVncCapture(undefined)}
                        onClose={() => setVncCapture(undefined)}
                      />
                    </Loading>
                  </section>
                )}
              </Show>
            </div>
          )}
        </Show>
        <iframe
          ref={(el) => {
            frame = el;
          }}
          hidden={surface() !== "browser"}
          class={[
            "min-w-0 h-full min-h-0 border-0 bg-[var(--terminal-background)] [&[inert]]:invisible",
            VIEWPORT_FRAME_CLASS[viewport()],
          ]}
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
              gen: prev.gen,
              loadedOnce: prev.loadedOnce,
            }));
          }}
        />
        <Show
          when={
            surface() === "browser" && props.attemptID && frameState().kind === "loaded"
              ? props.review
              : undefined
          }
        >
          {(review) => (
            <Loading fallback={null}>
              <PreviewReview
                projectID={review().projectID}
                changeID={review().changeID}
                attemptID={props.attemptID ?? ""}
                userID={review().userID}
                canDevelop={review().canDevelop}
                active={props.active !== false}
                onOpenTicket={review().onOpenTicket}
                frame={() => frame}
                runtimeOrigin={previewOrigin()}
              />
            </Loading>
          )}
        </Show>
        <Show
          when={
            frameState().kind === "loaded"
              ? appResponseNotice(frameState().appStatus, props.app)
              : undefined
          }
        >
          {(notice) => (
            <div
              class="runtime-app-notice absolute end-3 bottom-3 flex items-center gap-2.5 px-3 py-2 rounded-xs bg-document-popover text-ink-muted text-sm max-w-[calc(100%-var(--space-6))]"
              role="status"
            >
              <span>{notice()}</span>
              <Show when={openLogs()}>
                {(logs) => (
                  <button
                    type="button"
                    class="quiet-button flex-none text-xs"
                    onClick={() => logs()()}
                  >
                    {t("workspace.runtimeViewLogs")}
                  </button>
                )}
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
                {isRetryableFailure() && !appProcessCause(props.app?.process)
                  ? t("workspace.runtimePreviewUnreachable")
                  : status().headline}
              </p>
              <Show when={status().cause}>{(cause) => <p role="note">{cause()}</p>}</Show>
              <Show when={isFailed() || isDelayed() ? status().detail : undefined}>
                {(detail) => <p>{detail()}</p>}
              </Show>
              <Show when={waited() >= 5_000}>
                <p aria-live="off">
                  {t(isFailed() ? "workspace.runtimeTryingFor" : "workspace.runtimeWaitingFor", {
                    elapsed: waitLabel(waited()),
                  })}
                </p>
              </Show>
              <Show when={isFailed() || isDelayed()}>
                <div class="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    class={isFailed() ? "primary-button" : "quiet-button"}
                    onClick={() => reload()}
                  >
                    {t("workspace.runtimeReloadView")}
                  </button>
                  <Show when={openLogs()}>
                    {(logs) => (
                      <button type="button" class="quiet-button" onClick={() => logs()()}>
                        {t("workspace.runtimeViewLogsInIde")}
                      </button>
                    )}
                  </Show>
                </div>
              </Show>
            </Show>
          </div>
        </Show>
      </div>
    </div>
  );
}
