import { z } from "zod";
import {
  feedbackCreateInput,
  feedbackDispatchInput,
  feedbackUpdateInput,
  type ReviewFeedback,
  type VisualReview,
} from "#domain/review";
import { t } from "../../app/i18n/client";
import {
  createReviewFeedback,
  sendReviewRevision,
  updateReviewFeedback,
} from "../../platform/server-functions/coding";
import { serverCall } from "../../platform/server-functions/result";
import { APIRequestError, protocolRequest } from "../../shared/api-client";
import { plainErrorMessage } from "../../shared/command-error";
import {
  buildFeedbackAnnotation,
  type ComposerPhase,
  getRetainedReviewView,
  type ReviewBannerState,
  type ReviewBusyAction,
  type ReviewDraftState,
  type ReviewSessionTracker,
  saveRetainedReviewView,
} from "./panel-state";
import type { RecordingStageHandle } from "./player-controls";

// HTML media needs authenticated, range-capable URLs. Exact JPEG uploads
// retain their HTTP boundary; Review decisions do not.
export function reviewMediaURL(changeID: string, mediaID: string) {
  return `/api/changes/${changeID}/review/media/${mediaID}`;
}

async function uploadReviewStill(
  changeID: string,
  input: { id: string; frame: Blob; context: unknown },
) {
  const form = new FormData();
  form.set("id", input.id);
  form.set("frame", input.frame, "frame.jpg");
  form.set("context", JSON.stringify(input.context));
  return protocolRequest(
    z.object({ id: z.uuid(), page: z.string().optional() }),
    `/api/changes/${changeID}/review/stills`,
    { method: "POST", body: form },
  );
}

export type PanelCommandContext = {
  changeID: () => string;
  compact: () => boolean;
  tracker: ReviewSessionTracker;
  getDraft: () => ReviewDraftState;
  setDraft: (updater: (prev: ReviewDraftState) => ReviewDraftState) => void;
  getComposerPhase: () => ComposerPhase;
  setComposerPhase: (updater: (prev: ComposerPhase) => ComposerPhase) => void;
  setBusyAction: (next: ReviewBusyAction | ((prev: ReviewBusyAction) => ReviewBusyAction)) => void;
  setBanner: (next: ReviewBannerState | ((prev: ReviewBannerState) => ReviewBannerState)) => void;
  refresh: (fresh?: boolean) => Promise<void>;
  onCaptureCleared: () => void;
};

export function mountReviewScope(options: {
  key: string;
  changeID: string;
  compact: boolean;
  isActive: () => boolean;
  tracker: ReviewSessionTracker;
  getDraft: () => ReviewDraftState;
  setDraft: (next: ReviewDraftState) => void;
  getComposerPhase: () => ComposerPhase;
  setComposerPhase: (next: ComposerPhase) => void;
  getSelectedScenario: () => string;
  setSelectedScenario: (next: string) => void;
  setBusyAction: (next: ReviewBusyAction) => void;
  setBanner: (next: ReviewBannerState | ((prev: ReviewBannerState) => ReviewBannerState)) => void;
  setResolvedOpen: (open: boolean) => void;
  getRecordingID: () => string | undefined;
  getStage: () => RecordingStageHandle | undefined;
  clearStage: () => void;
  refresh: (fresh?: boolean, changeID?: string) => Promise<void>;
}) {
  const scopeEpoch = options.tracker.advanceScope();
  options.clearStage();
  options.setResolvedOpen(false);
  const retained = getRetainedReviewView(options.key);
  options.setDraft(
    retained
      ? { body: retained.body, kind: retained.kind, replies: retained.replies }
      : { body: "", kind: "thread", replies: {} },
  );
  options.setComposerPhase(
    retained
      ? retained.marking && retained.capture
        ? { kind: "marking", position: retained.position, capture: retained.capture }
        : {
            kind: retained.composing ? "open" : "closed",
            position: retained.position,
            capture: retained.capture,
          }
      : { kind: options.compact ? "open" : "closed", position: { x: 12, y: 12 } },
  );
  options.setSelectedScenario(retained?.scenario ?? "");
  options.setBusyAction(null);
  options.setBanner({ error: "", notice: "" });

  void options.refresh(false, options.changeID).catch(() => {
    if (options.tracker.isCurrent(scopeEpoch))
      options.setBanner((prev) => ({
        ...prev,
        error: t("workspace.reviewLoadFailed"),
      }));
  });
  const changed = (event: Event) => {
    if ((event as CustomEvent<string>).detail === options.changeID && options.isActive())
      void options.refresh(true).catch(() => {});
  };
  window.addEventListener("kabiro-review-changed", changed);
  return () => {
    const draft = options.getDraft();
    const composerPhase = options.getComposerPhase();
    const recordingID = options.getRecordingID();
    saveRetainedReviewView(options.key, {
      body: draft.body,
      kind: draft.kind,
      ...(composerPhase.capture ? { capture: composerPhase.capture } : {}),
      time: options.getStage()?.currentTime() ?? 0,
      ...(recordingID ? { recordingID } : {}),
      scenario: options.getSelectedScenario(),
      composing: composerPhase.kind === "open",
      marking: composerPhase.kind === "marking",
      position: composerPhase.position,
      replies: draft.replies,
    });
    options.tracker.invalidateScope();
    options.getStage()?.pause();
    window.removeEventListener("kabiro-review-changed", changed);
  };
}

