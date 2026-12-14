import { t } from "../../app/i18n/client";
import { type WorkspaceTab, workspaceTabRuntimeURL } from "../../shared/workspace-tabs";
import {
  type AppPreview,
  isRuntimeAsleepState,
  isRuntimeStartingState,
  type RuntimeAttempt,
} from "./contracts";

export const retryableMainPreview = (attempt: RuntimeAttempt | undefined, projectID: string) =>
  Boolean(
    attempt?.projectId === projectID &&
      attempt.runtimeKind === "staging" &&
      attempt.currentStaging &&
      ["failed", "stopped"].includes(attempt.state),
  );

const RECONNECTING_STATES = new Set(["starting", "ready"]);
const RECONNECTING_FAILURES = new Set([
  "parent connector reconnecting",
  "child connector reconnecting",
  "Waiting for runtime connectors",
]);

export const runtimeReconnecting = (attempt: RuntimeAttempt | undefined) =>
  Boolean(
    attempt &&
      RECONNECTING_STATES.has(attempt.state) &&
      attempt.failure &&
      RECONNECTING_FAILURES.has(attempt.failure),
  );

export function runtimeWorkspaceURL(
  tab: WorkspaceTab,
  projectID: string,
  attempts: readonly RuntimeAttempt[],
  attachedURL?: string,
  previews: readonly AppPreview[] = [],
  active = true,
  prewarm = false,
) {
  if (tab.view !== "preview") return undefined;
  const attempt = attempts.find((c) => c.id === tab.attemptID && c.projectId === projectID);
  const projection = previews.find(
    (p) =>
      p.attemptID === tab.attemptID && p.projectID === projectID && p.channel === tab.appChannel,
  );
  const canPrewarmReadyStaging =
    prewarm &&
    attempt?.runtimeKind === "staging" &&
    attempt.state === "ready" &&
    (!tab.appChannel || projection?.state === "ready");
  if (!active && !attachedURL && !canPrewarmReadyStaging) return undefined;
  const url = workspaceTabRuntimeURL(tab, true);
  const isAvailable = (state: string | undefined) =>
    Boolean(
      state &&
        (state === "ready" ||
          isRuntimeAsleepState(state) ||
          (runtimeReconnecting(attempt) && attachedURL === url)),
    );
  if (tab.appChannel && projection && isAvailable(attempt?.state ?? projection.state)) return url;
  if (!attempt) return undefined;
  const development = attempt.runtimeKind === "personal" || attempt.runtimeKind === "ticket";
  if (tab.appChannel ? !development || !attempt.workspaceId : attempt.runtimeKind !== "staging")
    return undefined;
  return isAvailable(attempt.state) ? url : undefined;
}

const runtimeStateLabels: Record<string, string> = {
  "create-intended": "Starting",
  starting: "Starting",
  ready: "Running",
  pausing: "Pausing",
  paused: "Paused",
  resuming: "Resuming",
  stopping: "Stopping",
  stopped: "Stopped",
  failed: "Failed",
};

export const runtimeStateLabel = (state: string | undefined) =>
  !state
    ? "Preparing"
    : (runtimeStateLabels[state] ?? `${state.charAt(0).toUpperCase()}${state.slice(1)}`);

type PreviewStatusInput = {
  attempt?: Pick<RuntimeAttempt, "state" | "failure" | "computeWait"> | undefined;
  app?: Pick<AppPreview, "label" | "port" | "process" | "state"> | undefined;
  waited: number;
  phase: "loading" | "failed";
  unreachable?: boolean;
  delayedAfter?: number;
};
type PreviewStatus = { headline: string; detail?: string; cause?: string };

export const restoreUnknownHeadline = "Couldn't confirm that the paused preview resumed.";
export const restoreUnknownDetail =
  "We left the paused preview untouched, and your files are safe.";

