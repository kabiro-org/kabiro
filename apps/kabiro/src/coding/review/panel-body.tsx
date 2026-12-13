import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, For, Match, onCleanup, Show, Switch } from "solid-js";
import type { ReviewFeedback, VisualReview } from "#domain/review";
import { t } from "../../app/i18n/client";
import { createChangeEffect } from "../../app/realtime/reads";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../app/ui/collapsible";
import { Icon } from "../../app/ui/icon";
import { FeedbackItem, ReviewComposer } from "./feedback-item";
import { executeReviewCommand, type PanelCommandContext } from "./panel-commands";
import {
  type ComposerPhase,
  calculateComposerPosition,
  defaultReviewStageTab,
  isFeedbackSeekable,
  type PanelReviewCapture,
  type ReviewDraftState,
  type ReviewLoadState,
  resolveRecordingNotice,
  resolveReviewStagePresentation,
} from "./panel-state";
import { RecordingScenarioSummary, type RecordingStageHandle } from "./player-controls";
import { RecordingStage } from "./recording-stage";

export type ReviewPanelBodyState = {
  loadState: ReviewLoadState;
  busy: boolean;
  composerPhase: ComposerPhase;
  draft: ReviewDraftState;
  selectedScenario: string;
  resolvedOpen: boolean;
  showComposer: boolean;
  visibleFeedback: ReviewFeedback[];
};

function ReviewStageToolbar(props: {
  stageMode: "recording" | "preview";
  primaryTabLabel: string;
  showStageTabs: boolean;
  readOnly: boolean;
  isFullscreen: boolean;
  onSwitchStage(): void;
  onToggleFullscreen(): void;
}) {
  return (
    <div
      class="review-stage-bar flex flex-wrap items-center justify-between gap-2 min-h-[2rem]"
      role="toolbar"
      aria-label={t("workspace.reviewStageModeAria")}
    >
      <div class="inline-flex flex-wrap items-center gap-x-2.5 gap-y-1 min-w-0 text-xs font-medium text-ink-muted">
        <span class="truncate text-ink">
          {props.stageMode === "preview"
            ? t("workspace.feedbackLivePreview")
            : props.primaryTabLabel}
        </span>
        <Show when={!props.readOnly}>
          <span class="review-stage-comment-cue inline-flex items-center gap-1 text-[11px] font-normal text-ink-faint [&>svg]:size-3 [&>svg]:flex-none">
            <Icon name="comment" />
            <span>
              {props.stageMode === "preview"
                ? t("workspace.reviewStageCommentCuePreview")
                : t("workspace.reviewStageCommentCueRecording")}
            </span>
          </span>
        </Show>
      </div>
      <div class="review-stage-bar-end flex items-center gap-1.5 flex-none">
        <Show when={props.showStageTabs}>
          <button
            type="button"
            class="review-stage-switch-action inline-flex items-center gap-1.5 min-h-[1.75rem] px-2.5 py-0 border border-line-subtle rounded-sm bg-card shadow-none text-ink-muted font-sans text-xs font-medium leading-none cursor-pointer hover:text-ink hover:border-line-strong pointer-coarse:min-h-[var(--touch-target)] [&>svg]:size-[0.85rem] [&>svg]:fill-none [&>svg]:stroke-current [&>svg]:[stroke-width:1.6] [&>svg]:[stroke-linecap:round] [&>svg]:[stroke-linejoin:round]"
            onClick={props.onSwitchStage}
          >
            <Icon name={props.stageMode === "preview" ? "play" : "preview"} />
            <span>
              {props.stageMode === "preview"
                ? props.primaryTabLabel
                : t("workspace.feedbackLivePreview")}
            </span>
          </button>
        </Show>
        <button
          type="button"
          class="review-stage-fullscreen-btn inline-flex items-center gap-1.5 min-h-[1.75rem] px-2.5 py-0 border border-line-subtle rounded-sm bg-card shadow-none text-ink-muted font-sans text-xs font-medium leading-none cursor-pointer hover:text-ink hover:border-line-strong pointer-coarse:min-h-[var(--touch-target)] pointer-coarse:min-w-[var(--touch-target)] [&>svg]:size-[0.85rem] [&>svg]:fill-none [&>svg]:stroke-current [&>svg]:[stroke-width:1.6] [&>svg]:[stroke-linecap:round] [&>svg]:[stroke-linejoin:round]"
          aria-label={
            props.isFullscreen
              ? t("workspace.reviewStageExitFullscreenAria")
              : t("workspace.reviewStageFullscreenAria")
          }
          title={
            props.isFullscreen
              ? t("workspace.reviewStageExitFullscreenTitle")
              : t("workspace.reviewStageFullscreen")
          }
          onClick={props.onToggleFullscreen}
        >
          <Icon name={props.isFullscreen ? "close" : "fullscreen"} />
          <span>
            {props.isFullscreen
              ? t("workspace.reviewStageExit")
              : t("workspace.reviewStageFullscreen")}
          </span>
        </button>
      </div>
    </div>
  );
}

