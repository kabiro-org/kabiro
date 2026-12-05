import type { ReleaseSettingsView } from "#domain/project/release";
import { formatDate, type TranslationKey, t } from "../i18n/client";

export type Release = ReleaseSettingsView["releases"][number];
export type ReleaseGrant = ReleaseSettingsView["access"][number];
export type ReleasePanel = "versions" | "access";

export type ReleaseDialog =
  | { kind: "none" }
  | {
      kind: "confirm-publish";
      version: string;
      commitSHA: string;
      notes: string;
      commandID: string;
    }
  | { kind: "confirm-end"; releaseID: string }
  | { kind: "confirm-rotate"; grantID: string; commandID: string }
  | { kind: "confirm-revoke"; grantID: string }
  | { kind: "show-credential"; username: string; token: string | null; revealed: boolean };

export type ReleaseCommandState =
  | { kind: "idle" }
  | { kind: "busy" }
  | { kind: "error"; message: string }
  | { kind: "notice"; message: string };

export type AccessCommand = { commandID: string; name: string; scope: "git" | "packages" };

const stateLabelKeys: Record<Release["state"], TranslationKey> = {
  pending: "settingsOps.releaseStatePending",
  dispatching: "settingsOps.releaseStateDispatching",
  running: "settingsOps.releaseStateRunning",
  checking: "settingsOps.releaseStateChecking",
  publishing: "settingsOps.releaseStatePublishing",
  published: "settingsOps.releaseStatePublished",
  failed: "settingsOps.releaseStateFailed",
  uncertain: "settingsOps.releaseStateUncertain",
};

export const releaseStatus = (release: Release) => {
  const status = t(stateLabelKeys[release.state]);
  return release.endedAt ? t("settingsOps.releaseStatusEnded", { status }) : status;
};

export const releaseDateLabel = (value: string) =>
  formatDate(value, {
    day: "numeric",
    month: "short",
    year: "numeric",
  });

export function focusDecision(trigger: HTMLElement) {
  const entry = trigger.closest("li, dialog");
  queueMicrotask(() => {
    const decision = entry?.querySelector<HTMLElement>(".release-confirmation");
    decision?.querySelector<HTMLElement>("h4")?.focus();
    decision?.scrollIntoView({ block: "nearest" });
  });
}