export async function executeReviewCommand(
  ctx: PanelCommandContext,
  action: "feedback" | "update" | "send",
  input: unknown,
): Promise<boolean> {
  if (!ctx.tracker.beginFlight()) return false;
  const setError = (error: string) => ctx.setBanner((prev) => ({ ...prev, error }));
  const setNotice = (notice: string) => ctx.setBanner((prev) => ({ ...prev, notice }));
  ctx.setBanner({ error: "", notice: "" });
  const epoch = ctx.tracker.epoch();
  ctx.setBusyAction(action);
  try {
    const changeID = ctx.changeID();
    if (action === "feedback") {
      await serverCall(
        createReviewFeedback({ data: [changeID, feedbackCreateInput.parse(input)] }),
      );
    } else if (action === "update") {
      await serverCall(
        updateReviewFeedback({ data: [changeID, feedbackUpdateInput.parse(input)] }),
      );
    } else {
      await serverCall(
        sendReviewRevision({ data: [changeID, feedbackDispatchInput.parse(input)] }),
      );
    }
    if (!ctx.tracker.isCurrent(epoch)) return false;
    if (action === "feedback") {
      ctx.setDraft((prev) => ({ ...prev, body: "", kind: "thread" }));
      ctx.setComposerPhase((prev) => ({
        kind: ctx.compact() ? "open" : "closed",
        position: prev.position,
      }));
      ctx.onCaptureCleared();
      setNotice(t("workspace.reviewFeedbackSavedNotice"));
    } else if (action === "send") {
      setNotice(t("workspace.reviewRevisionRequestedNotice"));
    }
    await ctx.refresh(true).catch(() => {
      if (ctx.tracker.isCurrent(epoch)) setError(t("workspace.reviewSavedRefreshFailed"));
    });
    window.dispatchEvent(new CustomEvent("kabiro-review-changed", { detail: changeID }));
    return true;
  } catch (cause) {
    if (ctx.tracker.isCurrent(epoch)) {
      if (cause instanceof APIRequestError && cause.status >= 400 && cause.status < 500)
        void ctx.refresh(true).catch(() => {});
      setError(
        cause instanceof Error
          ? plainErrorMessage(cause.message)
          : t("workspace.reviewSaveFailedRetry"),
      );
    }
    return false;
  } finally {
    ctx.tracker.endFlight(epoch);
    if (ctx.tracker.isCurrent(epoch)) ctx.setBusyAction(null);
  }
}

