import { t } from "./i18n/client";
import type { AppPreview, RuntimeAttempt } from "./runtime/contracts";

export type PreviewStatusInput = {
  attempt?: Pick<RuntimeAttempt, "state" | "failure" | "computeWait"> | undefined;
  app?: Pick<AppPreview, "label" | "port" | "process" | "state"> | undefined;
  // Time in the current wait, in milliseconds.
  waited: number;
  phase: "loading" | "failed";
  // Kabiro's own proxy answered 502/503/504 for the first document.
  unreachable?: boolean;
  delayedAfter?: number;
};

export type PreviewStatus = { headline: string; detail?: string; cause?: string };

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
