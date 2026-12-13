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
  setDraft: (next: ReviewDraftState | ((prev: ReviewDraftState) => ReviewDraftState)) => void;
  getComposerPhase: () => ComposerPhase;
  setComposerPhase: (next: ComposerPhase | ((prev: ComposerPhase) => ComposerPhase)) => void;
  setBusyAction: (next: ReviewBusyAction | ((prev: ReviewBusyAction) => ReviewBusyAction)) => void;
  setBanner: (next: ReviewBannerState | ((prev: ReviewBannerState) => ReviewBannerState)) => void;
  refresh: () => Promise<void>;
  onCaptureCleared: () => void;
};

export function mountReviewScope(
  ctx: PanelCommandContext,
  options: {
    key: string;
    compact: boolean;
    getSelectedScenario: () => string;
    setSelectedScenario: (next: string) => void;
    setResolvedOpen: (open: boolean) => void;
    getRecordingID: () => string | undefined;
    getStage: () => RecordingStageHandle | undefined;
    clearStage: () => void;
  },
) {
  ctx.tracker.advanceScope();
  options.clearStage();
  options.setResolvedOpen(false);
  const retained = getRetainedReviewView(options.key);
  ctx.setDraft(
    retained
      ? { body: retained.body, kind: retained.kind, replies: retained.replies }
      : { body: "", kind: "thread", replies: {} },
  );
  ctx.setComposerPhase(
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
  ctx.setBusyAction(null);
  ctx.setBanner({ error: "", notice: "" });

  return () => {
    const draft = ctx.getDraft();
    const composerPhase = ctx.getComposerPhase();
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
    ctx.tracker.invalidateScope();
    options.getStage()?.pause();
  };
}

async function runReviewFlight<R>(
  ctx: PanelCommandContext,
  action: Exclude<ReviewBusyAction, null>,
  fallbackError: string,
  work: (epoch: number) => Promise<R>,
  options?: { clearBanner?: boolean; onError?: (cause: unknown) => void },
): Promise<{ ok: true; value: R } | { ok: false }> {
  if (!ctx.tracker.beginFlight()) return { ok: false };
  if (options?.clearBanner) ctx.setBanner({ error: "", notice: "" });
  const epoch = ctx.tracker.epoch();
  ctx.setBusyAction(action);
  try {
    const value = await work(epoch);
    if (!ctx.tracker.isCurrent(epoch)) return { ok: false };
    return { ok: true, value };
  } catch (cause) {
    if (ctx.tracker.isCurrent(epoch)) {
      options?.onError?.(cause);
      ctx.setBanner((prev) => ({
        ...prev,
        error: cause instanceof Error ? plainErrorMessage(cause.message) : fallbackError,
      }));
    }
    return { ok: false };
  } finally {
    ctx.tracker.endFlight(epoch);
    if (ctx.tracker.isCurrent(epoch)) {
      ctx.setBusyAction((prev) => (prev === action ? null : prev));
    }
  }
}

export async function executeReviewCommand(
  ctx: PanelCommandContext,
  action: "feedback" | "update" | "send",
  input: unknown,
): Promise<boolean> {
  const result = await runReviewFlight(
    ctx,
    action,
    t("workspace.reviewSaveFailedRetry"),
    async (epoch) => {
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
        ctx.setBanner((prev) => ({ ...prev, notice: t("workspace.reviewFeedbackSavedNotice") }));
      } else if (action === "send") {
        ctx.setBanner((prev) => ({
          ...prev,
          notice: t("workspace.reviewRevisionRequestedNotice"),
        }));
      }
      await ctx.refresh().catch(() => {
        if (ctx.tracker.isCurrent(epoch)) {
          ctx.setBanner((prev) => ({ ...prev, error: t("workspace.reviewSavedRefreshFailed") }));
        }
      });
      // Notify inbox client outside review/ so it can wake its feed immediately.
      window.dispatchEvent(new CustomEvent("kabiro-review-changed", { detail: changeID }));
      return true;
    },
    {
      clearBanner: true,
      onError: (cause) => {
        if (cause instanceof APIRequestError && cause.status >= 400 && cause.status < 500) {
          void ctx.refresh().catch(() => {});
        }
      },
    },
  );
  return result.ok && result.value;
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
    ctx.setBanner((prev) => ({ ...prev, notice: t("workspace.reviewContextImageFailed") }));
    return undefined;
  }
}

export async function submitReviewFeedback(ctx: PanelCommandContext, event: SubmitEvent) {
  event.preventDefault();
  if (!ctx.getDraft().body.trim() || ctx.tracker.isInFlight()) return;
  const frozen = ctx.getComposerPhase().capture;
  let annotation: unknown;
  if (frozen) {
    const prepared = await runReviewFlight(
      ctx,
      "uploading",
      t("workspace.reviewFrameSaveFailed"),
      async () => buildFeedbackAnnotation(frozen, await uploadCapturedStill(ctx, frozen)),
    );
    if (!prepared.ok) return;
    annotation = prepared.value;
  }
  const submitted = ctx.getDraft();
  if (
    await executeReviewCommand(ctx, "feedback", {
      commandId: crypto.randomUUID(),
      kind: submitted.kind,
      body: submitted.body,
      ...(annotation ? { annotation } : {}),
    })
  ) {
    ctx.setDraft((prev) => ({ ...prev, body: "" }));
  }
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