async function uploadCapturedStill(
  ctx: PanelCommandContext,
  frozen: NonNullable<ComposerPhase["capture"]>,
): Promise<{ id: string; page?: string | undefined } | undefined> {
  if (!frozen.frame) return undefined;
  try {
    return await uploadReviewStill(ctx.changeID(), {
      id: frozen.id,
      frame: frozen.frame,
      context: frozen.context,
    });
  } catch (cause) {
    if (frozen.context.source === "recording") throw cause;
    ctx.setBanner((prev) => ({
      ...prev,
      notice: t("workspace.reviewContextImageFailed"),
    }));
    return undefined;
  }
}

async function prepareCapturedAnnotation(
  ctx: PanelCommandContext,
  epoch: number,
  frozen: NonNullable<ComposerPhase["capture"]>,
): Promise<{ ok: true; annotation: unknown } | { ok: false }> {
  if (!ctx.tracker.beginFlight()) return { ok: false };
  ctx.setBusyAction("uploading");
  try {
    const media = await uploadCapturedStill(ctx, frozen);
    if (!ctx.tracker.isCurrent(epoch)) return { ok: false };
    return { ok: true, annotation: buildFeedbackAnnotation(frozen, media) };
  } catch (cause) {
    if (ctx.tracker.isCurrent(epoch))
      ctx.setBanner((prev) => ({
        ...prev,
        error:
          cause instanceof Error
            ? plainErrorMessage(cause.message)
            : t("workspace.reviewFrameSaveFailed"),
      }));
    return { ok: false };
  } finally {
    ctx.tracker.endFlight(epoch);
    if (ctx.tracker.isCurrent(epoch))
      ctx.setBusyAction((prev) => (prev === "uploading" ? null : prev));
  }
}

export async function submitReviewFeedback(ctx: PanelCommandContext, event: SubmitEvent) {
  event.preventDefault();
  if (!ctx.getDraft().body.trim() || ctx.tracker.isInFlight()) return;
  const epoch = ctx.tracker.epoch();
  const frozen = ctx.getComposerPhase().capture;
  let annotation: unknown;
  if (frozen) {
    const prepared = await prepareCapturedAnnotation(ctx, epoch, frozen);
    if (!prepared.ok) return;
    annotation = prepared.annotation;
  }
  const submitted = ctx.getDraft();
  if (
    await executeReviewCommand(ctx, "feedback", {
      commandId: crypto.randomUUID(),
      kind: submitted.kind,
      body: submitted.body,
      ...(annotation ? { annotation } : {}),
    })
  )
    ctx.setDraft((prev) => ({ ...prev, body: "" }));
}

export async function focusFeedbackEntry(
  item: ReviewFeedback,
  view: VisualReview | undefined,
  stage: RecordingStageHandle | undefined,
  surface: HTMLElement | undefined,
  onOpenResolved?: () => void,
) {
  stage?.pause();
  await stage?.exitFullscreen();
  const annotation = item.annotation;
  if (annotation?.source === "recording" && annotation.recordingId === view?.recording?.id) {
    stage?.pause();
    stage?.seek(annotation.timestampMs / 1000);
  }
  if (item.state === "resolved") {
    onOpenResolved?.();
    await new Promise<void>((resolve) =>
      typeof requestAnimationFrame === "function"
        ? requestAnimationFrame(() => resolve())
        : queueMicrotask(resolve),
    );
  }
  const entry = surface?.querySelector<HTMLElement>(`#review-feedback-${item.id}`);
  entry?.scrollIntoView({ block: "nearest" });
  entry?.focus({ preventScroll: true });
}

export function seekFeedbackOnStage(
  item: ReviewFeedback,
  recordingID: string | undefined,
  stage: RecordingStageHandle | undefined,
) {
  const annotation = item.annotation;
  if (annotation?.source !== "recording" || annotation.recordingId !== recordingID || !stage)
    return;
  stage.pause();
  stage.seek(annotation.timestampMs / 1000);
  stage.scrollIntoView();
}
