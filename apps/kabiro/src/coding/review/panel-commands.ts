import { z } from "zod";
import type { ReviewFeedback, VisualReview } from "#domain/conversation/visual-review";
import { APIRequestError, protocolRequest } from "../../shared/api-client";
import { plainErrorMessage } from "../../shared/command-error";
import { t } from "../../app/i18n/client";
import { serverCall } from "../../platform/server-functions/result";
import {
  createReviewFeedback,
  sendReviewRevision,
  updateReviewFeedback,
} from "../../platform/server-functions/review";
import {
  type ComposerPhase,
  initialComposerPhase,
  initialDraftState,
  type ReviewBannerState,
  type ReviewCommandState,
  type ReviewDraftState,
  type ReviewSessionTracker,
  resetComposerAfterSave,
  restoreComposerPhase,
} from "./panel-machine";
import {
  buildFeedbackAnnotation,
  clearPendingCommand,
  getRetainedReviewView,
  hasConflictingStoredCommand,
  matchesPendingCommand,
  pendingCommand,
  persistPendingCommand,
  restorePendingCommand,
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
  commandKey: () => string;
  tracker: ReviewSessionTracker;
  getDraft: () => ReviewDraftState;
  setDraft: (updater: (prev: ReviewDraftState) => ReviewDraftState) => void;
  getComposerPhase: () => ComposerPhase;
  setComposerPhase: (updater: (prev: ComposerPhase) => ComposerPhase) => void;
  setCommandState: (
    next: ReviewCommandState | ((prev: ReviewCommandState) => ReviewCommandState),
  ) => void;
  setBanner: (next: ReviewBannerState | ((prev: ReviewBannerState) => ReviewBannerState)) => void;
  refresh: (fresh?: boolean) => Promise<void>;
  onCaptureCleared: () => void;
};

function restoreScopeState(options: {
  key: string;
  commandKey: string;
  compact: boolean;
  tracker: ReviewSessionTracker;
}) {
  const retained = getRetainedReviewView(options.key);
  let draft = retained
    ? { body: retained.body, kind: retained.kind, replies: retained.replies }
    : initialDraftState();
  const composerPhase = retained
    ? restoreComposerPhase(retained)
    : initialComposerPhase(options.compact);
  const selectedScenario = retained?.scenario ?? "";
  let commandState: ReviewCommandState = { kind: "idle" };
  let error = "";

  const restored = restorePendingCommand(options.commandKey);
  if (restored.status === "ok") {
    options.tracker.setPending(restored.command);
    commandState = { kind: "unconfirmed", command: restored.command };
    if (restored.command.action === "feedback") {
      const saved = restored.command.input;
      draft = { ...draft, body: saved.body, kind: saved.kind };
    }
    error =
      "An earlier save is unconfirmed. Check the latest review, then retry the same saved request. No work starts automatically.";
  } else if (restored.status === "corrupt") {
    error =
      "A saved review request could not be restored. Check the coding history before sending a new correction.";
  }

  return { draft, composerPhase, selectedScenario, commandState, error };
}

function persistScopeState(options: {
  key: string;
  draft: ReviewDraftState;
  composerPhase: ComposerPhase;
  selectedScenario: string;
  recordingID: string | undefined;
  currentTime: number;
}) {
  saveRetainedReviewView(options.key, {
    body: options.draft.body,
    kind: options.draft.kind,
    ...(options.composerPhase.capture ? { capture: options.composerPhase.capture } : {}),
    time: options.currentTime,
    ...(options.recordingID ? { recordingID: options.recordingID } : {}),
    scenario: options.selectedScenario,
    composing: options.composerPhase.kind === "open",
    marking: options.composerPhase.kind === "marking",
    position: options.composerPhase.position,
    replies: options.draft.replies,
  });
}

export function mountReviewScope(options: {
  key: string;
  commandKey: string;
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
  setLoadState: (next: { kind: "loading" }) => void;
  setCommandState: (next: ReviewCommandState) => void;
  setBanner: (next: ReviewBannerState | ((prev: ReviewBannerState) => ReviewBannerState)) => void;
  setResolvedOpen: (open: boolean) => void;
  getRecordingID: () => string | undefined;
  getStage: () => RecordingStageHandle | undefined;
  clearStage: () => void;
  refresh: (fresh?: boolean, changeID?: string) => Promise<void>;
}) {
  const scopeEpoch = options.tracker.advanceScope();
  options.clearStage();
  options.setLoadState({ kind: "loading" });
  options.setResolvedOpen(false);
  const restored = restoreScopeState({
    key: options.key,
    commandKey: options.commandKey,
    compact: options.compact,
    tracker: options.tracker,
  });
  options.setDraft(restored.draft);
  options.setComposerPhase(restored.composerPhase);
  options.setSelectedScenario(restored.selectedScenario);
  options.setCommandState(restored.commandState);
  options.setBanner({ error: restored.error, notice: "" });

  void options.refresh(false, options.changeID).catch(() => {
    if (options.tracker.isCurrent(scopeEpoch))
      options.setBanner((prev) => ({
        ...prev,
        error: "Review could not load. Reload review to retry.",
      }));
  });
  const changed = (event: Event) => {
    if ((event as CustomEvent<string>).detail === options.changeID && options.isActive())
      void options.refresh(true).catch(() => {});
  };
  window.addEventListener("kabiro-review-changed", changed);
  return () => {
    persistScopeState({
      key: options.key,
      draft: options.getDraft(),
      composerPhase: options.getComposerPhase(),
      selectedScenario: options.getSelectedScenario(),
      recordingID: options.getRecordingID(),
      currentTime: options.getStage()?.currentTime() ?? 0,
    });
    options.tracker.invalidateScope();
    options.getStage()?.pause();
    window.removeEventListener("kabiro-review-changed", changed);
  };
}

