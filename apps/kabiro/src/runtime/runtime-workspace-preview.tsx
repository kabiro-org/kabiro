import { createEffect, createSignal, merge, Show, untrack } from "solid-js";
import { t } from "../i18n/client";
import { PreviewReview } from "../review/preview";
import type { VncConnectionState } from "../review/vnc-stage";
import { appRuntimeOrigin } from "../runtime-origins";
import { createWaitElapsed } from "../wait-elapsed";
import {
  type AttachedRuntimeFrameProps,
  bindOverlayVisibilityEffect,
  bindPreviewBridgeMessages,
  bindPreviewRetryEffects,
  buildPreviewVncURL,
  normalizePreviewRoute,
  postPreviewNavigation,
  postPreviewUse,
  resolveFrameLoadState,
  viewportFrameClass,
} from "./runtime-workspace-bridge";
import {
  type FrameState,
  RuntimeFrameStatusOverlay,
  type RuntimeReviewContext,
  RuntimeVncOverlay,
  type VncCapturePayload,
} from "./runtime-workspace-overlays";
import {
  type PreviewSurface,
  type PreviewViewport,
  RuntimePreviewToolbar,
} from "./runtime-workspace-toolbar";

export type { RuntimeReviewContext };

function RuntimePreviewStage(props: {
  frameProps: AttachedRuntimeFrameProps;
  previewSurface: PreviewSurface;
  viewport: PreviewViewport;
  frameState: FrameState;
  routePath: string;
  vncAttempt: number;
  vncCapture: VncCapturePayload | undefined;
  appStatus: number | undefined;
  waited: number;
  restoreUnknown: boolean;
  overlayMounted: boolean;
  overlayActive: boolean;
  getFrame: () => HTMLIFrameElement | undefined;
  setFrameRef: (element: HTMLIFrameElement) => void;
  onFrameLoad: (event: Event & { currentTarget: HTMLIFrameElement }) => void;
  onFrameError: () => void;
  onReload: () => void;
  onVncStatusChange: (status: VncConnectionState) => void;
  onRegisterCapture: (fn: () => Promise<void>) => void;
  onVncCapture: (payload: VncCapturePayload) => void;
  onClearVncCapture: () => void;
}) {
  return (
    <div
      class={`runtime-frame relative flex flex-1 min-w-0 min-h-0 justify-center overflow-auto ${
        props.previewSurface === "browser" && props.viewport !== "desktop"
          ? "p-3 bg-[color-mix(in_srgb,var(--material-panel)_35%,transparent)]"
          : ""
      }`}
      aria-busy={
        props.previewSurface === "browser" &&
        (props.frameState.kind === "loading" || props.frameProps.reconnecting)
          ? "true"
          : "false"
      }
    >
      <Show when={props.previewSurface === "desktop" && props.frameProps.attemptID}>
        {(attemptID) => (
          <RuntimeVncOverlay
            attemptID={attemptID()}
            url={buildPreviewVncURL(attemptID())}
            routePath={props.routePath}
            active={props.frameProps.active !== false}
            connectAttempt={props.vncAttempt}
            review={props.frameProps.review}
            capture={props.vncCapture}
            onStatusChange={props.onVncStatusChange}
            onRegisterCapture={props.onRegisterCapture}
            onCapture={props.onVncCapture}
            onClearCapture={props.onClearVncCapture}
          />
        )}
      </Show>
      <iframe
        ref={props.setFrameRef}
        hidden={props.previewSurface !== "browser"}
        class={`min-w-0 h-full min-h-0 border-0 bg-[var(--terminal-background)] [&[inert]]:invisible ${viewportFrameClass(props.viewport)}`}
        title={t("workspace.runtimeKabiroPreview")}
        data-runtime-attempt-id={props.frameProps.attemptID}
        src={props.frameProps.url}
        inert={props.frameState.kind !== "loaded" || props.frameProps.reconnecting}
        aria-hidden={
          props.frameState.kind !== "loaded" || props.frameProps.reconnecting ? "true" : undefined
        }
        onLoad={props.onFrameLoad}
        onError={props.onFrameError}
      />
      <Show
        when={
          props.previewSurface === "browser" &&
          props.frameProps.review &&
          props.frameProps.attemptID &&
          props.frameState.kind === "loaded"
            ? { review: props.frameProps.review, attemptID: props.frameProps.attemptID }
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
            active={props.frameProps.active !== false}
            onOpenTicket={context().review.onOpenTicket}
            frame={props.getFrame}
            runtimeOrigin={appRuntimeOrigin(
              location.origin,
              context().attemptID,
              props.frameProps.appChannel ?? "app",
            )}
          />
        )}
      </Show>
      <RuntimeFrameStatusOverlay
        frameState={props.frameState}
        attempt={props.frameProps.attempt}
        app={props.frameProps.app}
        appStatus={props.appStatus}
        waited={props.waited}
        reconnecting={Boolean(props.frameProps.reconnecting)}
        restoreUnknown={props.restoreUnknown}
        overlayMounted={props.overlayMounted}
        overlayActive={props.overlayActive}
        appChannel={props.frameProps.appChannel}
        onReload={props.onReload}
        onViewLogsInIDE={props.frameProps.onViewLogsInIDE}
      />
    </div>
  );
}

