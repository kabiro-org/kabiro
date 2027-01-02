import { t } from "../../app/i18n/client";
import type { AppPreview, RuntimeAttempt } from "./contracts";

export type PreviewPaneTarget = {
  readonly id?: string | undefined;
  readonly attemptID?: string | undefined;
  readonly appChannel?: string | undefined;
  readonly preparationFailure?: string | undefined;
};

export type PreviewPickedElement = {
  readonly page: string;
  readonly element: string;
  readonly selector?: string | undefined;
  readonly channel?: string | undefined;
};

export function formatPreviewElementPrompt(picked: PreviewPickedElement): string {
  const clean = (value: string, limit: number) => {
    const text = value.replace(/\s+/g, " ").trim();
    return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
  };
  const code = (value: string) => {
    const ticks = value.match(/`+/g) ?? [];
    const fence = "`".repeat(Math.max(0, ...ticks.map((tick) => tick.length)) + 1);
    return ticks.length ? `${fence} ${value} ${fence}` : `${fence}${value}${fence}`;
  };
  const page = picked.page.trim() || "/";
  const selector = picked.selector?.trim() ?? "";
  const element = clean(picked.element, 120) || "Selected element";
  const channel = picked.channel?.trim() ?? "";
  const context = [selector ? code(selector) : undefined, JSON.stringify(element)]
    .filter(Boolean)
    .join(", ");
  const preview = channel && channel !== "app" ? ` in preview channel ${code(channel)}` : "";
  return `Update the selected UI element on ${code(page)}${preview} (${context}): `;
}

export function closedPreviewPort(
  target: PreviewPaneTarget | undefined,
  previews: readonly Pick<AppPreview, "attemptID" | "channel">[],
  loaded = true,
) {
  if (!loaded) return undefined;
  const match = /^app-port-(\d+)$/.exec(target?.appChannel ?? "");
  return match &&
    !previews.some(
      (preview) =>
        preview.attemptID === target?.attemptID && preview.channel === target?.appChannel,
    )
    ? Number(match[1])
    : undefined;
}

export function previewRuntimeURL(
  target: Pick<PreviewPaneTarget, "attemptID" | "appChannel">,
  embedded = false,
) {
  if (!target.attemptID) return undefined;
  const path = target.appChannel
    ? `/runtime/${target.attemptID}/preview/${target.appChannel}/`
    : `/runtime/${target.attemptID}/app/`;
  return `/api/runtime-access?${embedded ? "embed=1&" : ""}path=${encodeURIComponent(path)}`;
}

export const retryableMainPreview = (attempt: RuntimeAttempt | undefined, projectID: string) =>
  Boolean(
    attempt?.projectId === projectID &&
      attempt.runtimeKind === "staging" &&
      attempt.currentStaging &&
      (attempt.state === "failed" || attempt.state === "stopped"),
  );

export const runtimeReconnecting = (attempt: RuntimeAttempt | undefined) =>
  attempt?.state === "reconnecting";

export type IframeBridge = {
  post(payload: Record<string, unknown>, targetOrigin?: string): void;
  subscribe(listener: (data: unknown) => void): () => void;
};

export function createIframeBridge(
  getFrame: () => HTMLIFrameElement | undefined,
  getOrigin: () => string | undefined,
): IframeBridge & { attach(): () => void } {
  const listeners = new Set<(data: unknown) => void>();
  return {
    post(payload, targetOrigin) {
      const origin = targetOrigin ?? getOrigin();
      if (origin) getFrame()?.contentWindow?.postMessage(payload, origin);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    attach() {
      const receive = (event: MessageEvent<unknown>) => {
        const origin = getOrigin();
        if (origin && event.origin === origin && event.source === getFrame()?.contentWindow)
          for (const listener of listeners) listener(event.data);
      };
      window.addEventListener("message", receive);
      return () => window.removeEventListener("message", receive);
    },
  };
}

export type PreviewFrameState = {
  readonly phase: "loading" | "ready" | "failed";
  readonly gen: number;
  readonly loadedOnce: boolean;
  readonly attached: boolean;
  readonly originRedeemed: boolean;
  readonly routePath: string;
  readonly unreachable?: boolean | undefined;
  readonly appStatus?: number | undefined;
};

export type PreviewFrameEvent =
  | { readonly type: "reset" }
  | { readonly type: "reload"; readonly resetGen: boolean; readonly forceReauth: boolean }
  | { readonly type: "dom-load" }
  | { readonly type: "dom-error" }
  | { readonly type: "bridge-ready"; readonly status?: number | undefined }
  | { readonly type: "bridge-failed"; readonly retryable: boolean }
  | { readonly type: "bridge-location"; readonly path: string }
  | { readonly type: "set-route"; readonly path: string };

export const INITIAL_PREVIEW_FRAME: PreviewFrameState = {
  phase: "loading",
  gen: 0,
  loadedOnce: false,
  attached: false,
  originRedeemed: false,
  routePath: "/",
};

export function reducePreviewFrame(
  state: PreviewFrameState,
  event: PreviewFrameEvent,
): PreviewFrameState {
  switch (event.type) {
    case "reset":
      return INITIAL_PREVIEW_FRAME;
    case "reload":
      return {
        phase: "loading",
        gen: event.resetGen ? state.gen + 1 : state.gen,
        loadedOnce: state.loadedOnce,
        attached: event.resetGen ? false : state.attached,
        originRedeemed: event.resetGen && event.forceReauth ? false : state.originRedeemed,
        routePath: state.routePath,
      };
    case "dom-load":
      return state.phase === "failed"
        ? state
        : { ...state, phase: "ready", loadedOnce: true, unreachable: undefined };
    case "dom-error":
      return {
        phase: "failed",
        gen: state.gen,
        loadedOnce: state.loadedOnce,
        attached: false,
        originRedeemed: false,
        routePath: state.routePath,
      };
    case "bridge-ready":
      return {
        phase: "ready",
        gen: state.gen,
        loadedOnce: true,
        attached: true,
        originRedeemed: true,
        routePath: state.routePath,
        appStatus: event.status,
      };
    case "bridge-failed":
      return {
        ...state,
        phase: "failed",
        attached: false,
        originRedeemed: event.retryable,
        unreachable: event.retryable,
      };
    case "bridge-location":
      return { ...state, originRedeemed: true, routePath: event.path };
    case "set-route":
      return { ...state, routePath: event.path };
  }
}

function isolatedPreviewURL(accessURL: string, previewOrigin: string, routePath: string) {
  if (routePath.startsWith("/") && !routePath.startsWith("//") && routePath !== "/")
    return `${previewOrigin}${routePath}`;
  try {
    const raw = new URL(accessURL, "http://kabiro.local").searchParams.get("path") ?? "";
    const stripped = raw.replace(
      /^\/runtime\/[0-9a-f-]+\/(?:app|preview\/app(?:-[a-z][a-z0-9-]{0,26})?)/,
      "",
    );
    if (stripped.startsWith("/") && !stripped.startsWith("//"))
      return `${previewOrigin}${stripped}`;
  } catch {}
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

export function runtimeWorkspaceURL(
  target: PreviewPaneTarget,
  projectID: string,
  attempts: readonly RuntimeAttempt[],
  attachedURL?: string,
  previews: readonly AppPreview[] = [],
  active = true,
  prewarm = false,
  previewsLoaded = true,
) {
  if (!previewsLoaded && /^app-port-\d+$/.test(target.appChannel ?? "")) return undefined;
  if (closedPreviewPort(target, previews) !== undefined) return undefined;
  const workspaceID = target.attemptID;
  const runtime = attempts.find((c) => c.id === workspaceID && c.projectId === projectID);
  const proj = previews.find(
    (p) =>
      p.attemptID === workspaceID && p.projectID === projectID && p.channel === target.appChannel,
  );
  const canPrewarm =
    prewarm &&
    runtime?.runtimeKind === "staging" &&
    runtime.state === "ready" &&
    (!target.appChannel || proj?.state === "ready");
  if (!active && !attachedURL && !canPrewarm) return undefined;
  const url = previewRuntimeURL(target, true);
  if (
    !previewsLoaded &&
    active &&
    workspaceID &&
    target.appChannel &&
    !/^app-port-\d+$/.test(target.appChannel) &&
    !runtime &&
    !proj
  )
    return url;
  const avail = (s: string | undefined) =>
    s === "ready" ||
    s === "paused" ||
    Boolean(s && runtimeReconnecting(runtime) && attachedURL === url);
  if (target.appChannel && proj && avail(runtime?.state ?? proj.state)) return url;
  if (!runtime) return undefined;
  const dev = runtime.runtimeKind === "personal" || runtime.runtimeKind === "ticket";
  if (target.appChannel ? !dev || !runtime.workspaceId : runtime.runtimeKind !== "staging")
    return undefined;
  return avail(runtime.state) ? url : undefined;
}

const STATE_LABELS: Record<string, string> = {
  starting: "Starting",
  ready: "Running",
  paused: "Paused",
  stopped: "Stopped",
  failed: "Failed",
};
export const runtimeStateLabel = (state: string | undefined) =>
  !state
    ? "Preparing"
    : (STATE_LABELS[state] ?? `${state.charAt(0).toUpperCase()}${state.slice(1)}`);

export function boundedCause(cause: string, limit = 240) {
  const text = cause.replace(/\s+/g, " ").trim();
  if (text.length <= limit) return text;
  const cut = text.slice(0, limit);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), limit - 40))}…`;
}

export const appProcessCause = (process: AppPreview["process"]) =>
  process?.state === "failed" || process?.state === "stopped"
    ? process.exitCode === undefined
      ? t("workspace.previewProcessNotRunning")
      : t("workspace.previewProcessExited", { code: process.exitCode })
    : undefined;

type PreviewStatusInput = {
  target?: PreviewPaneTarget | undefined;
  previews?: readonly AppPreview[] | undefined;
  previewsLoaded?: boolean | undefined;
  attempt?: Pick<RuntimeAttempt, "state" | "failure"> | undefined;
  app?: Pick<AppPreview, "port" | "process" | "state"> | undefined;
  waited: number;
  phase: "loading" | "failed";
  unreachable?: boolean;
};

const failedStatus = (input: PreviewStatusInput, processCause: string | undefined) => {
  const { attempt, app } = input;
  const fallback = attempt?.failure
    ? boundedCause(attempt.failure)
    : attempt?.state === "starting"
      ? t("workspace.previewStillStarting")
      : input.unreachable
        ? t("workspace.previewNoAnswer", {
            app: app?.port
              ? t("workspace.previewAppOnPort", { port: app.port })
              : t("workspace.previewAppGeneric"),
          })
        : t("workspace.previewRefused");
  return {
    headline: t("workspace.previewCouldNotOpen"),
    cause: processCause ?? fallback,
    detail: t(
      processCause ? "workspace.previewReloadCrashDetail" : "workspace.previewReloadRetryDetail",
    ),
  };
};

export function previewStatus(input: PreviewStatusInput): {
  headline: string;
  detail?: string;
  cause?: string;
} {
  const closedPort = closedPreviewPort(
    input.target,
    input.previews ?? [],
    input.previewsLoaded !== false,
  );
  if (closedPort !== undefined)
    return {
      headline: t("workspace.previewPortClosed", { port: closedPort }),
      detail: t("workspace.previewPortClosedDetail"),
    };
  const { attempt, app } = input;
  const processCause = appProcessCause(app?.process);
  if (input.phase === "failed") return failedStatus(input, processCause);
  if (attempt?.state === "starting" || attempt?.state === "paused")
    return {
      headline: t(
        attempt.state === "starting"
          ? "workspace.previewStartingHeadline"
          : "workspace.previewResumingHeadline",
      ),
      detail: t("workspace.previewStartingDetail"),
    };
  if (processCause)
    return {
      headline: app?.port
        ? t("workspace.previewWaitingPort", { port: app.port })
        : t("workspace.previewWaitingGeneric"),
      cause: processCause,
    };
  if (input.waited >= 30_000)
    return {
      headline: app?.port
        ? t("workspace.previewDelayedPort", { port: app.port })
        : t("workspace.previewDelayedGeneric"),
      detail: t("workspace.previewDelayedDetail"),
    };
  return app?.port
    ? {
        headline: t("workspace.previewWaitingPort", { port: app.port }),
        detail: t("workspace.previewEnvRunningWaiting"),
      }
    : { headline: t("workspace.previewOpeningHeadline") };
}

export const appResponseNotice = (status: number | undefined, app: PreviewStatusInput["app"]) =>
  status && status >= 500
    ? t("workspace.previewAppHttpNotice", {
        portSuffix: app?.port ? ` (:${app.port})` : "",
        status,
      })
    : undefined;

export function parsePreviewBridgeMessage(raw: unknown) {
  if (!raw || typeof raw !== "object") return undefined;
  const d = raw as Record<string, unknown>;
  if (
    d["type"] === "kabiro-preview-location" &&
    typeof d["path"] === "string" &&
    d["path"].startsWith("/")
  )
    return { kind: "location" as const, path: d["path"] };
  if (d["type"] === "kabiro-preview-document-failed")
    return { kind: "failed" as const, retryable: d["retryable"] === true };
  if (d["type"] === "kabiro-preview-document-ready")
    return {
      kind: "ready" as const,
      status: typeof d["status"] === "number" ? d["status"] : undefined,
    };
  return undefined;
}