function ReviewStageContent(props: {
  mode: ReturnType<typeof resolveReviewStagePresentation>;
  view: VisualReview;
  viewKey: string;
  stageMode: "recording" | "preview";
  active?: boolean | undefined;
  readOnly: boolean;
  activeRunningScenario: string | undefined;
  state: ReviewPanelBodyState;
  floatingPinnedComposerOpen: boolean;
  mediaURL(id: string): string;
  surfaceRect(): DOMRect | undefined;
  stageRect(): DOMRect | undefined;
  composer(): JSX.Element;
  setComposerPhase(updater: (prev: ComposerPhase) => ComposerPhase): void;
  onSelectedScenario(id: string): void;
  onFocusFeedback(item: ReviewFeedback): void;
  onError(message: string): void;
  onStageReady(handle: RecordingStageHandle): void;
  onRequestStageFullscreen(): void;
}) {
  return (
    <Switch>
      <Match when={props.mode === "live-progress"}>
        <div class="review-live-progress flex flex-col gap-2.5 p-3.5 rounded-md border border-line-subtle bg-card shadow-card">
          <div class="flex items-center gap-2 text-xs font-medium text-ink">
            <span
              class="inline-block size-2 rounded-pill bg-river-deep animate-pulse flex-none"
              aria-hidden="true"
            />
            <span>
              {props.activeRunningScenario
                ? t("workspace.recordingLiveScenarioRunning", {
                    title: props.activeRunningScenario,
                  })
                : t("workspace.recordingEmptyCapturing")}
            </span>
          </div>
          <RecordingScenarioSummary
            view={props.view}
            selectedScenario={props.state.selectedScenario}
            onSelectScenario={(scenario) => props.onSelectedScenario(scenario.id)}
          />
        </div>
      </Match>
      <Match when={props.mode === "video"}>
        <RecordingStage
          view={props.view}
          viewKey={props.viewKey}
          mediaURL={props.mediaURL}
          active={props.active && props.stageMode === "recording"}
          readOnly={props.readOnly}
          locked={props.state.busy}
          hasDraftBody={Boolean(props.state.draft.body.trim())}
          markingVideo={props.state.composerPhase.kind === "marking"}
          selectedScenario={props.state.selectedScenario}
          showRecordingComposer={props.floatingPinnedComposerOpen}
          composer={props.composer()}
          onCancelMarking={() =>
            props.setComposerPhase((prev) =>
              prev.kind === "marking" ? { kind: "closed", position: prev.position } : prev,
            )
          }
          onSelectedScenario={props.onSelectedScenario}
          onOpenComposer={() =>
            props.setComposerPhase((prev) => ({
              kind: "open",
              position: prev.position,
              capture: prev.capture,
            }))
          }
          onCapturedFrame={(captured: PanelReviewCapture) =>
            props.setComposerPhase((prev) => ({
              kind: "marking",
              position: prev.position,
              capture: captured,
            }))
          }
          onSelectFramePoint={(x, y, rect) =>
            props.setComposerPhase((prev) => ({
              kind: "open",
              position: calculateComposerPosition(
                props.stageRect() ?? props.surfaceRect(),
                rect,
                x,
                y,
              ),
              capture: prev.capture
                ? { ...prev.capture, region: { x, y, width: 0.001, height: 0.001 } }
                : undefined,
            }))
          }
          onFocusFeedback={props.onFocusFeedback}
          onError={props.onError}
          onStageReady={props.onStageReady}
          onRequestStageFullscreen={props.onRequestStageFullscreen}
        />
      </Match>
    </Switch>
  );
}

