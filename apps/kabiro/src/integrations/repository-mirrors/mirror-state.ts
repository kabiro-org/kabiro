import type { RepositoryMirror } from "#domain/project";
import { formatDateTime, t } from "../../app/i18n/client";

export type MirrorDraftState = {
  open: boolean;
  target: string;
  username: string;
  token: string;
  confirmed: boolean;
};

export function emptyMirrorDraft(open = false): MirrorDraftState {
  return { open, target: "", username: "", token: "", confirmed: false };
}

export function clearMirrorToken(draft: MirrorDraftState): MirrorDraftState {
  return draft.token ? { ...draft, token: "" } : draft;
}

export function formatMirrorTimestamp(value: string | null): string {
  return value ? formatDateTime(value) : t("settingsOps.mirrorNoAttempt");
}

export function describeMirrorStatus(mirror: RepositoryMirror): string {
  if (!mirror.lastAttempt) return t("settingsOps.mirrorStatusNone");
  return mirror.failed
    ? t("settingsOps.mirrorStatusFailed")
    : t("settingsOps.mirrorStatusSucceeded");
}
