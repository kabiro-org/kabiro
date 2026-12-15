import type { JSX } from "@solidjs/web";
import {
  type Accessor,
  createContext,
  createMemo,
  createSignal,
  For,
  Match,
  onSettled,
  Show,
  Switch,
  useContext,
} from "solid-js";
import type { ReviewFeedback, VisualReview } from "#domain/review";
import { t } from "../../app/i18n/client";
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

type ReviewPanelBodyState = {
  loadState: ReviewLoadState;
  busy: boolean;
  composerPhase: ComposerPhase;
  draft: ReviewDraftState;
  selectedScenario: string;
  resolvedOpen: boolean;
  showComposer: boolean;
  visibleFeedback: ReviewFeedback[];
};

export type ReviewPanelContextValue = {
  panelProps: {
    readonly changeID: string;
    readonly compact?: boolean | undefined;
    readonly active?: boolean | undefined;
    readonly feedbackID?: string | undefined;
    readonly userID: string;
    readonly canDevelop: boolean;
    readonly livePreview?: (() => JSX.Element) | undefined;
    readonly onOpenPreview?: (() => void) | undefined;
    readonly onActions?: unknown;
  };
  viewKey: Accessor<string>;
  readOnly: Accessor<boolean>;
  state: Accessor<ReviewPanelBodyState>;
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
  pauseStage(): void;
  onResolvedOpen(open: boolean): void;
  setDraft(updater: (prev: ReviewDraftState) => ReviewDraftState): void;
  onSeek(item: ReviewFeedback, view: VisualReview): void;
  commandContext: PanelCommandContext;
};

export const ReviewPanelContext = createContext<ReviewPanelContextValue>();

function useReviewPanel(): ReviewPanelContextValue {
  const ctx = useContext(ReviewPanelContext);
  if (!ctx) throw new Error("ReviewPanelContext is missing.");
  return ctx;
}

const STAGE_TOOLBAR_BTN_CLASS =
  "inline-flex items-center gap-1.5 min-h-[1.75rem] px-2.5 py-0 border border-line-subtle rounded-sm bg-card shadow-none text-ink-muted font-sans text-xs font-medium leading-none cursor-pointer hover:text-ink hover:border-line-strong pointer-coarse:min-h-[var(--touch-target)] [&>svg]:size-[0.85rem]";

