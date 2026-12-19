import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, For, Match, onSettled, Show, Switch } from "solid-js";
import type { ReviewFeedback, VisualReview } from "#domain/review";
import { t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Icon } from "../../app/ui/icon";
import { Toggle, ToggleGroup } from "../../app/ui/tabs";
import { FeedbackItem, ReviewComposer } from "./feedback-item";
import type { ReviewRevisionAction } from "./panel";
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

const STAGE_TOOLBAR_BTN_CLASS =
  "inline-flex items-center gap-1.5 min-h-[1.65rem] px-2 py-0 border-0 rounded-xs bg-transparent shadow-none text-ink-muted font-sans text-xs font-medium leading-none cursor-pointer transition-colors hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] hover:text-ink pointer-coarse:min-h-[var(--touch-target)] [&>svg]:size-[0.85rem]";

const SEGMENTED_TAB_CLASS =
  "review-stage-tab inline-flex items-center gap-1.5 min-h-[1.65rem] px-2 py-0 border-0 rounded-xs bg-transparent shadow-none text-ink-muted font-sans text-xs font-medium leading-none cursor-pointer transition-colors hover:text-ink aria-pressed:bg-[color-mix(in_srgb,var(--color-ink)_8%,transparent)] aria-pressed:text-ink pointer-coarse:min-h-[var(--touch-target)] [&>svg]:size-[0.8rem]";

export type ReviewPanelBodyProps = {
  changeID: string;
  compact: boolean;
  feedbackID?: string | undefined;
  userID: string;
  canDevelop: boolean;
  hasExternalActions: boolean;
  revisionAction?: ReviewRevisionAction | undefined;
  livePreview?: (() => JSX.Element) | undefined;
  onOpenPreview?: (() => void) | undefined;
  readOnly: boolean;
  loadState: ReviewLoadState;
  busy: boolean;
  composerPhase: ComposerPhase;
  draft: ReviewDraftState;
  selectedScenario: string;
  resolvedOpen: boolean;
  showComposer: boolean;
  visibleFeedback: ReviewFeedback[];
  mediaURL(id: string): string;
  surfaceRect(): DOMRect | undefined;
  composer(): JSX.Element;
  onSubmitGeneral(event: SubmitEvent): void;
  onReload(): void;
  setComposerPhase(updater: (prev: ComposerPhase) => ComposerPhase): void;
  onSelectedScenario(id: string): void;
  onFocusFeedback(item: ReviewFeedback): void;
  onError(message: string): void;
  onStageReady(handle: RecordingStageHandle | undefined): void;
  pauseStage(): void;
  onResolvedOpen(open: boolean): void;
  setDraft(updater: (prev: ReviewDraftState) => ReviewDraftState): void;
  onSeek(item: ReviewFeedback, view: VisualReview): void;
  onUpdateFeedback(item: ReviewFeedback, action: string, reply?: string): Promise<boolean>;
};

