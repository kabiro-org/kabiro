import { type Accessor, createEffect, type Setter, untrack } from "solid-js";
import type { AppPreview, RuntimeAttempt } from "./runtime/contracts";
import { appRuntimeOrigin } from "./runtime-origins";
import type { FrameState, RuntimeReviewContext } from "./runtime-workspace-overlays";
import type { PreviewViewport } from "./runtime-workspace-toolbar";

export interface AttachedRuntimeFrameProps {
  title: "Preview";
  attemptID: string | undefined;
  appChannel?: string | undefined;
  attempt?: Pick<RuntimeAttempt, "state" | "failure" | "computeWait"> | undefined;
  app?: AppPreview | undefined;
  url: string;
  reconnecting?: boolean;
  active?: boolean | undefined;
  review?: RuntimeReviewContext | undefined;
  onViewLogsInIDE?: ((process?: string) => void) | undefined;
}

type PreviewBridgeAction =
  | { kind: "location"; path: string }
  | { kind: "failed"; retryable: boolean }
  | { kind: "ready"; status: number | undefined }
  | undefined;

export function parsePreviewBridgeMessage(
  event: MessageEvent,
  origin: string,
  frameWindow: Window | null | undefined,
): PreviewBridgeAction {
  if (
    event.origin !== origin ||
    event.source !== frameWindow ||
    !event.data ||
    typeof event.data !== "object"
  ) {
    return undefined;
  }
  const data = event.data as Record<string, unknown>;
  if (
    data["type"] === "kabiro-preview-location" &&
    typeof data["path"] === "string" &&
    data["path"].startsWith("/")
  ) {
    return { kind: "location", path: data["path"] };
  }
  if (data["type"] === "kabiro-preview-document-failed") {
    return { kind: "failed", retryable: data["retryable"] === true };
  }
  if (data["type"] === "kabiro-preview-document-ready") {
    return {
      kind: "ready",
      status: typeof data["status"] === "number" ? data["status"] : undefined,
    };
  }
  return undefined;
}

export function isAccessRejectedDocument(doc: Document | null): boolean {
  return (
    doc?.contentType === "application/json" && new URL(doc.URL).pathname === "/api/runtime-access"
  );
}

export function resolveFrameLoadState(
  doc: Document | null,
  current: FrameState,
): { next: FrameState; notifyUse: boolean } | undefined {
  if (doc?.URL === "about:blank") return undefined;
  if (isAccessRejectedDocument(doc)) {
    return {
      next: {
        kind: "failed",
        retryable: false,
        documentFailed: false,
        reloadGeneration: current.reloadGeneration,
      },
      notifyUse: false,
    };
  }
  if (current.kind === "failed" && current.documentFailed) return undefined;
  return {
    next: {
      kind: "loaded",
      appStatus: current.kind === "loaded" ? current.appStatus : undefined,
      reloadGeneration: current.reloadGeneration,
    },
    notifyUse: true,
  };
}

export function normalizePreviewRoute(rawPath: string): string | undefined {
  const raw = rawPath.trim();
  const normalized = raw.startsWith("/") ? raw : `/${raw}`;
  return normalized.startsWith("//") ? undefined : normalized;
}

export function postPreviewUse(
  frame: HTMLIFrameElement | undefined,
  attemptID: string | undefined,
  appChannel: string | undefined,
): void {
  if (!attemptID) return;
  frame?.contentWindow?.postMessage(
    { type: "kabiro-runtime-use" },
    appRuntimeOrigin(location.origin, attemptID, appChannel ?? "app"),
  );
}

export function postPreviewNavigation(
  frame: HTMLIFrameElement | undefined,
  attemptID: string | undefined,
  appChannel: string | undefined,
  action: "back" | "forward" | "reload" | "goto",
  path?: string,
): void {
  if (!attemptID || !frame?.contentWindow) return;
  frame.contentWindow.postMessage(
    { type: "kabiro-preview-navigate", action, ...(path ? { path } : {}) },
    appRuntimeOrigin(location.origin, attemptID, appChannel ?? "app"),
  );
}

export function viewportFrameClass(viewport: PreviewViewport): string {
  if (viewport === "desktop") return "w-full flex-1";
  if (viewport === "tablet") {
    return "w-[768px] max-w-full rounded-md border border-line-default shadow-card";
  }
  return "w-[390px] max-w-full rounded-md border border-line-default shadow-card";
}

