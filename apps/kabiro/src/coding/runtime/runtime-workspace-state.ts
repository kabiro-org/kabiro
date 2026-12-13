import { t } from "../../app/i18n/client";
import { type WorkspaceTab, workspaceTabRuntimeURL } from "../../shared/workspace-tabs";
import type { AppPreview, RuntimeAttempt } from "./contracts";

export function retryableMainPreview(attempt: RuntimeAttempt | undefined, projectID: string) {
  return Boolean(
    attempt?.projectId === projectID &&
      attempt.runtimeKind === "staging" &&
      attempt.currentStaging &&
      ["failed", "stopped"].includes(attempt.state),
  );
}

const RECONNECTING_STATES = new Set(["starting", "ready"]);
const RECONNECTING_FAILURES = new Set([
  "parent connector reconnecting",
  "child connector reconnecting",
  "Waiting for runtime connectors",
]);

export function runtimeReconnecting(attempt: RuntimeAttempt | undefined) {
  return Boolean(
    attempt &&
      RECONNECTING_STATES.has(attempt.state) &&
      attempt.failure &&
      RECONNECTING_FAILURES.has(attempt.failure),
  );
}

export function runtimeWorkspaceURL(
  tab: WorkspaceTab,
  projectID: string,
  attempts: readonly RuntimeAttempt[],
  attachedURL?: string,
  previews: readonly AppPreview[] = [],
  active = true,
  prewarm = false,
) {
  const attempt = attempts.find(
    (candidate) => candidate.id === tab.attemptID && candidate.projectId === projectID,
  );
  const canPrewarmReadyStaging =
    prewarm &&
    tab.view === "preview" &&
    attempt?.runtimeKind === "staging" &&
    attempt.state === "ready" &&
    (!tab.appChannel ||
      previews.some(
        (preview) =>
          preview.attemptID === tab.attemptID &&
          preview.projectID === projectID &&
          preview.channel === tab.appChannel &&
          preview.state === "ready",
      ));
  if (!active && !attachedURL && !canPrewarmReadyStaging) return undefined;
  const projection = previews.find(
    (preview) =>
      preview.attemptID === tab.attemptID &&
      preview.projectID === projectID &&
      preview.channel === tab.appChannel,
  );
  const state = attempt?.state ?? projection?.state;
  const available =
    state &&
    (["ready", "pausing", "paused", "resuming"].includes(state) ||
      (runtimeReconnecting(attempt) && attachedURL === workspaceTabRuntimeURL(tab, true)));
  if (available && tab.view === "preview" && tab.appChannel && projection)
    return workspaceTabRuntimeURL(tab, true);
  if (!attempt) return undefined;
  if (tab.view !== "preview") return undefined;
  const development = attempt.runtimeKind === "personal" || attempt.runtimeKind === "ticket";
  if (tab.appChannel ? !development || !attempt.workspaceId : attempt.runtimeKind !== "staging")
    return undefined;
  const url = workspaceTabRuntimeURL(tab, true);
  const paused = ["pausing", "paused", "resuming"].includes(attempt.state);
  return attempt.state === "ready" ||
    paused ||
    (runtimeReconnecting(attempt) && attachedURL === url)
    ? url
    : undefined;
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

// Menu detail for a recorded compute state. Unknown states stay readable instead of raw.
export function runtimeStateLabel(state: string | undefined) {
  if (!state) return "Preparing";
  return runtimeStateLabels[state] ?? `${state.charAt(0).toUpperCase()}${state.slice(1)}`;
}

type PreviewStatusInput = {
  attempt?: Pick<RuntimeAttempt, "state" | "failure" | "computeWait"> | undefined;
  app?: Pick<AppPreview, "label" | "port" | "process" | "state"> | undefined;
  // Time in the current wait, in milliseconds.
  waited: number;
  phase: "loading" | "failed";
  // Kabiro's own proxy answered 502/503/504 for the first document.
  unreachable?: boolean;
  delayedAfter?: number;
};

type PreviewStatus = { headline: string; detail?: string; cause?: string };

const starting = ["create-intended", "starting"];
const asleep = ["pausing", "paused", "resuming"];

export const restoreUnknownHeadline = "Couldn't confirm that the paused preview resumed.";
export const restoreUnknownDetail =
  "We left the paused preview untouched, and your files are safe.";

// Native restore and build failures can carry whole log excerpts and host paths.
// Show the recorded cause up to a readable bound; the full text stays in the record.
export function boundedCause(cause: string, limit = 240) {
  const text = cause.replace(/\s+/g, " ").trim();
  if (text.length <= limit) return text;
  const cut = text.slice(0, limit);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), limit - 40))}…`;
}

function appName(app: PreviewStatusInput["app"]) {
  return app?.port
    ? t("workspace.previewAppOnPort", { port: app.port })
    : t("workspace.previewAppGeneric");
}

export function appProcessCause(process: AppPreview["process"]) {
  if (!process) return undefined;
  if (process.state === "failed" || process.state === "stopped")
    return process.exitCode === undefined
      ? t("workspace.previewProcessNotRunning")
      : t("workspace.previewProcessExited", { code: process.exitCode });
  return undefined;
}

function failedPreviewCause(input: PreviewStatusInput, processCause: string | undefined): string {
  if (processCause) return processCause;
  const { attempt, app } = input;
  if (attempt?.failure) return boundedCause(attempt.failure);
  if (attempt && starting.includes(attempt.state)) return t("workspace.previewStillStarting");
  if (input.unreachable) return t("workspace.previewNoAnswer", { app: appName(app) });
  return t("workspace.previewRefused");
}

function failedPreviewStatus(
  input: PreviewStatusInput,
  processCause: string | undefined,
): PreviewStatus {
  const { attempt } = input;
  const cause = failedPreviewCause(input, processCause);
  // An unknown restore outcome stays untouched: reloading cannot settle it.
  if (attempt?.state === "resuming" && attempt.failure)
    return {
      headline: t("workspace.previewCouldNotOpen"),
      cause,
      detail: t("workspace.previewRestoreUnknownDetail"),
    };
  return {
    headline: t("workspace.previewCouldNotOpen"),
    cause,
    detail: processCause
      ? t("workspace.previewReloadCrashDetail")
      : t("workspace.previewReloadRetryDetail"),
  };
}

function loadingPreviewStatus(
  input: PreviewStatusInput,
  processCause: string | undefined,
  delayedAfter: number,
): PreviewStatus {
  const { attempt, app } = input;
  if (attempt?.computeWait)
    return {
      headline: t("workspace.runtimeWaitingForWorkspace"),
    };
  if (attempt && starting.includes(attempt.state))
    return {
      headline: t("workspace.previewStartingHeadline"),
      detail: t("workspace.previewStartingDetail"),
    };
  // Opening a paused Workspace resumes it. Its App has not been asked yet.
  if (attempt && asleep.includes(attempt.state))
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
  if (input.waited >= delayedAfter)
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

// Names only what Kabiro recorded. A page the App itself serves, including its
// own 5xx page, is the App's answer and never a Kabiro failure.
export function previewStatus(input: PreviewStatusInput): PreviewStatus {
  const delayedAfter = input.delayedAfter ?? 30_000;
  const processCause = appProcessCause(input.app?.process);
  if (input.phase === "failed") return failedPreviewStatus(input, processCause);
  return loadingPreviewStatus(input, processCause, delayedAfter);
}

export function appResponseNotice(status: number | undefined, app: PreviewStatusInput["app"]) {
  if (!status || status < 500) return undefined;
  return t("workspace.previewAppHttpNotice", {
    portSuffix: app?.port ? ` (:${app.port})` : "",
    status,
  });
}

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

export function buildPreviewVncURL(attemptID: string) {
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${location.host}/runtime/${encodeURIComponent(attemptID)}/desktop/vnc`;
}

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
    // Cross-origin isolated App documents are unreadable from Kabiro's origin.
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