function ReviewStageBar(props: {
  isPreview: boolean;
  showStageTabs: boolean;
  isFullscreen: boolean;
  onSelectStage(mode: "recording" | "preview"): void;
  onToggleFullscreen(): void;
}) {
  return (
    <div
      class="review-stage-bar flex flex-wrap items-center justify-between gap-2 pb-2"
      role="toolbar"
      aria-label={t("workspace.reviewStageModeAria")}
    >
      <div class="inline-flex min-w-0 items-center gap-1">
        <Show
          when={props.showStageTabs}
          fallback={
            <span class="inline-flex items-center gap-1.5 text-xs font-medium text-ink-muted [&>svg]:size-3.5">
              <Icon name={props.isPreview ? "preview" : "play"} />
              <span class="truncate">
                {props.isPreview
                  ? t("workspace.feedbackLivePreview")
                  : t("workspace.reviewStageRecording")}
              </span>
            </span>
          }
        >
          <ToggleGroup
            class="inline-flex items-center gap-1"
            deselectable={false}
            value={[props.isPreview ? "preview" : "recording"]}
            onValueChange={(values) => {
              const next = values[0] as "recording" | "preview" | undefined;
              if (next) props.onSelectStage(next);
            }}
          >
            <Toggle value="recording" class={SEGMENTED_TAB_CLASS}>
              <Icon name="play" />
              <span>{t("workspace.reviewStageRecording")}</span>
            </Toggle>
            <Toggle value="preview" class={SEGMENTED_TAB_CLASS}>
              <Icon name="preview" />
              <span>{t("workspace.feedbackLivePreview")}</span>
            </Toggle>
          </ToggleGroup>
        </Show>
      </div>
      <div class="review-stage-bar-end flex items-center gap-1 flex-none">
        <button
          type="button"
          class={`review-stage-fullscreen-btn ${STAGE_TOOLBAR_BTN_CLASS} pointer-coarse:min-w-[var(--touch-target)]`}
          aria-label={t(
            props.isFullscreen
              ? "workspace.reviewStageExitFullscreenAria"
              : "workspace.reviewStageFullscreenAria",
          )}
          title={t(
            props.isFullscreen
              ? "workspace.reviewStageExitFullscreenTitle"
              : "workspace.reviewStageFullscreen",
          )}
          onClick={() => props.onToggleFullscreen()}
        >
          <Icon name={props.isFullscreen ? "close" : "fullscreen"} />
          <span>
            {t(
              props.isFullscreen ? "workspace.reviewStageExit" : "workspace.reviewStageFullscreen",
            )}
          </span>
        </button>
      </div>
    </div>
  );
}

function ReviewFeedbackHeader(props: {
  openCount: number;
  resolvedCount: number;
  revisionAction?: ReviewRevisionAction | undefined;
  showingResolved: boolean;
  onToggleResolved(): void;
}) {
  return (
    <header class="flex flex-wrap items-center justify-between gap-2">
      <div class="inline-flex items-center gap-2">
        <h3 class="m-0 font-sans text-xs font-semibold text-ink">{t("common.feedback")}</h3>
        <Show when={props.openCount > 0}>
          <span class="inline-flex min-w-4 items-center justify-center rounded-pill bg-metadata px-1.5 py-0 font-mono text-[11px] font-medium leading-[1.4] tabular-nums text-ink-muted">
            {props.openCount}
          </span>
        </Show>
      </div>
      <div class="inline-flex items-center gap-3">
        <Show when={props.resolvedCount > 0}>
          <button
            type="button"
            class="review-text-action cursor-pointer border-0 bg-transparent p-0 font-sans text-xs font-medium text-ink-muted hover:text-ink"
            aria-expanded={props.showingResolved ? "true" : "false"}
            onClick={() => props.onToggleResolved()}
          >
            {props.showingResolved
              ? t("workspace.reviewHideResolvedCount", { count: props.resolvedCount })
              : t("workspace.reviewResolvedCount", { count: props.resolvedCount })}
          </button>
        </Show>
        <Show when={props.revisionAction}>
          {(rev) => (
            <Button
              variant="primary"
              size="sm"
              class="whitespace-nowrap"
              disabled={rev().disabled}
              title={rev().disabledReason}
              onClick={() => rev().request()}
            >
              {t(rev().sending ? "common.requestingChangesCount" : "common.requestChangesCount", {
                count: rev().count,
              })}
            </Button>
          )}
        </Show>
      </div>
    </header>
  );
}

