import type { JSX } from "@solidjs/web";
import {
  type Accessor,
  createMemo,
  createSignal,
  For,
  Match,
  onSettled,
  Show,
  Switch,
  untrack,
} from "solid-js";
import { pendingReviewThreads, type ReviewFeedback, type VisualReview } from "#domain/review";
import { formatPlural, t } from "../../app/i18n/client";
import { createChangeEffect } from "../../shared/change-effect";
import { Button } from "../../app/ui/button";
import { TicketActionBar } from "../../app/ui/ticket-action-bar";
import { FeedbackItem, ReviewComposer, useReviewFeedback } from "./feedback-item";
import {
  type ComposerPhase,
  calculatePopoverPosition,
  createObjectURL,
  defaultReviewStageTab,
  focusFeedbackEntry,
  isFeedbackSeekable,
  type PanelReviewCapture,
  resolveRecordingNotice,
  resolveReviewStagePresentation,
  reviewMediaURL,
  reviewTime,
} from "./panel-state";
import {
  RecordingScenarioSummary,
  type RecordingStageHandle,
  ReviewStageBar,
} from "./player-controls";
import { RecordingStage } from "./recording-stage";

type ReviewRevisionAction = {
  count: number;
  disabled: boolean;
  disabledReason?: string | undefined;
  sending: boolean;
  request(): void;
};
export type ReviewActions = { revision: ReviewRevisionAction | undefined; reload(): void };

const composerSource = (c: PanelReviewCapture | undefined) =>
  !c
    ? undefined
    : c.context.source === "recording"
      ? t("workspace.feedbackVideoTime", { time: reviewTime((c.timestampMs ?? 0) / 1000, true) })
      : (c.element ?? c.page);