export function AttachedRuntimeFrame(
  props: Omit<AttachedRuntimeFrameProps, "title"> & { title: string },
) {
  const bridgeProps: AttachedRuntimeFrameProps = merge(props, { title: "Preview" as const });
  const [frameState, setFrameState] = createSignal<FrameState>({
    kind: "loading",
    delayed: false,
    reloadGeneration: 0,
  });
  const [routePath, setRoutePath] = createSignal("/");
  const [draftPath, setDraftPath] = createSignal("/");
  const [editingRoute, setEditingRoute] = createSignal(false);
  const [viewport, setViewport] = createSignal<PreviewViewport>("desktop");
  const [previewSurface, setPreviewSurface] = createSignal<PreviewSurface>("browser");
  const [vncStatus, setVncStatus] = createSignal<VncConnectionState>("disconnected");
  const [vncAttempt, setVncAttempt] = createSignal(0);
  const [vncCapture, setVncCapture] = createSignal<VncCapturePayload | undefined>(undefined);

  let attached = false;
  let retryDelay = 1000;
  let autoFrameRetries = 0;
  let frame: HTMLIFrameElement | undefined;
  let captureVncFrame: (() => Promise<void>) | undefined;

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
  const activePreviewID = () => (props.active !== false ? props.attemptID : undefined);
  const processState = () => props.app?.process?.state;
  const startingProcess = () => processState() === "starting";
  const unhealthyProcess = () =>
    processState() === "failed" || processState() === "stopped" || startingProcess();
  const restoreUnknown = () =>
    props.attempt?.state === "resuming" && Boolean(props.attempt?.failure);
  const overlayActive = () =>
    previewSurface() === "browser" &&
    (frameState().kind !== "loaded" || Boolean(props.reconnecting));
  const [overlayMounted, setOverlayMounted] = createSignal(untrack(overlayActive));

  const notifyUse = (attemptID = activePreviewID()) =>
    postPreviewUse(frame, attemptID, props.appChannel);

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

  function submitRoute(event: SubmitEvent) {
    event.preventDefault();
    const normalized = normalizePreviewRoute(draftPath());
    if (!normalized) return;
    setEditingRoute(false);
    setRoutePath(normalized);
    setDraftPath(normalized);
    postPreviewNavigation(frame, props.attemptID, props.appChannel, "goto", normalized);
  }

  function handleFrameLoad(event: Event & { currentTarget: HTMLIFrameElement }) {
    const outcome = resolveFrameLoadState(event.currentTarget.contentDocument, frameState());
    if (!outcome) return;
    setFrameState(outcome.next);
    if (outcome.notifyUse) notifyUse();
  }

  createEffect(activePreviewID, notifyUse);
  createEffect(
    () => props.url,
    () => {
      attached = false;
      retryDelay = 1000;
      autoFrameRetries = 0;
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
  bindPreviewRetryEffects({
    props: bridgeProps,
    frameState,
    setFrameState,
    isRetryable,
    getRetryDelay: () => retryDelay,
    bumpRetryDelay: () => {
      retryDelay = Math.min(retryDelay * 2, 5_000);
    },
    getAutoRetries: () => autoFrameRetries,
    incrementAutoRetries: () => {
      autoFrameRetries++;
    },
    resetAutoRetries: () => {
      autoFrameRetries = 0;
    },
    reload,
  });
  bindPreviewBridgeMessages({
    props: bridgeProps,
    getFrame: () => frame,
    isAttached: () => attached,
    markAttached: () => {
      attached = true;
    },
    editingRoute,
    setRoutePath,
    setDraftPath,
    setFrameState,
    notifyUsePreview: () => notifyUse(),
  });
  bindOverlayVisibilityEffect(overlayActive, setOverlayMounted);

  return (
    <div class="runtime-preview-shell flex flex-1 min-w-0 min-h-0 flex-col">
      <RuntimePreviewToolbar
        surface={previewSurface()}
        draftPath={draftPath()}
        viewport={viewport()}
        attemptID={props.attemptID}
        startingProcess={startingProcess()}
        unhealthyProcess={unhealthyProcess()}
        canViewLogs={Boolean(props.onViewLogsInIDE)}
        hasReview={Boolean(props.review)}
        vncStatus={vncStatus()}
        onNavigate={(action) =>
          postPreviewNavigation(frame, props.attemptID, props.appChannel, action)
        }
        onReload={() => reload()}
        onSubmitRoute={submitRoute}
        onDraftPathChange={setDraftPath}
        onRouteFocus={() => setEditingRoute(true)}
        onRouteBlur={() => {
          setEditingRoute(false);
          setDraftPath(routePath());
        }}
        onRouteEscape={() => {
          setEditingRoute(false);
          setDraftPath(routePath());
        }}
        onViewportChange={setViewport}
        onViewLogs={() => props.onViewLogsInIDE?.(props.appChannel ?? "app")}
        onOpenDesktop={() => {
          setVncCapture(undefined);
          setPreviewSurface("desktop");
        }}
        onOpenBrowser={() => {
          setVncCapture(undefined);
          setPreviewSurface("browser");
        }}
        onCaptureFrame={() => void captureVncFrame?.()}
        onReconnectVnc={() => setVncAttempt((n) => n + 1)}
      />
      <RuntimePreviewStage
        frameProps={bridgeProps}
        previewSurface={previewSurface()}
        viewport={viewport()}
        frameState={frameState()}
        routePath={routePath()}
        vncAttempt={vncAttempt()}
        vncCapture={vncCapture()}
        appStatus={appStatus()}
        waited={waited()}
        restoreUnknown={restoreUnknown()}
        overlayMounted={overlayMounted()}
        overlayActive={overlayActive()}
        getFrame={() => frame}
        setFrameRef={(element) => {
          frame = element;
        }}
        onFrameLoad={handleFrameLoad}
        onFrameError={() => {
          setFrameState((previous) => ({
            kind: "failed",
            retryable: false,
            documentFailed: false,
            reloadGeneration: previous.reloadGeneration,
          }));
        }}
        onReload={() => reload()}
        onVncStatusChange={setVncStatus}
        onRegisterCapture={(fn) => {
          captureVncFrame = fn;
        }}
        onVncCapture={setVncCapture}
        onClearVncCapture={() => setVncCapture(undefined)}
      />
    </div>
  );
}