export function ReviewPanelBody(props: ReviewPanelBodyProps) {
  const view = () => (props.loadState.kind === "loaded" ? props.loadState.view : undefined);
  const changeID = createMemo(() => props.changeID);
  const [chosenStageTab, setChosenStageTab] = createSignal<"recording" | "preview" | undefined>(
    () => {
      changeID();
      return undefined;
    },
  );
  const [stageFullscreen, setStageFullscreen] = createSignal(false);
  const [pseudoFullscreen, setPseudoFullscreen] = createSignal(() => {
    changeID();
    return false;
  });
  let stageShell: HTMLDivElement | undefined;

  const isFullscreen = () => stageFullscreen() || pseudoFullscreen();
  const presentation = createMemo(() =>
    resolveReviewStagePresentation({
      recording: view()?.recording,
      scenarios: view()?.scenarios ?? [],
      hasLivePreview: Boolean(props.livePreview),
    }),
  );
  const stageMode = () =>
    chosenStageTab() ?? defaultReviewStageTab(presentation(), Boolean(props.livePreview));

  onSettled(() => {
    const onFullscreenChange = () => {
      const active = Boolean(stageShell && document.fullscreenElement === stageShell);
      setStageFullscreen(active);
      if (!active) setPseudoFullscreen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && pseudoFullscreen()) setPseudoFullscreen(false);
    };
    document.addEventListener("fullscreenchange", onFullscreenChange);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("fullscreenchange", onFullscreenChange);
      window.removeEventListener("keydown", onKeyDown);
    };
  });

  const toggleStageFullscreen = async () => {
    if (!stageShell) return;
    if (document.fullscreenElement === stageShell) {
      await document.exitFullscreen().catch(() => undefined);
      setPseudoFullscreen(false);
      return;
    }
    if (pseudoFullscreen()) return setPseudoFullscreen(false);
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
          when={props.loadState.kind === "failed"}
          fallback={<p role="status">{t("workspace.reviewLoading")}</p>}
        >
          <p role="status">
            {t("workspace.reviewUnavailableReload")}
            <Show when={props.compact || props.hasExternalActions}>
              {" "}
              <button type="button" class="quiet-button" onClick={() => props.onReload()}>
                {t("workspace.reviewReload")}
              </button>
            </Show>
          </p>
        </Show>
      }
    >
      {(currentView) => {
        const mode = () => presentation();
        const isPreview = () => stageMode() === "preview";
        const showMediaStage = () => mode() !== "collapsed" || Boolean(props.livePreview);
        const showStageTabs = () =>
          mode() !== "collapsed" &&
          mode() !== "preview" &&
          Boolean(props.livePreview || props.onOpenPreview);
        const floatingPinnedComposerOpen = () =>
          !props.compact &&
          stageMode() === "recording" &&
          props.showComposer &&
          props.composerPhase.capture?.context.source === "recording";
        const showInlineGeneralBar = () =>
          !props.compact &&
          !props.readOnly &&
          !floatingPinnedComposerOpen() &&
          props.composerPhase.kind !== "marking";
        const openItems = () => props.visibleFeedback.filter((item) => item.state !== "resolved");
        const resolvedItems = () =>
          props.visibleFeedback.filter((item) => item.state === "resolved");
        const showingResolved = () => props.resolvedOpen || props.compact;
        const showFeedbackHeader = () =>
          !props.compact &&
          (!props.readOnly || openItems().length > 0 || resolvedItems().length > 0);
        const feedbackRow = (item: () => ReviewFeedback) => (
          <FeedbackItem
            item={item()}
            mediaURL={props.mediaURL}
            readOnly={props.readOnly}
            canResolve={props.canDevelop || props.userID === item().authorId}
            busy={props.busy}
            previous={Boolean(
              currentView().currentCommitSha && item().commitSha !== currentView().currentCommitSha,
            )}
            pinLabel={String(currentView().feedback.findIndex((e) => e.id === item().id) + 1)}
            reply={props.draft.replies[item().id] ?? ""}
            onReply={(value) =>
              props.setDraft((prev) => ({
                ...prev,
                replies: { ...prev.replies, [item().id]: value },
              }))
            }
            canSeek={isFeedbackSeekable(item(), currentView())}
            onSeek={() => {
              const latest = view();
              if (!latest) return;
              setChosenStageTab("recording");
              props.onSeek(item(), latest);
            }}
            onAction={(action, reply) => props.onUpdateFeedback(item(), action, reply)}
          />
        );
        const runningTitle = () => currentView().scenarios.find((s) => s.status === null)?.title;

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
                      selectedScenario={props.selectedScenario}
                      onSelectScenario={(scenario) => props.onSelectedScenario(scenario.id)}
                    />
                  </div>
                }
              >
                <div
                  ref={stageShell}
                  class={`review-stage-shell group/stage relative flex flex-col min-w-0 [&:fullscreen]:fixed [&:fullscreen]:inset-0 [&:fullscreen]:z-[var(--layer-modal,200)] [&:fullscreen]:flex [&:fullscreen]:flex-col [&:fullscreen]:gap-0 [&:fullscreen]:p-4 [&:fullscreen]:bg-paper [&:fullscreen]:overflow-auto${
                    pseudoFullscreen()
                      ? " is-pseudo-fullscreen fixed inset-0 z-[var(--layer-modal,200)] flex flex-col gap-0 p-4 bg-paper overflow-auto"
                      : ""
                  }${isFullscreen() ? " is-fullscreen" : ""}`}
                  data-stage-mode={stageMode()}
                  data-stage-presentation={mode()}
                >
                  <ReviewStageBar
                    isPreview={isPreview()}
                    showStageTabs={showStageTabs()}
                    isFullscreen={isFullscreen()}
                    onSelectStage={(next) => {
                      if (next === "recording") setChosenStageTab("recording");
                      else if (props.livePreview) {
                        props.pauseStage();
                        setChosenStageTab("preview");
                      } else {
                        setChosenStageTab("recording");
                        props.onOpenPreview?.();
                      }
                    }}
                    onToggleFullscreen={() => void toggleStageFullscreen()}
                  />
                  <div hidden={isPreview() && Boolean(props.livePreview)}>
                    <Switch>
                      <Match when={mode() === "live-progress"}>
                        <div class="review-live-progress flex flex-col gap-2.5 p-3.5 bg-card">
                          <div class="flex items-center gap-2 text-xs font-medium text-ink">
                            <span
                              class="inline-block size-2 rounded-pill bg-river-deep animate-pulse flex-none"
                              aria-hidden="true"
                            />
                            <span>
                              {runningTitle()
                                ? t("workspace.recordingLiveScenarioRunning", {
                                    title: runningTitle() ?? "",
                                  })
                                : t("workspace.recordingEmptyCapturing")}
                            </span>
                          </div>
                          <RecordingScenarioSummary
                            view={currentView()}
                            selectedScenario={props.selectedScenario}
                            onSelectScenario={(scenario) => props.onSelectedScenario(scenario.id)}
                          />
                        </div>
                      </Match>
                      <Match when={mode() === "video"}>
                        <RecordingStage
                          view={currentView()}
                          mediaURL={props.mediaURL}
                          readOnly={props.readOnly}
                          locked={props.busy}
                          hasDraftBody={Boolean(props.draft.body.trim())}
                          markingVideo={props.composerPhase.kind === "marking"}
                          selectedScenario={props.selectedScenario}
                          showRecordingComposer={floatingPinnedComposerOpen()}
                          composer={props.composer()}
                          onCancelMarking={() =>
                            props.setComposerPhase((p) =>
                              p.kind === "marking" ? { kind: "closed", position: p.position } : p,
                            )
                          }
                          onSelectedScenario={props.onSelectedScenario}
                          onOpenComposer={() =>
                            props.setComposerPhase((p) => ({
                              kind: "open",
                              position: p.position,
                              capture: p.capture,
                            }))
                          }
                          onCapturedFrame={(captured: PanelReviewCapture) =>
                            props.setComposerPhase((p) => ({
                              kind: "marking",
                              position: p.position,
                              capture: captured,
                            }))
                          }
                          onSelectFramePoint={(x, y, rect, viewX, viewY) =>
                            props.setComposerPhase((p) => ({
                              kind: "open",
                              position: calculateComposerPosition(
                                stageShell?.getBoundingClientRect() ?? props.surfaceRect(),
                                rect,
                                viewX ?? x,
                                viewY ?? y,
                              ),
                              capture: p.capture
                                ? { ...p.capture, region: { x, y, width: 0.001, height: 0.001 } }
                                : undefined,
                            }))
                          }
                          onFocusFeedback={(item) => {
                            if (item.state === "resolved") props.onResolvedOpen(true);
                            props.onFocusFeedback(item);
                          }}
                          onError={props.onError}
                          onStageReady={props.onStageReady}
                          onRequestStageFullscreen={() => void toggleStageFullscreen()}
                        />
                      </Match>
                    </Switch>
                  </div>
                  <Show when={props.livePreview}>
                    {(renderPreview) => (
                      <div
                        class="review-live-preview-stage relative w-full h-[min(64vh,36rem)] min-h-[22rem] overflow-hidden rounded-md border border-line-subtle bg-card group-[.is-fullscreen]/stage:flex-auto group-[.is-fullscreen]/stage:h-auto group-[.is-fullscreen]/stage:min-h-0 [&>.runtime-workspace-tab]:h-full [&>.runtime-workspace]:h-full"
                        hidden={!isPreview()}
                        inert={!isPreview()}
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
                props.compact
                  ? "border-0 px-3 py-0"
                  : "mt-2 grid gap-3 border-t border-line-subtle pt-5"
              }`}
            >
              <Show when={showFeedbackHeader()}>
                <ReviewFeedbackHeader
                  openCount={openItems().length}
                  resolvedCount={resolvedItems().length}
                  revisionAction={props.revisionAction}
                  showingResolved={showingResolved()}
                  onToggleResolved={() => props.onResolvedOpen(!showingResolved())}
                />
              </Show>
              <Show when={showInlineGeneralBar()}>
                <ReviewComposer
                  attachmentScopeKey={`feedback:${props.changeID}:general`}
                  body={props.draft.body}
                  kind="thread"
                  busy={props.busy}
                  locked={false}
                  active={props.showComposer && !floatingPinnedComposerOpen()}
                  inlineBar={true}
                  placeholder={t("workspace.reviewInlineGeneralPlaceholder")}
                  onBody={(body) => props.setDraft((p) => ({ ...p, kind: "thread", body }))}
                  onKind={(kind) => props.setDraft((p) => ({ ...p, kind }))}
                  onSubmit={props.onSubmitGeneral}
                  onCancel={() => props.setDraft((p) => ({ ...p, body: "" }))}
                  onDismiss={() => props.setDraft((p) => ({ ...p, body: "" }))}
                />
              </Show>
              <div
                class={`review-feedback-list [&>.review-feedback:first-child]:pt-1${props.compact ? " empty:hidden" : ""}`}
              >
                <Show
                  when={openItems().length > 0 || (showingResolved() && resolvedItems().length > 0)}
                  fallback={
                    <Show when={props.compact && props.feedbackID}>
                      <p class="review-empty m-0 text-ink-muted">
                        {t("workspace.reviewFeedbackUnavailable")}
                      </p>
                    </Show>
                  }
                >
                  <For each={openItems()} keyed={(item) => item.id}>
                    {feedbackRow}
                  </For>
                  <Show when={showingResolved() && resolvedItems().length > 0}>
                    <div class="review-resolved opacity-80">
                      <For each={resolvedItems()} keyed={(item) => item.id}>
                        {feedbackRow}
                      </For>
                    </div>
                  </Show>
                </Show>
              </div>
            </div>
          </div>
        );
      }}
    </Show>
  );
}