export function ReviewPanel(props: {
  changeID: string;
  attemptID?: string | undefined;
  userID: string;
  canDevelop: boolean;
  hideRevisionAction?: boolean | undefined;
  readOnly?: boolean;
  onThreadCount?: (count: number) => void;
  feedbackID?: string | undefined;
  active?: boolean | undefined;
  stageVisible?: boolean | undefined;
  projectID?: string | undefined;
  onOpenPreview?: (() => void) | undefined;
  livePreview?: (() => JSX.Element) | undefined;
  onActions?(actions: Accessor<ReviewActions | undefined> | undefined): void;
}) {
  const viewKey = createMemo(() => `${props.userID}:${props.changeID}`);
  const changeKey = createMemo(() => props.changeID);
  const review = useReviewFeedback({
    changeID: changeKey,
    attemptID: () => props.attemptID,
    projectID: () => props.projectID,
    active: () => props.active !== false,
    readOnly: () => Boolean(props.readOnly),
    scope: viewKey,
  });

  const [composerPhase, setComposerPhase] = createSignal<ComposerPhase>((): ComposerPhase => {
    viewKey();
    return { kind: "closed", position: { x: 12, y: 12 } };
  });
  const [body, setBody] = createSignal(() => {
    viewKey();
    return "";
  });
  const [chosenStageTab, setChosenStageTab] = createSignal<"recording" | "preview" | undefined>(
    () => {
      changeKey();
      return undefined;
    },
  );
  const [stageFullscreen, setStageFullscreen] = createSignal(false);
  const [pseudoFullscreen, setPseudoFullscreen] = createSignal(() => {
    changeKey();
    return false;
  });
  const [selectedScenario, setSelectedScenario] = createSignal(() => {
    viewKey();
    return "";
  });

  let surface: HTMLElement | undefined;
  let stageShell: HTMLDivElement | undefined;
  let stageHandle: RecordingStageHandle | undefined;

  const frameURL = createObjectURL(() => composerPhase().capture?.frame);
  const openItems = createMemo(() => review.feedback().filter((i) => i.state !== "resolved"));
  const resolvedItems = createMemo(() => review.feedback().filter((i) => i.state === "resolved"));
  const openThreadCount = createMemo(() => openItems().filter((i) => i.kind === "thread").length);
  const pendingThreads = createMemo(() => pendingReviewThreads(review.feedback()));
  const [resolvedOpen, setResolvedOpen] = createSignal(() => {
    viewKey();
    return Boolean(props.feedbackID && resolvedItems().some((i) => i.id === props.feedbackID));
  });

  const isFullscreen = () => stageFullscreen() || pseudoFullscreen();
  const presentation = createMemo(() =>
    resolveReviewStagePresentation({
      recording: review.view()?.recording,
      scenarios: review.view()?.scenarios ?? [],
      hasLivePreview: Boolean(props.livePreview),
    }),
  );
  const stageMode = () =>
    chosenStageTab() ?? defaultReviewStageTab(presentation(), Boolean(props.livePreview));

  async function submitFeedback(event: SubmitEvent) {
    event.preventDefault();
    const text = body().trim();
    if (!text || review.action.busy()) return;
    if (
      await review.createFeedback({ body: text, kind: "thread", capture: composerPhase().capture })
    ) {
      setBody("");
      setComposerPhase((prev) => ({ kind: "closed", position: prev.position }));
    }
  }

  const revisionAction = createMemo<ReviewRevisionAction | undefined>(() => {
    const pending = pendingThreads();
    if (review.readOnly() || !pending.length) return undefined;
    return {
      count: pending.length,
      disabled: review.action.busy() || review.view()?.canSendCorrections === false,
      disabledReason:
        review.view()?.canSendCorrections === false
          ? t("tickets.actionTipRevisionBusy")
          : undefined,
      sending: review.sendingRevision(),
      request: () => void review.sendRevision(pending),
    };
  });

  const canAddFeedback = () => Boolean(review.view()) && !review.readOnly();
  const showComposer = () => composerPhase().kind === "open" && !review.readOnly();
  const actions = createMemo<ReviewActions>(() => ({
    revision: revisionAction(),
    reload: () => void review.forceReload(),
  }));

  const toggleStageFullscreen = async () => {
    if (!stageShell) return;
    if (document.fullscreenElement === stageShell) {
      await document.exitFullscreen().catch(() => undefined);
      return void setPseudoFullscreen(false);
    }
    if (pseudoFullscreen()) return void setPseudoFullscreen(false);
    try {
      await stageShell.requestFullscreen();
    } catch {
      setPseudoFullscreen(true);
    }
  };

  onSettled(() => {
    if (props.stageVisible === false) stageHandle?.pause();
  });

  createChangeEffect(review.query.data, (result) => {
    if (result)
      props.onThreadCount?.(
        result.feedback.filter((i) => i.kind === "thread" && i.state !== "resolved").length,
      );
  });

  onSettled(() => {
    const publish = untrack(() => props.onActions);
    publish?.(actions);
    const onFullscreenChange = () => {
      const active = Boolean(stageShell && document.fullscreenElement === stageShell);
      setStageFullscreen(active);
      if (!active) setPseudoFullscreen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && pseudoFullscreen()) setPseudoFullscreen(false);
    };
    document.addEventListener("fullscreenchange", onFullscreenChange);
    window.addEventListener("keydown", onKeyDown);
    const visibility =
      typeof IntersectionObserver === "function" && surface
        ? new IntersectionObserver((entries) => {
            if (entries.some((e) => !e.isIntersecting) && props.active === false)
              stageHandle?.pause();
          })
        : undefined;
    if (visibility && surface) visibility.observe(surface);
    return () => {
      visibility?.disconnect();
      document.removeEventListener("fullscreenchange", onFullscreenChange);
      window.removeEventListener("keydown", onKeyDown);
      publish?.(undefined);
      stageHandle?.pause();
    };
  });

  const renderFloatingComposer = () => (
    <div
      class="review-composer-placement is-floating absolute left-[var(--review-composer-x)] top-[var(--review-composer-y)] z-30 w-80 max-w-[calc(100%-var(--space-6))] max-[780px]:static max-[780px]:mt-4 max-[780px]:w-full max-[780px]:max-w-full"
      style={{
        "--review-composer-x": `${composerPhase().position.x}px`,
        "--review-composer-y": `${composerPhase().position.y}px`,
      }}
    >
      <ReviewComposer
        attachmentScopeKey={`feedback:${props.changeID}:new`}
        body={body()}
        busy={review.action.busy()}
        locked={!review.view()}
        source={composerSource(composerPhase().capture)}
        image={composerPhase().capture?.frame ? frameURL() || undefined : undefined}
        onBody={setBody}
        active={props.active !== false && showComposer()}
        onSubmit={(event) => void submitFeedback(event)}
        onDismiss={() =>
          setComposerPhase((p) => ({ kind: "closed", position: p.position, capture: p.capture }))
        }
        onCancel={() => {
          setBody("");
          setComposerPhase((p) => ({ kind: "closed", position: p.position }));
        }}
      />
    </div>
  );

  const headerActions = () => {
    const rev = revisionAction();
    return [
      { id: "reload", label: t("workspace.reviewReload"), run: () => void review.forceReload() },
      ...(props.onOpenPreview
        ? [{ id: "preview", label: t("workspace.reviewOpenLivePreview"), run: props.onOpenPreview }]
        : []),
      ...(!review.readOnly()
        ? [
            {
              id: "feedback",
              label: t("common.addFeedback"),
              disabled: !canAddFeedback(),
              title: !review.view()
                ? t(
                    review.loadState().kind === "failed"
                      ? "workspace.reviewReloadBeforeFeedback"
                      : "workspace.reviewWaitBeforeFeedback",
                  )
                : undefined,
              run: () => {
                if (!canAddFeedback())
                  return review.action.setError(
                    t(
                      review.readOnly()
                        ? "workspace.reviewReadOnly"
                        : "workspace.reviewUnavailableReload",
                    ),
                  );
                setComposerPhase((p) => ({
                  kind: "open",
                  position: { x: Math.max(12, (surface?.clientWidth ?? 340) - 326), y: 12 },
                  capture: body().trim() ? p.capture : undefined,
                }));
              },
            },
          ]
        : []),
      ...(rev
        ? [
            {
              id: "revision",
              label: t(
                rev.sending ? "common.requestingChangesCount" : "common.requestChangesCount",
                { count: rev.count },
              ),
              disabled: rev.disabled,
              title:
                rev.disabledReason ??
                formatPlural(rev.count, {
                  one: "common.requestChangesTipOne",
                  other: "common.requestChangesTipOther",
                }),
              primary: true,
              run: () => rev.request(),
            },
          ]
        : []),
    ];
  };

  const feedbackRow = (item: Accessor<ReviewFeedback>, currentView: VisualReview) => (
    <FeedbackItem
      item={item()}
      mediaURL={(id) => reviewMediaURL(props.changeID, id)}
      readOnly={review.readOnly()}
      canResolve={props.canDevelop || props.userID === item().authorId}
      busy={review.action.busy()}
      previous={Boolean(
        currentView.currentCommitSha && item().commitSha !== currentView.currentCommitSha,
      )}
      pinLabel={String(currentView.feedback.findIndex((e) => e.id === item().id) + 1)}
      reply={review.replies()[item().id] ?? ""}
      onReply={(value) => review.setReply(item().id, value)}
      canSeek={isFeedbackSeekable(item(), currentView)}
      onSeek={() => {
        const latest = review.view();
        const a = item().annotation;
        if (!latest || a?.source !== "recording" || a.recordingId !== latest.recording?.id) return;
        setChosenStageTab("recording");
        stageHandle?.pause();
        stageHandle?.seek(a.timestampMs / 1000);
        stageHandle?.scrollIntoView();
      }}
      onAction={(act, reply) => review.updateFeedback(item(), act, reply)}
    />
  );

  return (
    <section
      ref={surface}
      class={[
        "visual-review relative mt-0 mb-3 min-w-0 font-sans text-sm font-normal leading-[1.5] text-ink",
        { "is-loading min-h-96": review.loadState().kind === "loading" },
      ]}
      aria-label={t("workspace.reviewSectionAria")}
    >
      <header
        class={[
          "review-heading",
          props.onActions ? "sr-only" : "mb-1 flex flex-wrap items-center justify-between gap-2",
        ]}
      >
        <div class="min-w-0">
          <h3 class="sr-only">{t("common.review")}</h3>
          <Show when={!props.onThreadCount && Boolean(review.view())}>
            <span class="review-thread-count text-xs text-ink-muted" role="status">
              {formatPlural(openThreadCount(), {
                zero: "workspace.reviewNoOpenThreads",
                one: "workspace.reviewOpenThreadsBlockOne",
                other: "workspace.reviewOpenThreadsBlockOther",
              })}
            </span>
          </Show>
        </div>
        <Show when={!props.onActions}>
          <TicketActionBar actions={headerActions()} />
        </Show>
      </header>
      <Show when={review.action.error()}>
        <p role="alert" class="review-error m-0 text-danger">
          {review.action.error()}
        </p>
      </Show>
      <Show when={review.action.notice()}>
        <p role="status" class="m-0">
          {review.action.notice()}
        </p>
      </Show>

      <Show
        when={review.view()}
        fallback={
          <Show
            when={review.loadState().kind === "failed"}
            fallback={<p role="status">{t("workspace.reviewLoading")}</p>}
          >
            <p role="status">
              {t("workspace.reviewUnavailableReload")}
              <Show when={props.onActions}>
                {" "}
                <button
                  type="button"
                  class="quiet-button"
                  onClick={() => void review.forceReload()}
                >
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
          const floatingPinned = () =>
            stageMode() === "recording" &&
            showComposer() &&
            composerPhase().capture?.context.source === "recording";
          const runningTitle = () => currentView().scenarios.find((s) => s.status === null)?.title;

          return (
            <div
              class={`review-layout flex flex-col gap-4 ${props.onActions ? "border-t-0 pt-0" : "pt-1"}`}
            >
              <Show
                when={mode() !== "collapsed" || Boolean(props.livePreview)}
                fallback={
                  <div class="review-stage-collapsed flex min-w-0 flex-col gap-2">
                    <Show when={resolveRecordingNotice(currentView().recording)}>
                      {(notice) => (
                        <p class="m-0 rounded-sm border border-line-subtle bg-subpane px-3 py-2 text-xs text-ink-muted">
                          {notice()}
                        </p>
                      )}
                    </Show>
                    <RecordingScenarioSummary
                      view={currentView()}
                      selectedScenario={selectedScenario()}
                      onSelectScenario={(s) => setSelectedScenario(s.id)}
                    />
                  </div>
                }
              >
                <div
                  ref={stageShell}
                  class={[
                    "review-stage-shell group/stage relative flex min-w-0 flex-col [&:fullscreen]:fixed [&:fullscreen]:inset-0 [&:fullscreen]:z-[var(--layer-modal,200)] [&:fullscreen]:overflow-auto [&:fullscreen]:bg-paper [&:fullscreen]:p-4",
                    {
                      "is-pseudo-fullscreen fixed inset-0 z-[var(--layer-modal,200)] overflow-auto bg-paper p-4":
                        pseudoFullscreen(),
                      "is-fullscreen": isFullscreen(),
                    },
                  ]}
                  data-stage-mode={stageMode()}
                  data-stage-presentation={mode()}
                >
                  <ReviewStageBar
                    isPreview={isPreview()}
                    showStageTabs={
                      mode() !== "collapsed" &&
                      mode() !== "preview" &&
                      Boolean(props.livePreview || props.onOpenPreview)
                    }
                    isFullscreen={isFullscreen()}
                    onSelectStage={(next) => {
                      if (next === "recording") setChosenStageTab("recording");
                      else if (props.livePreview) {
                        stageHandle?.pause();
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
                        <div class="review-live-progress flex flex-col gap-2.5 rounded-sm border border-line-subtle bg-subpane p-3.5">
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
                            selectedScenario={selectedScenario()}
                            onSelectScenario={(s) => setSelectedScenario(s.id)}
                          />
                        </div>
                      </Match>
                      <Match when={mode() === "video"}>
                        <RecordingStage
                          view={currentView()}
                          mediaURL={(id) => reviewMediaURL(props.changeID, id)}
                          state={{
                            readOnly: review.readOnly(),
                            locked: review.action.busy(),
                            hasDraftBody: Boolean(body().trim()),
                            markingVideo: composerPhase().kind === "marking",
                            selectedScenario: selectedScenario(),
                            showRecordingComposer: floatingPinned(),
                          }}
                          composer={renderFloatingComposer}
                          actions={{
                            onCancelMarking: () =>
                              setComposerPhase((p) =>
                                p.kind === "marking" ? { kind: "closed", position: p.position } : p,
                              ),
                            onSelectedScenario: setSelectedScenario,
                            onOpenComposer: () =>
                              setComposerPhase((p) => ({
                                kind: "open",
                                position: p.position,
                                capture: p.capture,
                              })),
                            onCapturedFrame: (capture) =>
                              setComposerPhase((p) => ({
                                kind: "marking",
                                position: p.position,
                                capture,
                              })),
                            onSelectFramePoint: (x, y, rect, viewX, viewY) =>
                              setComposerPhase((p) => ({
                                kind: "open",
                                position: calculatePopoverPosition(
                                  stageShell?.getBoundingClientRect() ??
                                    surface?.getBoundingClientRect(),
                                  rect,
                                  viewX ?? x,
                                  viewY ?? y,
                                ),
                                capture: p.capture
                                  ? { ...p.capture, region: { x, y, width: 0.001, height: 0.001 } }
                                  : undefined,
                              })),
                            onFocusFeedback: (item) => {
                              if (item.state === "resolved") setResolvedOpen(true);
                              void focusFeedbackEntry(
                                item,
                                review.view(),
                                stageHandle,
                                surface,
                                () => setResolvedOpen(true),
                              );
                            },
                            onError: review.action.setError,
                            onStageReady: (h) => {
                              stageHandle = h;
                            },
                            onRequestStageFullscreen: () => void toggleStageFullscreen(),
                          }}
                        />
                      </Match>
                    </Switch>
                  </div>
                  <Show when={props.livePreview}>
                    {(renderPreview) => (
                      <div
                        class="review-live-preview-stage relative h-[min(64vh,36rem)] min-h-[22rem] w-full overflow-hidden rounded-sm border border-line-subtle bg-subpane group-[.is-fullscreen]/stage:h-auto group-[.is-fullscreen]/stage:min-h-0 group-[.is-fullscreen]/stage:flex-auto [&>.runtime-workspace-tab]:h-full [&>.runtime-workspace]:h-full"
                        hidden={!isPreview()}
                        inert={!isPreview()}
                      >
                        {renderPreview()()}
                      </div>
                    )}
                  </Show>
                </div>
              </Show>

              <div class="review-discussion mt-2 grid min-w-0 gap-3 border-t border-line-subtle pt-5">
                <Show
                  when={!review.readOnly() || openItems().length > 0 || resolvedItems().length > 0}
                >
                  <header class="flex flex-wrap items-center justify-between gap-2">
                    <div class="inline-flex items-center gap-2">
                      <h3 class="m-0 font-sans text-xs font-semibold text-ink">
                        {t("common.feedback")}
                      </h3>
                      <Show when={openItems().length > 0}>
                        <span class="inline-flex min-w-4 items-center justify-center rounded-pill bg-metadata px-1.5 py-0 font-mono text-[11px] font-medium leading-[1.4] tabular-nums text-ink-muted">
                          {openItems().length}
                        </span>
                      </Show>
                      <Show when={review.readOnly()}>
                        <span class="inline-flex items-center rounded-pill border border-line-subtle bg-subpane px-2 py-0.5 text-[11px] font-medium text-ink-faint">
                          {t("common.readOnly")}
                        </span>
                      </Show>
                    </div>
                    <div class="inline-flex items-center gap-3">
                      <Show when={resolvedItems().length > 0}>
                        <button
                          type="button"
                          class="review-text-action cursor-pointer border-0 bg-transparent p-0 font-sans text-xs font-medium tabular-nums text-ink-muted hover:text-ink"
                          aria-expanded={resolvedOpen() ? "true" : "false"}
                          onClick={() => setResolvedOpen((v) => !v)}
                        >
                          {t(
                            resolvedOpen()
                              ? "workspace.reviewHideResolvedCount"
                              : "workspace.reviewResolvedCount",
                            { count: resolvedItems().length },
                          )}
                        </button>
                      </Show>
                      <Show when={!props.hideRevisionAction ? revisionAction() : undefined}>
                        {(rev) => (
                          <Button
                            variant="primary"
                            size="sm"
                            class="whitespace-nowrap tabular-nums"
                            disabled={rev().disabled}
                            title={rev().disabledReason}
                            onClick={() => rev().request()}
                          >
                            {t(
                              rev().sending
                                ? "common.requestingChangesCount"
                                : "common.requestChangesCount",
                              { count: rev().count },
                            )}
                          </Button>
                        )}
                      </Show>
                    </div>
                  </header>
                </Show>
                <Show
                  when={
                    !review.readOnly() && !floatingPinned() && composerPhase().kind !== "marking"
                  }
                >
                  <ReviewComposer
                    attachmentScopeKey={`feedback:${props.changeID}:general`}
                    body={body()}
                    busy={review.action.busy()}
                    locked={false}
                    active={showComposer() && !floatingPinned()}
                    inlineBar
                    placeholder={t("workspace.reviewInlineGeneralPlaceholder")}
                    onBody={setBody}
                    onSubmit={(event) => {
                      setComposerPhase((prev) => ({ kind: "closed", position: prev.position }));
                      void submitFeedback(event);
                    }}
                    onCancel={() => setBody("")}
                    onDismiss={() => setBody("")}
                  />
                </Show>
                <div class="review-feedback-list [&>.review-feedback:first-child]:pt-1">
                  <For each={openItems()} keyed={(item) => item.id}>
                    {(item) => feedbackRow(item, currentView())}
                  </For>
                  <Show when={resolvedOpen() && resolvedItems().length > 0}>
                    <div class="review-resolved opacity-80">
                      <For each={resolvedItems()} keyed={(item) => item.id}>
                        {(item) => feedbackRow(item, currentView())}
                      </For>
                    </div>
                  </Show>
                </div>
              </div>
            </div>
          );
        }}
      </Show>
    </section>
  );
}