function ReviewStageToolbar(props: {
  stageMode: "recording" | "preview";
  primaryTabLabel: string;
  showStageTabs: boolean;
  isFullscreen: boolean;
  onSwitchStage(): void;
  onToggleFullscreen(): void;
}) {
  const panel = useReviewPanel();
  const isPreview = () => props.stageMode === "preview";
  return (
    <div
      class="review-stage-bar flex flex-wrap items-center justify-between gap-2 min-h-[2rem]"
      role="toolbar"
      aria-label={t("workspace.reviewStageModeAria")}
    >
      <div class="inline-flex flex-wrap items-center gap-x-2.5 gap-y-1 min-w-0 text-xs font-medium text-ink-muted">
        <span class="truncate text-ink">
          {isPreview() ? t("workspace.feedbackLivePreview") : props.primaryTabLabel}
        </span>
        <Show when={!panel.readOnly()}>
          <span class="review-stage-comment-cue inline-flex items-center gap-1 text-[11px] font-normal text-ink-faint [&>svg]:size-3 [&>svg]:flex-none">
            <Icon name="comment" />
            <span>
              {t(
                isPreview()
                  ? "workspace.reviewStageCommentCuePreview"
                  : "workspace.reviewStageCommentCueRecording",
              )}
            </span>
          </span>
        </Show>
      </div>
      <div class="review-stage-bar-end flex items-center gap-1.5 flex-none">
        <Show when={props.showStageTabs}>
          <button
            type="button"
            class={`review-stage-switch-action ${STAGE_TOOLBAR_BTN_CLASS}`}
            onClick={props.onSwitchStage}
          >
            <Icon name={isPreview() ? "play" : "preview"} />
            <span>{isPreview() ? props.primaryTabLabel : t("workspace.feedbackLivePreview")}</span>
          </button>
        </Show>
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
          onClick={props.onToggleFullscreen}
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

function ReviewStageContent(props: {
  mode: ReturnType<typeof resolveReviewStagePresentation>;
  view: VisualReview;
  floatingPinnedComposerOpen: boolean;
  stageRect(): DOMRect | undefined;
  onRequestStageFullscreen(): void;
}) {
  const panel = useReviewPanel();
  const activeRunningScenario = () =>
    props.view.scenarios.find((item) => item.status === null)?.title;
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
              {activeRunningScenario()
                ? t("workspace.recordingLiveScenarioRunning", {
                    title: activeRunningScenario() ?? "",
                  })
                : t("workspace.recordingEmptyCapturing")}
            </span>
          </div>
          <RecordingScenarioSummary
            view={props.view}
            selectedScenario={panel.state().selectedScenario}
            onSelectScenario={(scenario) => panel.onSelectedScenario(scenario.id)}
          />
        </div>
      </Match>
      <Match when={props.mode === "video"}>
        <RecordingStage
          view={props.view}
          viewKey={panel.viewKey()}
          mediaURL={panel.mediaURL}
          readOnly={panel.readOnly()}
          locked={panel.state().busy}
          hasDraftBody={Boolean(panel.state().draft.body.trim())}
          markingVideo={panel.state().composerPhase.kind === "marking"}
          selectedScenario={panel.state().selectedScenario}
          showRecordingComposer={props.floatingPinnedComposerOpen}
          composer={panel.composer()}
          onCancelMarking={() =>
            panel.setComposerPhase((prev) =>
              prev.kind === "marking" ? { kind: "closed", position: prev.position } : prev,
            )
          }
          onSelectedScenario={panel.onSelectedScenario}
          onOpenComposer={() =>
            panel.setComposerPhase((prev) => ({
              kind: "open",
              position: prev.position,
              capture: prev.capture,
            }))
          }
          onCapturedFrame={(captured: PanelReviewCapture) =>
            panel.setComposerPhase((prev) => ({
              kind: "marking",
              position: prev.position,
              capture: captured,
            }))
          }
          onSelectFramePoint={(x, y, rect, viewX, viewY) =>
            panel.setComposerPhase((prev) => ({
              kind: "open",
              position: calculateComposerPosition(
                props.stageRect() ?? panel.surfaceRect(),
                rect,
                viewX ?? x,
                viewY ?? y,
              ),
              capture: prev.capture
                ? { ...prev.capture, region: { x, y, width: 0.001, height: 0.001 } }
                : undefined,
            }))
          }
          onFocusFeedback={(item) => {
            if (item.state === "resolved") panel.onResolvedOpen(true);
            panel.onFocusFeedback(item);
          }}
          onError={panel.onError}
          onStageReady={panel.onStageReady}
          onRequestStageFullscreen={props.onRequestStageFullscreen}
        />
      </Match>
    </Switch>
  );
}

function ReviewFeedbackList(props: { view: VisualReview; onSeek(item: ReviewFeedback): void }) {
  const panel = useReviewPanel();
  const feedbackRow = (item: () => ReviewFeedback) => (
    <FeedbackItem
      item={item()}
      mediaURL={panel.mediaURL}
      readOnly={panel.readOnly()}
      canResolve={panel.panelProps.canDevelop || panel.panelProps.userID === item().authorId}
      busy={panel.state().busy}
      previous={Boolean(
        props.view.currentCommitSha && item().commitSha !== props.view.currentCommitSha,
      )}
      pinLabel={String(props.view.feedback.findIndex((entry) => entry.id === item().id) + 1)}
      reply={panel.state().draft.replies[item().id] ?? ""}
      onReply={(value) =>
        panel.setDraft((prev) => ({ ...prev, replies: { ...prev.replies, [item().id]: value } }))
      }
      canSeek={isFeedbackSeekable(item(), props.view)}
      onSeek={() => props.onSeek(item())}
      onAction={(action, reply) =>
        executeReviewCommand(panel.commandContext, "update", {
          commandId: crypto.randomUUID(),
          feedbackId: item().id,
          expectedVersion: item().version,
          action,
          ...(reply ? { body: reply } : {}),
        })
      }
    />
  );

  const openItems = () => panel.state().visibleFeedback.filter((item) => item.state !== "resolved");
  const resolvedItems = () =>
    panel.state().visibleFeedback.filter((item) => item.state === "resolved");

  return (
    <div
      class={`review-feedback-list [&>.review-feedback:first-child]:pt-1${panel.panelProps.compact ? " empty:hidden" : ""}`}
    >
      <Show
        when={panel.state().visibleFeedback.length}
        fallback={
          <Show when={!panel.panelProps.compact || panel.panelProps.feedbackID}>
            <p class="review-empty m-0 text-ink-muted">
              {t(
                panel.panelProps.compact
                  ? "workspace.reviewFeedbackUnavailable"
                  : "workspace.reviewNoFeedbackYet",
              )}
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
              panel.state().resolvedOpen ||
              Boolean(panel.panelProps.compact) ||
              resolvedItems().some((item) => item.id === panel.panelProps.feedbackID)
            }
            onOpenChange={(next) => panel.onResolvedOpen(next)}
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

export function ReviewPanelBody() {
  const panel = useReviewPanel();
  const view = () => {
    const state = panel.state().loadState;
    return state.kind === "loaded" ? state.view : undefined;
  };
  const changeID = createMemo(() => panel.panelProps.changeID);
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
  const hasPreview = () => Boolean(panel.panelProps.livePreview || panel.panelProps.onOpenPreview);

  const presentation = createMemo(() => {
    const current = view();
    return resolveReviewStagePresentation({
      recording: current?.recording,
      scenarios: current?.scenarios ?? [],
      hasLivePreview: Boolean(panel.panelProps.livePreview),
    });
  });
  const stageMode = () =>
    chosenStageTab() ??
    defaultReviewStageTab(presentation(), Boolean(panel.panelProps.livePreview));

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
          when={panel.state().loadState.kind === "failed"}
          fallback={<p role="status">{t("workspace.reviewLoading")}</p>}
        >
          <p role="status">
            {t("workspace.reviewUnavailableReload")}
            <Show when={panel.panelProps.compact || Boolean(panel.panelProps.onActions)}>
              {" "}
              <button type="button" class="quiet-button" onClick={panel.onReload}>
                {t("workspace.reviewReload")}
              </button>
            </Show>
          </p>
        </Show>
      }
    >
      {(currentView) => {
        const mode = () => presentation();
        const showMediaStage = () =>
          mode() !== "collapsed" || Boolean(panel.panelProps.livePreview);
        const showStageTabs = () => mode() !== "collapsed" && mode() !== "preview" && hasPreview();
        const floatingPinnedComposerOpen = () =>
          !panel.panelProps.compact &&
          stageMode() === "recording" &&
          panel.state().showComposer &&
          panel.state().composerPhase.capture?.context.source === "recording";
        const showInlineGeneralBar = () =>
          !panel.panelProps.compact &&
          !panel.readOnly() &&
          !floatingPinnedComposerOpen() &&
          panel.state().composerPhase.kind !== "marking";

        return (
          <div
            class={`review-layout ${
              panel.panelProps.compact
                ? "block pt-0 border-0"
                : `flex flex-col gap-4 ${panel.panelProps.onActions ? "border-t-0 pt-0" : "pt-1"}`
            }`}
          >
            <Show when={!panel.panelProps.compact}>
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
                      selectedScenario={panel.state().selectedScenario}
                      onSelectScenario={(scenario) => panel.onSelectedScenario(scenario.id)}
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
                    primaryTabLabel={t("workspace.reviewStageRecording")}
                    showStageTabs={showStageTabs()}
                    isFullscreen={isFullscreen()}
                    onSwitchStage={() => {
                      if (stageMode() === "preview") {
                        setChosenStageTab("recording");
                      } else if (panel.panelProps.livePreview) {
                        panel.pauseStage();
                        setChosenStageTab("preview");
                      } else {
                        setChosenStageTab("recording");
                        panel.panelProps.onOpenPreview?.();
                      }
                    }}
                    onToggleFullscreen={() => void toggleStageFullscreen()}
                  />

                  <div hidden={stageMode() === "preview" && Boolean(panel.panelProps.livePreview)}>
                    <ReviewStageContent
                      mode={mode()}
                      view={currentView()}
                      floatingPinnedComposerOpen={floatingPinnedComposerOpen()}
                      stageRect={() => stageShell?.getBoundingClientRect()}
                      onRequestStageFullscreen={() => void toggleStageFullscreen()}
                    />
                  </div>
                  <Show when={panel.panelProps.livePreview}>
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
                panel.panelProps.compact ? "border-0 px-3 py-0" : "pt-3 border-t border-line-subtle"
              }`}
            >
              <Show when={showInlineGeneralBar()}>
                <ReviewComposer
                  attachmentScopeKey={`feedback:${panel.panelProps.changeID}:general`}
                  body={panel.state().draft.body}
                  kind="thread"
                  busy={panel.state().busy}
                  locked={false}
                  active={panel.state().showComposer && !floatingPinnedComposerOpen()}
                  inlineBar={true}
                  placeholder={t("workspace.reviewInlineGeneralPlaceholder")}
                  onBody={(body) => panel.setDraft((prev) => ({ ...prev, kind: "thread", body }))}
                  onKind={(kind) => panel.setDraft((prev) => ({ ...prev, kind }))}
                  onSubmit={panel.onSubmitGeneral}
                  onCancel={() => panel.setDraft((prev) => ({ ...prev, body: "" }))}
                  onDismiss={() => panel.setDraft((prev) => ({ ...prev, body: "" }))}
                />
              </Show>
              <ReviewFeedbackList
                view={currentView()}
                onSeek={(item) => {
                  const latest = view();
                  if (!latest) return;
                  setChosenStageTab("recording");
                  panel.onSeek(item, latest);
                }}
              />
            </div>
          </div>
        );
      }}
    </Show>
  );
}
