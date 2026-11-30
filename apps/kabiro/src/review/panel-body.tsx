import type { JSX } from "@solidjs/web";
import { createEffect, createSignal, onCleanup, Show } from "solid-js";
import type { ReviewFeedback, VisualReview } from "#conversation-domain/visual-review";
import { t } from "../i18n/client";
import { Icon } from "../icon";
import { ReviewComposer } from "./composer";
import { executeReviewCommand, type PanelCommandContext } from "./panel-commands";
import * as machine from "./panel-machine";
import { ReviewFeedbackList } from "./panel-sections";
import { calculateComposerPosition, type PanelReviewCapture } from "./panel-state";
import { RecordingStage, type RecordingStageHandle } from "./recording-stage";

export type ReviewPanelBodyState = {
  loadState: machine.ReviewLoadState;
  commandState: machine.ReviewCommandState;
  composerPhase: machine.ComposerPhase;
  draft: machine.ReviewDraftState;
  selectedScenario: string;
  resolvedOpen: boolean;
  showComposer: boolean;
  visibleFeedback: ReviewFeedback[];
};

export function ReviewPanelBody(props: {
  changeID: string;
  state: ReviewPanelBodyState;
  compact: boolean;
  hasExternalActions: boolean;
  viewKey: string;
  active?: boolean | undefined;
  readOnly: boolean;
  feedbackID: string | undefined;
  userID: string;
  canDevelop: boolean;
  livePreview?: (() => JSX.Element) | undefined;
  onOpenPreview?: (() => void) | undefined;
  mediaURL(id: string): string;
  surfaceRect(): DOMRect | undefined;
  composer(): JSX.Element;
  onSubmitGeneral(event: SubmitEvent): void;
  onReload(): void;
  setComposerPhase(updater: (prev: machine.ComposerPhase) => machine.ComposerPhase): void;
  onSelectedScenario(id: string): void;
  onFocusFeedback(item: ReviewFeedback): void;
  onError(message: string): void;
  onStageReady(handle: RecordingStageHandle): void;
  onResolvedOpen(open: boolean): void;
  setDraft(updater: (prev: machine.ReviewDraftState) => machine.ReviewDraftState): void;
  onSeek(item: ReviewFeedback, view: VisualReview): void;
  commandContext: PanelCommandContext;
}) {
  const view = () => machine.reviewViewOf(props.state.loadState);
  const [stageMode, setStageMode] = createSignal<"recording" | "preview">("recording");
  const [stageFullscreen, setStageFullscreen] = createSignal(false);
  const [pseudoFullscreen, setPseudoFullscreen] = createSignal(false);
  let stageShell: HTMLDivElement | undefined;

  const isFullscreen = () => stageFullscreen() || pseudoFullscreen();
  const hasPreview = () => Boolean(props.livePreview || props.onOpenPreview);

  createEffect(
    () => props.changeID,
    () => {
      setStageMode("recording");
      setPseudoFullscreen(false);
    },
  );

  const onFullscreenChange = () => {
    const active = Boolean(stageShell && document.fullscreenElement === stageShell);
    setStageFullscreen(active);
    if (!active) setPseudoFullscreen(false);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape" && pseudoFullscreen()) {
      setPseudoFullscreen(false);
    }
  };
  document.addEventListener("fullscreenchange", onFullscreenChange);
  window.addEventListener("keydown", onKeyDown);
  onCleanup(() => {
    document.removeEventListener("fullscreenchange", onFullscreenChange);
    window.removeEventListener("keydown", onKeyDown);
  });

  const toggleStageFullscreen = async () => {
    if (!stageShell) return;
    if (document.fullscreenElement === stageShell) {
      await document.exitFullscreen().catch(() => {});
      setPseudoFullscreen(false);
      return;
    }
    if (pseudoFullscreen()) {
      setPseudoFullscreen(false);
      return;
    }
    try {
      await stageShell.requestFullscreen();
    } catch {
      setPseudoFullscreen(true);
    }
  };

  return (
    <Show
      when={view()}
      fallback={
        <Show
          when={props.state.loadState.kind === "failed"}
          fallback={<p role="status">{t("workspace.reviewLoading")}</p>}
        >
          <p role="status">
            {t("workspace.reviewUnavailableReload")}
            <Show when={props.compact || props.hasExternalActions}>
              {" "}
              <button type="button" class="quiet-button" onClick={props.onReload}>
                {t("workspace.reviewReload")}
              </button>
            </Show>
          </p>
        </Show>
      }
    >
      {(currentView) => {
        const floatingPinnedComposerOpen = () =>
          !props.compact &&
          stageMode() === "recording" &&
          props.state.showComposer &&
          props.state.composerPhase.capture?.context.source === "recording";
        const showInlineGeneralBar = () =>
          !props.compact &&
          !props.readOnly &&
          !floatingPinnedComposerOpen() &&
          props.state.composerPhase.kind !== "marking";
        return (
          <div
            class={`review-layout ${
              props.compact
                ? "block pt-0 border-0"
                : `flex flex-col gap-4 ${props.hasExternalActions ? "border-t-0 pt-0" : "pt-1"}`
            }`}
          >
            <Show when={!props.compact}>
              <div
                ref={stageShell}
                class={`review-stage-shell group/stage relative flex flex-col gap-2 min-w-0 [&:fullscreen]:fixed [&:fullscreen]:inset-0 [&:fullscreen]:z-[var(--layer-modal,200)] [&:fullscreen]:flex [&:fullscreen]:flex-col [&:fullscreen]:gap-3 [&:fullscreen]:p-4 [&:fullscreen]:bg-paper [&:fullscreen]:overflow-auto${
                  pseudoFullscreen()
                    ? " is-pseudo-fullscreen fixed inset-0 z-[var(--layer-modal,200)] flex flex-col gap-3 p-4 bg-paper overflow-auto"
                    : ""
                }${isFullscreen() ? " is-fullscreen" : ""}`}
                data-stage-mode={stageMode()}
              >
                <div class="review-stage-bar flex items-center justify-between gap-2 flex-wrap">
                  <div
                    class="review-stage-switch inline-flex items-center gap-0.5 p-0.5 border border-line-subtle rounded-sm bg-panel"
                    role="tablist"
                    aria-label={t("workspace.reviewStageModeAria")}
                  >
                    <button
                      type="button"
                      role="tab"
                      class="review-stage-tab inline-flex items-center gap-1.5 min-h-[1.75rem] px-2.5 py-0 border-0 rounded-xs bg-transparent shadow-none text-ink-muted font-sans text-xs font-medium leading-none cursor-pointer hover:text-ink aria-selected:bg-card aria-selected:text-ink aria-selected:shadow-segment-active pointer-coarse:min-h-[var(--touch-target)] pointer-coarse:min-w-[var(--touch-target)] [&>svg]:size-[0.85rem]"
                      aria-selected={stageMode() === "recording" ? "true" : "false"}
                      onClick={() => setStageMode("recording")}
                    >
                      <Icon name="play" />
                      <span>{t("workspace.reviewStageRecording")}</span>
                    </button>
                    <Show when={hasPreview()}>
                      <button
                        type="button"
                        role="tab"
                        class="review-stage-tab inline-flex items-center gap-1.5 min-h-[1.75rem] px-2.5 py-0 border-0 rounded-xs bg-transparent shadow-none text-ink-muted font-sans text-xs font-medium leading-none cursor-pointer hover:text-ink aria-selected:bg-card aria-selected:text-ink aria-selected:shadow-segment-active pointer-coarse:min-h-[var(--touch-target)] pointer-coarse:min-w-[var(--touch-target)] [&>svg]:size-[0.85rem]"
                        aria-selected={stageMode() === "preview" ? "true" : "false"}
                        onClick={() => {
                          if (props.livePreview) {
                            setStageMode("preview");
                          } else {
                            props.onOpenPreview?.();
                          }
                        }}
                      >
                        <Icon name="preview" />
                        <span>{t("workspace.feedbackLivePreview")}</span>
                      </button>
                    </Show>
                  </div>
                  <div class="review-stage-bar-end">
                    <button
                      type="button"
                      class="review-stage-fullscreen-btn inline-flex items-center gap-1.5 min-h-[1.75rem] px-2.5 py-0 border border-line-subtle rounded-sm bg-card shadow-none text-ink-muted font-sans text-xs font-medium leading-none cursor-pointer hover:text-ink hover:border-line-strong pointer-coarse:min-h-[var(--touch-target)] pointer-coarse:min-w-[var(--touch-target)] [&>svg]:size-[0.85rem]"
                      aria-label={
                        isFullscreen()
                          ? t("workspace.reviewStageExitFullscreenAria")
                          : t("workspace.reviewStageFullscreenAria")
                      }
                      title={
                        isFullscreen()
                          ? t("workspace.reviewStageExitFullscreenTitle")
                          : t("workspace.reviewStageFullscreen")
                      }
                      onClick={() => void toggleStageFullscreen()}
                    >
                      <Icon name={isFullscreen() ? "close" : "fullscreen"} />
                      <span>
                        {isFullscreen()
                          ? t("workspace.reviewStageExit")
                          : t("workspace.reviewStageFullscreen")}
                      </span>
                    </button>
                  </div>
                </div>

                <div hidden={stageMode() === "preview" && Boolean(props.livePreview)}>
                  <RecordingStage
                    view={currentView()}
                    viewKey={props.viewKey}
                    mediaURL={props.mediaURL}
                    active={props.active && stageMode() === "recording"}
                    readOnly={props.readOnly}
                    locked={machine.isCommandLocked(props.state.commandState)}
                    hasDraftBody={Boolean(props.state.draft.body.trim())}
                    markingVideo={props.state.composerPhase.kind === "marking"}
                    selectedScenario={props.state.selectedScenario}
                    showRecordingComposer={floatingPinnedComposerOpen()}
                    composer={props.composer()}
                    onCancelMarking={() => props.setComposerPhase(machine.cancelVideoMarking)}
                    onSelectedScenario={props.onSelectedScenario}
                    onOpenComposer={() =>
                      props.setComposerPhase(machine.openComposerKeepingPosition)
                    }
                    onCapturedFrame={(captured: PanelReviewCapture) =>
                      props.setComposerPhase((prev) => machine.startVideoMarking(prev, captured))
                    }
                    onSelectFramePoint={(x, y, rect) =>
                      props.setComposerPhase((prev) =>
                        machine.selectVideoFramePoint(
                          prev,
                          x,
                          y,
                          calculateComposerPosition(
                            stageShell?.getBoundingClientRect() ?? props.surfaceRect(),
                            rect,
                            x,
                            y,
                          ),
                        ),
                      )
                    }
                    onFocusFeedback={props.onFocusFeedback}
                    onError={props.onError}
                    onStageReady={props.onStageReady}
                    onRequestStageFullscreen={() => void toggleStageFullscreen()}
                  />
                </div>
                <Show when={props.livePreview}>
                  {(renderPreview) => (
                    <div
                      class="review-live-preview-stage relative w-full h-[min(64vh,36rem)] min-h-[22rem] overflow-hidden border border-line-subtle rounded-md bg-card group-[.is-fullscreen]/stage:flex-auto group-[.is-fullscreen]/stage:h-auto group-[.is-fullscreen]/stage:min-h-0 [&>.runtime-workspace-tab]:h-full [&>.runtime-workspace]:h-full"
                      hidden={stageMode() !== "preview"}
                      inert={stageMode() !== "preview"}
                    >
                      {renderPreview()()}
                    </div>
                  )}
                </Show>
              </div>
            </Show>

            <div
              class={`review-discussion min-w-0 ${
                props.compact
                  ? "border-0 px-3 py-0"
                  : "ps-4 border-s border-line-subtle max-[780px]:ps-0 max-[780px]:pt-3 max-[780px]:border-s-0 max-[780px]:border-t max-[780px]:border-line-subtle"
              }`}
            >
              <Show when={showInlineGeneralBar()}>
                <ReviewComposer
                  attachmentScopeKey={`feedback:${props.changeID}:general`}
                  body={props.state.draft.body}
                  kind="thread"
                  busy={machine.isCommandBusy(props.state.commandState)}
                  locked={Boolean(machine.pendingRetryCommand(props.state.commandState))}
                  active={props.state.showComposer && !floatingPinnedComposerOpen()}
                  inlineBar={true}
                  placeholder={t("workspace.reviewInlineGeneralPlaceholder")}
                  onBody={(body) => props.setDraft((prev) => ({ ...prev, kind: "thread", body }))}
                  onKind={(kind) => props.setDraft((prev) => ({ ...prev, kind }))}
                  onSubmit={props.onSubmitGeneral}
                  onCancel={() => props.setDraft((prev) => ({ ...prev, body: "" }))}
                  onDismiss={() => props.setDraft((prev) => ({ ...prev, body: "" }))}
                />
              </Show>
              <ReviewFeedbackList
                view={currentView()}
                visibleFeedback={props.state.visibleFeedback}
                compact={props.compact}
                feedbackID={props.feedbackID}
                userID={props.userID}
                canDevelop={props.canDevelop}
                readOnly={props.readOnly}
                commandState={props.state.commandState}
                replies={props.state.draft.replies}
                resolvedOpen={props.state.resolvedOpen}
                mediaURL={props.mediaURL}
                onResolvedOpen={props.onResolvedOpen}
                onReply={(id, value) =>
                  props.setDraft((prev) => ({ ...prev, replies: { ...prev.replies, [id]: value } }))
                }
                onSeek={(item) => {
                  setStageMode("recording");
                  props.onSeek(item, currentView());
                }}
                onAction={(item, action, reply) =>
                  executeReviewCommand(props.commandContext, "update", {
                    commandId: crypto.randomUUID(),
                    feedbackId: item.id,
                    expectedVersion: item.version,
                    action,
                    ...(reply ? { body: reply } : {}),
                  })
                }
              />
            </div>
          </div>
        );
      }}
    </Show>
  );
}