export function buildPreviewVncURL(attemptID: string | undefined): string {
  if (!attemptID) return "";
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${location.host}/runtime/${encodeURIComponent(attemptID)}/desktop/vnc`;
}

export function bindOverlayVisibilityEffect(
  overlayActive: Accessor<boolean>,
  setOverlayMounted: Setter<boolean>,
): void {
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
}

export function bindPreviewBridgeMessages(params: {
  props: AttachedRuntimeFrameProps;
  getFrame: () => HTMLIFrameElement | undefined;
  isAttached: () => boolean;
  markAttached: () => void;
  editingRoute: Accessor<boolean>;
  setRoutePath: Setter<string>;
  setDraftPath: Setter<string>;
  setFrameState: Setter<FrameState>;
  notifyUsePreview: () => void;
}) {
  createEffect(
    () => ({ attemptID: params.props.attemptID, appChannel: params.props.appChannel }),
    (current) => {
      if (!current.attemptID) return;
      const origin = appRuntimeOrigin(
        location.origin,
        current.attemptID,
        current.appChannel ?? "app",
      );
      const onMessage = (event: MessageEvent) => {
        const parsed = parsePreviewBridgeMessage(event, origin, params.getFrame()?.contentWindow);
        if (!parsed) return;
        if (parsed.kind === "location") {
          params.setRoutePath(parsed.path);
          if (!untrack(params.editingRoute)) params.setDraftPath(parsed.path);
          return;
        }
        if (parsed.kind === "failed") {
          params.setFrameState((previous) => ({
            kind: "failed",
            retryable: !params.isAttached() && parsed.retryable,
            documentFailed: true,
            reloadGeneration: previous.reloadGeneration,
          }));
          return;
        }
        // The document is attached even if a nonessential image is still loading.
        // This is not App health, runtime readiness or review evidence.
        params.markAttached();
        params.setFrameState((previous) => ({
          kind: "loaded",
          appStatus: parsed.status,
          reloadGeneration: previous.reloadGeneration,
        }));
        params.notifyUsePreview();
      };
      window.addEventListener("message", onMessage);
      return () => window.removeEventListener("message", onMessage);
    },
  );
}

export function bindPreviewRetryEffects(params: {
  props: AttachedRuntimeFrameProps;
  frameState: Accessor<FrameState>;
  setFrameState: Setter<FrameState>;
  isRetryable: Accessor<boolean>;
  getRetryDelay: () => number;
  bumpRetryDelay: () => void;
  getAutoRetries: () => number;
  incrementAutoRetries: () => void;
  resetAutoRetries: () => void;
  reload: (resetBackoff?: boolean) => void;
}) {
  createEffect(
    () => {
      const current = params.frameState();
      return current.kind === "loading" && !current.delayed
        ? `${params.props.url}:${current.reloadGeneration}`
        : undefined;
    },
    (waitingKey) => {
      if (!waitingKey) return;
      // Silence is not a failed navigation. Keep waiting on the same document;
      // offer a local reload without replaying App work or starting compute.
      const timer = setTimeout(
        () =>
          params.setFrameState((previous) =>
            previous.kind === "loading" ? { ...previous, delayed: true } : previous,
          ),
        12_000,
      );
      return () => clearTimeout(timer);
    },
  );

  createEffect(
    () => params.props.attempt?.state,
    (attemptState, previousState) => {
      if (
        previousState !== "ready" &&
        attemptState === "ready" &&
        params.props.active !== false &&
        untrack(() => params.isRetryable())
      ) {
        params.resetAutoRetries();
        params.reload(false);
      }
    },
  );

  createEffect(
    () => ({
      retryable: params.isRetryable(),
      active: params.props.active !== false,
      reconnecting: params.props.reconnecting,
    }),
    (current) => {
      if (
        !current.retryable ||
        !current.active ||
        current.reconnecting ||
        params.getAutoRetries() >= 12
      ) {
        return;
      }
      // Only Kabiro-confirmed initial document unavailability can retry.
      // Reconnect the same GET attachment, never Start, App writes or an
      // already attached document that may contain unsaved human input.
      const timer = setTimeout(() => {
        params.incrementAutoRetries();
        params.bumpRetryDelay();
        params.reload(false);
      }, params.getRetryDelay());
      return () => clearTimeout(timer);
    },
  );
}
