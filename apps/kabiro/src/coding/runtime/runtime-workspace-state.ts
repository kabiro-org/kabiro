import { t } from "../../app/i18n/client";
import type { AppPreview, RuntimeAttempt } from "./contracts";

export type PreviewPaneTarget = {
  readonly id?: string | undefined;
  readonly attemptID?: string | undefined;
  readonly appChannel?: string | undefined;
  readonly preparationFailure?: string | undefined;
};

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
  Boolean(
    attempt &&
      (attempt.state === "reconnecting" ||
        (attempt.state === "starting" && Boolean(attempt.readyAt) && !attempt.failure)),
  );

export const postIframeMessage = (
  frame: HTMLIFrameElement | undefined,
  origin: string | undefined,
  payload: Record<string, unknown>,
) => {
  if (origin) frame?.contentWindow?.postMessage(payload, origin);
};

export function subscribeIframeMessages(
  getFrame: () => HTMLIFrameElement | undefined,
  getOrigin: () => string | undefined,
  onMessage: (data: unknown, event: MessageEvent<unknown>) => void,
) {
  const receive = (event: MessageEvent<unknown>) => {
    const origin = getOrigin();
    if (origin && event.origin === origin && event.source === getFrame()?.contentWindow)
      onMessage(event.data, event);
  };
  window.addEventListener("message", receive);
  return () => window.removeEventListener("message", receive);
}

export function runtimeWorkspaceURL(
  target: PreviewPaneTarget,
  projectID: string,
  attempts: readonly RuntimeAttempt[],
  attachedURL?: string,
  previews: readonly AppPreview[] = [],
  active = true,
  prewarm = false,
) {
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

export function parsePreviewBridgeMessage(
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
  const d = event.data as Record<string, unknown>;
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