async function dispatchReviewCommand(
  changeID: string,
  current: ReturnType<typeof pendingCommand.parse>,
) {
  if (current.action === "feedback") {
    await serverCall(createReviewFeedback({ data: [changeID, current.input] }));
    return;
  }
  if (current.action === "update") {
    await serverCall(updateReviewFeedback({ data: [changeID, current.input] }));
    return;
  }
  await serverCall(sendReviewRevision({ data: [changeID, current.input] }));
}

function handleReviewCommandError(
  ctx: PanelCommandContext,
  key: string,
  epoch: number,
  cause: unknown,
) {
  if (!ctx.tracker.isCurrent(epoch)) return;
  // A confirmed rejection did not admit work. Unknown transport outcomes
  // keep their exact command identity, including across a page reload.
  if (cause instanceof APIRequestError && cause.status >= 400 && cause.status < 500) {
    ctx.tracker.setPending(undefined);
    clearPendingCommand(key);
    ctx.setCommandState({ kind: "idle" });
    void ctx.refresh(true).catch(() => {});
  } else {
    const retainedCommand = ctx.tracker.pending();
    ctx.setCommandState(
      retainedCommand ? { kind: "unconfirmed", command: retainedCommand } : { kind: "idle" },
    );
  }
  ctx.setBanner((prev) => ({
    ...prev,
    error:
      cause instanceof Error
        ? plainErrorMessage(cause.message)
        : "Review could not save. Retry the same command.",
  }));
}

export async function executeReviewCommand(
  ctx: PanelCommandContext,
  action: string,
  input: unknown,
): Promise<boolean> {
  if (ctx.tracker.isInFlight()) return false;
  const key = ctx.commandKey();
  const existing = ctx.tracker.pending();
  const setError = (error: string) => ctx.setBanner((prev) => ({ ...prev, error }));
  const setNotice = (notice: string) => ctx.setBanner((prev) => ({ ...prev, notice }));

  if (hasConflictingStoredCommand(key, existing)) {
    setError(
      "Another review view has an unconfirmed request. Check and retry it there before saving new feedback.",
    );
    return false;
  }
  if (existing && !matchesPendingCommand(existing, action, input)) {
    setError(
      "Check the unconfirmed request first. Only its explicit retry can send that saved request.",
    );
    return false;
  }
  if (!ctx.tracker.beginFlight()) return false;
  ctx.setBanner({ error: "", notice: "" });
  const epoch = ctx.tracker.epoch();
  try {
    const current = existing ?? pendingCommand.parse({ action, input });
    ctx.tracker.setPending(current);
    ctx.setCommandState({ kind: "submitting", command: current });
    persistPendingCommand(key, current);
    const changeID = ctx.changeID();
    await dispatchReviewCommand(changeID, current);
    clearPendingCommand(key);
    if (!ctx.tracker.isCurrent(epoch)) return false;
    ctx.tracker.setPending(undefined);
    ctx.setCommandState({ kind: "idle" });
    if (current.action === "feedback") {
      ctx.setDraft((prev) => ({ ...prev, body: "", kind: "thread" }));
      ctx.setComposerPhase((prev) => resetComposerAfterSave(prev, ctx.compact()));
      ctx.onCaptureCleared();
      setNotice("Saved. No agent work has started.");
    } else if (current.action === "send") {
      setNotice("Revision requested. Threads stay open for your recheck.");
    }
    await ctx.refresh(true).catch(() => {
      if (ctx.tracker.isCurrent(epoch))
        setError("Saved, but the latest review could not load. Reload review to refresh it.");
    });
    window.dispatchEvent(new CustomEvent("kabiro-review-changed", { detail: changeID }));
    return true;
  } catch (cause) {
    handleReviewCommandError(ctx, key, epoch, cause);
    return false;
  } finally {
    ctx.tracker.endFlight(epoch);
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
  ctx.setCommandState({ kind: "uploading" });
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
            : "Original frame could not save. Your comment is retained.",
      }));
    return { ok: false };
  } finally {
    ctx.tracker.endFlight(epoch);
    if (ctx.tracker.isCurrent(epoch))
      ctx.setCommandState((prev) => (prev.kind === "uploading" ? { kind: "idle" } : prev));
  }
}

export async function submitReviewFeedback(ctx: PanelCommandContext, event: SubmitEvent) {
  event.preventDefault();
  if (!ctx.getDraft().body.trim() || ctx.tracker.isInFlight()) return;
  const epoch = ctx.tracker.epoch();
  const frozen = ctx.getComposerPhase().capture;
  let annotation: unknown;
  if (frozen && !ctx.tracker.pending()) {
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
) {
  stage?.pause();
  await stage?.exitFullscreen();
  const annotation = item.annotation;
  if (
    (annotation?.source === "recording" || annotation?.source === "terminal") &&
    annotation.recordingId === view?.recording?.id
  ) {
    stage?.pause();
    stage?.seek(annotation.timestampMs / 1000);
  }
  const entry = surface?.querySelector<HTMLElement>(`#review-feedback-${item.id}`);
  const fold = entry?.closest<HTMLDetailsElement>(".review-resolved");
  if (fold) fold.open = true;
  entry?.scrollIntoView({ block: "nearest" });
  entry?.focus({ preventScroll: true });
}

export function seekFeedbackOnStage(
  item: ReviewFeedback,
  recordingID: string | undefined,
  stage: RecordingStageHandle | undefined,
) {
  const annotation = item.annotation;
  if (
    (annotation?.source !== "recording" && annotation?.source !== "terminal") ||
    annotation.recordingId !== recordingID ||
    !stage
  )
    return;
  stage.pause();
  stage.seek(annotation.timestampMs / 1000);
  stage.scrollIntoView();
}