function ReviewFeedbackList(props: {
  view: VisualReview;
  visibleFeedback: ReviewFeedback[];
  compact: boolean;
  feedbackID: string | undefined;
  userID: string;
  canDevelop: boolean;
  readOnly: boolean;
  busy: boolean;
  replies: Record<string, string>;
  resolvedOpen: boolean;
  mediaURL(id: string): string;
  onResolvedOpen(open: boolean): void;
  onReply(feedbackID: string, value: string): void;
  onSeek(item: ReviewFeedback): void;
  onAction(item: ReviewFeedback, action: string, reply?: string): Promise<boolean>;
}) {
  const feedbackRow = (item: () => ReviewFeedback) => (
    <FeedbackItem
      item={item()}
      mediaURL={props.mediaURL}
      readOnly={props.readOnly}
      canResolve={props.canDevelop || props.userID === item().authorId}
      busy={props.busy}
      previous={Boolean(
        props.view.currentCommitSha && item().commitSha !== props.view.currentCommitSha,
      )}
      pinLabel={String(props.view.feedback.findIndex((entry) => entry.id === item().id) + 1)}
      reply={props.replies[item().id] ?? ""}
      onReply={(value) => props.onReply(item().id, value)}
      canSeek={isFeedbackSeekable(item(), props.view)}
      onSeek={() => props.onSeek(item())}
      onAction={(action, reply) => props.onAction(item(), action, reply)}
    />
  );

  const openItems = () => props.visibleFeedback.filter((item) => item.state !== "resolved");
  const resolvedItems = () => props.visibleFeedback.filter((item) => item.state === "resolved");

  return (
    <div
      class={`review-feedback-list [&>.review-feedback:first-child]:pt-1${props.compact ? " empty:hidden" : ""}`}
    >
      <Show
        when={props.visibleFeedback.length}
        fallback={
          <Show when={!props.compact || props.feedbackID}>
            <p class="review-empty m-0 text-ink-muted">
              {props.compact
                ? t("workspace.reviewFeedbackUnavailable")
                : t("workspace.reviewNoFeedbackYet")}
            </p>
          </Show>
        }
      >
        <For each={openItems()} keyed={(item) => item.id}>
          {feedbackRow}
        </For>
        <Show when={resolvedItems().length > 0}>
          <Collapsible
            class="review-resolved mt-3"
            open={
              props.resolvedOpen ||
              props.compact ||
              resolvedItems().some((item) => item.id === props.feedbackID)
            }
            onOpenChange={(next) => props.onResolvedOpen(next)}
          >
            <CollapsibleTrigger class="cursor-pointer [overflow-wrap:anywhere] text-xs pointer-coarse:box-border pointer-coarse:min-h-11 pointer-coarse:py-3">
              {t("workspace.reviewResolvedCount", { count: resolvedItems().length })}
            </CollapsibleTrigger>
            <CollapsiblePanel>
              <For each={resolvedItems()} keyed={(item) => item.id}>
                {feedbackRow}
              </For>
            </CollapsiblePanel>
          </Collapsible>
        </Show>
      </Show>
    </div>
  );
}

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
  setComposerPhase(updater: (prev: ComposerPhase) => ComposerPhase): void;
  onSelectedScenario(id: string): void;
  onFocusFeedback(item: ReviewFeedback): void;
  onError(message: string): void;
  onStageReady(handle: RecordingStageHandle): void;
  onResolvedOpen(open: boolean): void;
  setDraft(updater: (prev: ReviewDraftState) => ReviewDraftState): void;
  onSeek(item: ReviewFeedback, view: VisualReview): void;
  commandContext: PanelCommandContext;
}) {
  const view = () =>
    props.state.loadState.kind === "loaded" ? props.state.loadState.view : undefined;
  const [stageMode, setStageMode] = createSignal<"recording" | "preview">("recording");
  const [userChoseStageTab, setUserChoseStageTab] = createSignal(false);
  const [stageFullscreen, setStageFullscreen] = createSignal(false);
  const [pseudoFullscreen, setPseudoFullscreen] = createSignal(false);
  let stageShell: HTMLDivElement | undefined;

  const isFullscreen = () => stageFullscreen() || pseudoFullscreen();
  const hasPreview = () => Boolean(props.livePreview || props.onOpenPreview);

  const presentation = createMemo(() => {
    const current = view();
    return resolveReviewStagePresentation({
      recording: current?.recording,
      scenarios: current?.scenarios ?? [],
      hasLivePreview: Boolean(props.livePreview),
    });
  });

  createChangeEffect(
    () => props.changeID,
    () => {
      setUserChoseStageTab(false);
      setPseudoFullscreen(false);
    },
  );

  createChangeEffect(
    () => ({
      chosen: userChoseStageTab(),
      mode: presentation(),
      hasPreview: Boolean(props.livePreview),
    }),
    ({ chosen, mode, hasPreview }) => {
      if (chosen) return;
      setStageMode(defaultReviewStageTab(mode, hasPreview));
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
        const mode = () => presentation();
        const showMediaStage = () => mode() !== "collapsed" || Boolean(props.livePreview);
        const showStageTabs = () => mode() !== "collapsed" && mode() !== "preview" && hasPreview();
        const pinnedSource = () => props.state.composerPhase.capture?.context.source;
        const floatingPinnedComposerOpen = () =>
          !props.compact &&
          stageMode() === "recording" &&
          props.state.showComposer &&
          pinnedSource() === "recording";
        const showInlineGeneralBar = () =>
          !props.compact &&
          !props.readOnly &&
          !floatingPinnedComposerOpen() &&
          props.state.composerPhase.kind !== "marking";
        const activeRunningScenario = () =>
          currentView().scenarios.find((item) => item.status === null)?.title;
        const primaryTabLabel = () => t("workspace.reviewStageRecording");

        return (
          <div
            class={`review-layout ${
              props.compact
                ? "block pt-0 border-0"
                : `flex flex-col gap-4 ${props.hasExternalActions ? "border-t-0 pt-0" : "pt-1"}`
            }`}
          >
            <Show when={!props.compact}>
              <Show
                when={showMediaStage()}
                fallback={
                  <div class="review-stage-collapsed flex flex-col gap-2 min-w-0">
                    <Show when={resolveRecordingNotice(currentView().recording)}>
                      {(notice) => (
                        <p class="m-0 px-3 py-2 rounded-sm border border-line-subtle bg-panel text-ink-muted text-xs">
                          {notice()}
                        </p>
                      )}
                    </Show>
                    <RecordingScenarioSummary
                      view={currentView()}
                      selectedScenario={props.state.selectedScenario}
                      onSelectScenario={(scenario) => props.onSelectedScenario(scenario.id)}
                    />
                  </div>
                }
              >
                <div
                  ref={stageShell}
                  class={`review-stage-shell group/stage relative flex flex-col gap-2 min-w-0 [&:fullscreen]:fixed [&:fullscreen]:inset-0 [&:fullscreen]:z-[var(--layer-modal,200)] [&:fullscreen]:flex [&:fullscreen]:flex-col [&:fullscreen]:gap-3 [&:fullscreen]:p-4 [&:fullscreen]:bg-paper [&:fullscreen]:overflow-auto${
                    pseudoFullscreen()
                      ? " is-pseudo-fullscreen fixed inset-0 z-[var(--layer-modal,200)] flex flex-col gap-3 p-4 bg-paper overflow-auto"
                      : ""
                  }${isFullscreen() ? " is-fullscreen" : ""}`}
                  data-stage-mode={stageMode()}
                  data-stage-presentation={mode()}
                >
                  <ReviewStageToolbar
                    stageMode={stageMode()}
                    primaryTabLabel={primaryTabLabel()}
                    showStageTabs={showStageTabs()}
                    readOnly={props.readOnly}
                    isFullscreen={isFullscreen()}
                    onSwitchStage={() => {
                      setUserChoseStageTab(true);
                      if (stageMode() === "preview") {
                        setStageMode("recording");
                      } else if (props.livePreview) {
                        setStageMode("preview");
                      } else {
                        props.onOpenPreview?.();
                      }
                    }}
                    onToggleFullscreen={() => void toggleStageFullscreen()}
                  />

                  <div hidden={stageMode() === "preview" && Boolean(props.livePreview)}>
                    <ReviewStageContent
                      mode={mode()}
                      view={currentView()}
                      viewKey={props.viewKey}
                      stageMode={stageMode()}
                      active={props.active}
                      readOnly={props.readOnly}
                      activeRunningScenario={activeRunningScenario()}
                      state={props.state}
                      floatingPinnedComposerOpen={floatingPinnedComposerOpen()}
                      mediaURL={props.mediaURL}
                      surfaceRect={props.surfaceRect}
                      stageRect={() => stageShell?.getBoundingClientRect()}
                      composer={props.composer}
                      setComposerPhase={props.setComposerPhase}
                      onSelectedScenario={props.onSelectedScenario}
                      onFocusFeedback={(item) => {
                        if (item.state === "resolved") props.onResolvedOpen(true);
                        props.onFocusFeedback(item);
                      }}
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
            </Show>

            <div
              class={`review-discussion min-w-0 ${
                props.compact ? "border-0 px-3 py-0" : "pt-3 border-t border-line-subtle"
              }`}
            >
              <Show when={showInlineGeneralBar()}>
                <ReviewComposer
                  attachmentScopeKey={`feedback:${props.changeID}:general`}
                  body={props.state.draft.body}
                  kind="thread"
                  busy={props.state.busy}
                  locked={false}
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
                busy={props.state.busy}
                replies={props.state.draft.replies}
                resolvedOpen={props.state.resolvedOpen}
                mediaURL={props.mediaURL}
                onResolvedOpen={props.onResolvedOpen}
                onReply={(id, value) =>
                  props.setDraft((prev) => ({ ...prev, replies: { ...prev.replies, [id]: value } }))
                }
                onSeek={(item) => {
                  const latest = view();
                  if (!latest) return;
                  setUserChoseStageTab(true);
                  setStageMode("recording");
                  props.onSeek(item, latest);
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