export function boundedCause(cause: string, limit = 240) {
  const text = cause.replace(/\s+/g, " ").trim();
  if (text.length <= limit) return text;
  const cut = text.slice(0, limit);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), limit - 40))}…`;
}

export function appProcessCause(process: AppPreview["process"]) {
  if (!process || (process.state !== "failed" && process.state !== "stopped")) return undefined;
  return process.exitCode === undefined
    ? t("workspace.previewProcessNotRunning")
    : t("workspace.previewProcessExited", { code: process.exitCode });
}

function failedPreviewStatus(
  input: PreviewStatusInput,
  processCause: string | undefined,
): PreviewStatus {
  const { attempt, app } = input;
  const cause =
    processCause ??
    (attempt?.failure
      ? boundedCause(attempt.failure)
      : isRuntimeStartingState(attempt?.state)
        ? t("workspace.previewStillStarting")
        : input.unreachable
          ? t("workspace.previewNoAnswer", {
              app: app?.port
                ? t("workspace.previewAppOnPort", { port: app.port })
                : t("workspace.previewAppGeneric"),
            })
          : t("workspace.previewRefused"));
  return {
    headline: t("workspace.previewCouldNotOpen"),
    cause,
    detail:
      attempt?.state === "resuming" && attempt.failure
        ? t("workspace.previewRestoreUnknownDetail")
        : processCause
          ? t("workspace.previewReloadCrashDetail")
          : t("workspace.previewReloadRetryDetail"),
  };
}

export function previewStatus(input: PreviewStatusInput): PreviewStatus {
  const { attempt, app } = input;
  const processCause = appProcessCause(app?.process);
  if (input.phase === "failed") return failedPreviewStatus(input, processCause);
  if (attempt?.computeWait) return { headline: t("workspace.runtimeWaitingForWorkspace") };
  if (isRuntimeStartingState(attempt?.state))
    return {
      headline: t("workspace.previewStartingHeadline"),
      detail: t("workspace.previewStartingDetail"),
    };
  if (isRuntimeAsleepState(attempt?.state))
    return {
      headline: t("workspace.previewResumingHeadline"),
      detail: t("workspace.previewStartingDetail"),
    };
  if (processCause)
    return {
      headline: app?.port
        ? t("workspace.previewWaitingPort", { port: app.port })
        : t("workspace.previewWaitingGeneric"),
      cause: processCause,
    };
  if (input.waited >= (input.delayedAfter ?? 30_000))
    return {
      headline: app?.port
        ? t("workspace.previewDelayedPort", { port: app.port })
        : t("workspace.previewDelayedGeneric"),
      detail: t("workspace.previewDelayedDetail"),
    };
  if (!app?.port) return { headline: t("workspace.previewOpeningHeadline") };
  return {
    headline: t("workspace.previewWaitingPort", { port: app.port }),
    detail: t("workspace.previewEnvRunningWaiting"),
  };
}

export const appResponseNotice = (status: number | undefined, app: PreviewStatusInput["app"]) =>
  !status || status < 500
    ? undefined
    : t("workspace.previewAppHttpNotice", {
        portSuffix: app?.port ? ` (:${app.port})` : "",
        status,
      });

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

export const buildPreviewVncURL = (attemptID: string) =>
  `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}/runtime/${encodeURIComponent(attemptID)}/desktop/vnc`;

export function isFailedRuntimeAccessFrame(iframe: HTMLIFrameElement | undefined): boolean {
  try {
    const doc = iframe?.contentDocument;
    return Boolean(
      doc &&
        doc.location.origin === location.origin &&
        doc.location.pathname === "/api/runtime-access" &&
        doc.contentType === "application/json",
    );
  } catch {
    return false;
  }
}

export function createAutoRetry(delays: readonly number[]) {
  let count = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancel = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
  return {
    get count() {
      return count;
    },
    cancel,
    reset() {
      cancel();
      count = 0;
    },
    schedule(run: () => void) {
      cancel();
      const delay = delays[count];
      if (delay === undefined) return false;
      timer = setTimeout(() => {
        timer = undefined;
        count++;
        run();
      }, delay);
      return true;
    },
  };
}
