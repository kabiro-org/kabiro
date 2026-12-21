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
import { t } from "../../app/i18n/client";
import { Icon } from "../../app/ui/icon";
import { Toggle, ToggleGroup } from "../../app/ui/tabs";
import { createChangeEffect } from "../../shared/change-effect";
import { FeedbackItem, ReviewComposer, useReviewFeedback } from "./feedback-item";
import {
  defaultReviewStageTab,
  isFeedbackSeekable,
  resolveRecordingNotice,
  resolveReviewStagePresentation,
  reviewMediaURL,
} from "./panel-state";
import { RecordingScenarioSummary, RecordingStage } from "./recording-stage";

export type ReviewActions = {
  revision:
    | {
        count: number;
        disabled: boolean;
        disabledReason?: string | undefined;
        sending: boolean;
        request(): void;
      }
    | undefined;
  reload(): void;
};

const STAGE_BTN =
  "inline-flex items-center gap-1.5 min-h-[1.65rem] px-2 py-0 border-0 rounded-xs bg-transparent shadow-none text-ink-muted font-sans text-xs font-medium leading-none cursor-pointer transition-colors hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] hover:text-ink [&>svg]:size-[0.85rem]";
const SEGMENTED_TAB =
  "review-stage-tab inline-flex items-center gap-1.5 min-h-[1.65rem] px-2 py-0 border-0 rounded-xs bg-transparent shadow-none text-ink-muted font-sans text-xs font-medium leading-none cursor-pointer transition-colors hover:text-ink aria-pressed:bg-[color-mix(in_srgb,var(--color-ink)_8%,transparent)] aria-pressed:text-ink [&>svg]:size-[0.8rem]";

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
  const review = useReviewFeedback({
    changeID: () => props.changeID,
    attemptID: () => props.attemptID,
    projectID: () => props.projectID,
    active: () => props.active !== false,
    readOnly: () => Boolean(props.readOnly),
    scope: viewKey,
  });

  const [body, setBody] = createSignal(() => {
    viewKey();
    return "";
  });
  const [chosenStageTab, setChosenStageTab] = createSignal<"recording" | "preview" | undefined>(
    () => {
      props.changeID;
      return undefined;
    },
  );
  const [stageFullscreen, setStageFullscreen] = createSignal(false);
  const [selectedScenario, setSelectedScenario] = createSignal(() => {
    viewKey();
    return "";
  });
  const [seekRequest, setSeekRequest] = createSignal<
    { seconds: number; scroll?: boolean; nonce: number } | undefined
  >(undefined);
  let [seekNonce, surface, stageShell] = [
    0,
    undefined as HTMLElement | undefined,
    undefined as HTMLDivElement | undefined,
  ];

  const openItems = createMemo(() => review.feedback().filter((i) => i.state !== "resolved"));
  const resolvedItems = createMemo(() => review.feedback().filter((i) => i.state === "resolved"));
  const [resolvedOpen, setResolvedOpen] = createSignal(() => {
    viewKey();
    return Boolean(props.feedbackID && resolvedItems().some((i) => i.id === props.feedbackID));
  });
  const presentation = createMemo(() =>
    resolveReviewStagePresentation({
      recording: review.view()?.recording,
      scenarios: review.view()?.scenarios ?? [],
      hasLivePreview: Boolean(props.livePreview),
    }),
  );
  const stageMode = () =>
    chosenStageTab() ?? defaultReviewStageTab(presentation(), Boolean(props.livePreview));

  const actions = createMemo<ReviewActions>(() => {
    const pending = pendingReviewThreads(review.feedback());
    return {
      revision:
        review.readOnly() || !pending.length
          ? undefined
          : {
              count: pending.length,
              disabled: review.action.busy() || review.view()?.canSendCorrections === false,
              disabledReason:
                review.view()?.canSendCorrections === false
                  ? t("tickets.actionTipRevisionBusy")
                  : undefined,
              sending: review.sendingRevision(),
              request: () => void review.sendRevision(pending),
            },
      reload: () => void review.forceReload(),
    };
  });

  const toggleStageFullscreen = async () => {
    if (!stageShell) return;
    if (document.fullscreenElement === stageShell)
      await document.exitFullscreen().catch(() => undefined);
    else await stageShell.requestFullscreen?.().catch(() => undefined);
  };

  async function focusFeedback(item: ReviewFeedback) {
    if (document.fullscreenElement) await document.exitFullscreen().catch(() => undefined);
    const a = item.annotation;
    if (a?.source === "recording" && a.recordingId === review.view()?.recording?.id) {
      setChosenStageTab("recording");
      setSeekRequest({ seconds: a.timestampMs / 1000, nonce: ++seekNonce });
    }
    if (item.state === "resolved") {
      setResolvedOpen(true);
      await new Promise<void>((r) => requestAnimationFrame(() => r()));
    }
    const entry = surface?.querySelector<HTMLElement>(`#review-feedback-${item.id}`);
    entry?.scrollIntoView({ block: "nearest" });
    entry?.focus({ preventScroll: true });
  }

  createChangeEffect(review.query.data, (res) => {
    if (res)
      props.onThreadCount?.(
        res.feedback.filter((i) => i.kind === "thread" && i.state !== "resolved").length,
      );
  });

  const selectStageTab = (next: "recording" | "preview" | undefined) => {
    if (next === "recording") setChosenStageTab("recording");
    else if (next === "preview") {
      if (props.livePreview) setChosenStageTab("preview");
      else {
        setChosenStageTab("recording");
        props.onOpenPreview?.();
      }
    }
  };

  onSettled(() => {
    const publish = untrack(() => props.onActions);
    publish?.(actions);
    const onFs = () =>
      setStageFullscreen(Boolean(stageShell && document.fullscreenElement === stageShell));
    document.addEventListener("fullscreenchange", onFs);
    return () => {
      document.removeEventListener("fullscreenchange", onFs);
      publish?.(undefined);
    };
  });

  const renderStageBar = (showStageTabs: boolean, isPreview: boolean) => (
    <div
      class="review-stage-bar flex flex-wrap items-center justify-between gap-2 pb-2"
      role="toolbar"
      aria-label={t("workspace.reviewStageModeAria")}
    >
      <Show
        when={showStageTabs}
        fallback={
          <span class="inline-flex items-center gap-1.5 text-xs font-medium text-ink-muted [&>svg]:size-3.5">
            <Icon name={isPreview ? "preview" : "play"} />
            <span class="truncate">
              {t(isPreview ? "workspace.feedbackLivePreview" : "workspace.reviewStageRecording")}
            </span>
          </span>
        }
      >
        <ToggleGroup
          class="inline-flex items-center gap-1"
          deselectable={false}
          value={[isPreview ? "preview" : "recording"]}
          onValueChange={(v) => selectStageTab(v[0] as "recording" | "preview" | undefined)}
        >
          <Toggle value="recording" class={SEGMENTED_TAB}>
            <Icon name="play" />
            <span>{t("workspace.reviewStageRecording")}</span>
          </Toggle>
          <Toggle value="preview" class={SEGMENTED_TAB}>
            <Icon name="preview" />
            <span>{t("workspace.feedbackLivePreview")}</span>
          </Toggle>
        </ToggleGroup>
      </Show>
      <button
        type="button"
        class={`review-stage-fullscreen-btn ${STAGE_BTN}`}
        aria-label={t(
          stageFullscreen()
            ? "workspace.reviewStageExitFullscreenAria"
            : "workspace.reviewStageFullscreenAria",
        )}
        title={t(
          stageFullscreen()
            ? "workspace.reviewStageExitFullscreenTitle"
            : "workspace.reviewStageFullscreen",
        )}
        onClick={() => void toggleStageFullscreen()}
      >
        <Icon name={stageFullscreen() ? "close" : "fullscreen"} />
        <span>
          {t(stageFullscreen() ? "workspace.reviewStageExit" : "workspace.reviewStageFullscreen")}
        </span>
      </button>
    </div>
  );

  const feedbackRow = (item: Accessor<ReviewFeedback>, cur: VisualReview) => (
    <FeedbackItem
      item={item()}
      mediaURL={(id) => reviewMediaURL(props.changeID, id)}
      readOnly={review.readOnly()}
      canResolve={props.canDevelop || props.userID === item().authorId}
      busy={review.action.busy()}
      previous={Boolean(cur.currentCommitSha && item().commitSha !== cur.currentCommitSha)}
      pinLabel={String(cur.feedback.findIndex((e) => e.id === item().id) + 1)}
      reply={review.replies()[item().id] ?? ""}
      onReply={(v) => review.setReply(item().id, v)}
      canSeek={isFeedbackSeekable(item(), cur)}
      onSeek={() => {
        const a = item().annotation;
        if (a?.source !== "recording" || a.recordingId !== review.view()?.recording?.id) return;
        setChosenStageTab("recording");
        setSeekRequest({ seconds: a.timestampMs / 1000, scroll: true, nonce: ++seekNonce });
      }}
      onAction={(act, reply) => review.updateFeedback(item(), act, reply)}
    />
  );

  return (
    <section
      ref={surface}
      class={[
        "visual-review relative mt-0 mb-3 min-w-0 font-sans text-sm leading-[1.5] text-ink",
        { "is-loading min-h-96": review.loadState().kind === "loading" },
      ]}
      aria-label={t("workspace.reviewSectionAria")}
    >
      <h3 class="sr-only">{t("common.review")}</h3>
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
              {t("workspace.reviewUnavailableReload")}{" "}
              <button type="button" class="quiet-button" onClick={() => void review.forceReload()}>
                {t("workspace.reviewReload")}
              </button>
            </p>
          </Show>
        }
      >
        {(cur) => {
          const mode = () => presentation();
          const isPreview = () => stageMode() === "preview";
          const showStageTabs = () =>
            mode() !== "collapsed" &&
            mode() !== "preview" &&
            Boolean(props.livePreview || props.onOpenPreview);
          const runningTitle = () => cur().scenarios.find((s) => s.status === null)?.title;
          return (
            <div class="review-layout flex flex-col gap-4">
              <Show
                when={mode() !== "collapsed" || Boolean(props.livePreview)}
                fallback={
                  <div class="review-stage-collapsed flex min-w-0 flex-col gap-2">
                    <Show when={resolveRecordingNotice(cur().recording)}>
                      {(n) => (
                        <p class="m-0 rounded-sm border border-line-subtle bg-subpane px-3 py-2 text-xs text-ink-muted">
                          {n()}
                        </p>
                      )}
                    </Show>
                    <RecordingScenarioSummary
                      view={cur()}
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
                    { "is-fullscreen": stageFullscreen() },
                  ]}
                  data-stage-mode={stageMode()}
                  data-stage-presentation={mode()}
                >
                  {renderStageBar(showStageTabs(), isPreview())}
                  <div hidden={isPreview() && Boolean(props.livePreview)}>
                    <Switch>
                      <Match when={mode() === "live-progress"}>
                        <div class="review-live-progress flex flex-col gap-2.5 rounded-sm border border-line-subtle bg-subpane p-3.5">
                          <div class="flex items-center gap-2 text-xs font-medium text-ink">
                            <span
                              class="inline-block size-2 flex-none animate-pulse rounded-pill bg-river-deep"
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
                            view={cur()}
                            selectedScenario={selectedScenario()}
                            onSelectScenario={(s) => setSelectedScenario(s.id)}
                          />
                        </div>
                      </Match>
                      <Match when={mode() === "video"}>
                        <RecordingStage
                          changeID={props.changeID}
                          view={cur()}
                          readOnly={review.readOnly()}
                          busy={review.action.busy()}
                          active={
                            props.active !== false && props.stageVisible !== false && !isPreview()
                          }
                          seekRequest={seekRequest()}
                          stageShell={() => stageShell}
                          onSubmitFeedback={(text, capture) =>
                            review.createFeedback({ body: text, kind: "thread", capture })
                          }
                          onFocusFeedback={(item) => void focusFeedback(item)}
                          onError={review.action.setError}
                          onToggleFullscreen={() => void toggleStageFullscreen()}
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
                      {openItems().length > 0 && (
                        <span class="inline-flex min-w-4 items-center justify-center rounded-pill bg-metadata px-1.5 font-mono text-[11px] font-medium tabular-nums text-ink-muted">
                          {openItems().length}
                        </span>
                      )}
                      {review.readOnly() && (
                        <span class="inline-flex items-center rounded-pill border border-line-subtle bg-subpane px-2 py-0.5 text-[11px] font-medium text-ink-faint">
                          {t("common.readOnly")}
                        </span>
                      )}
                    </div>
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
                  </header>
                </Show>
                <Show when={!review.readOnly()}>
                  <ReviewComposer
                    variant="inline"
                    attachmentScopeKey={`feedback:${props.changeID}:general`}
                    body={body()}
                    busy={review.action.busy()}
                    locked={false}
                    active={false}
                    placeholder={t("workspace.reviewInlineGeneralPlaceholder")}
                    onBody={setBody}
                    onSubmit={async (e) => {
                      e.preventDefault();
                      const text = body().trim();
                      if (!text || review.action.busy()) return;
                      if (await review.createFeedback({ body: text, kind: "thread" })) setBody("");
                    }}
                    onCancel={() => setBody("")}
                    onDismiss={() => setBody("")}
                  />
                </Show>
                <div class="review-feedback-list [&>.review-feedback:first-child]:pt-1">
                  <For each={openItems()} keyed={(i) => i.id}>
                    {(item) => feedbackRow(item, cur())}
                  </For>
                  <Show when={resolvedOpen() && resolvedItems().length > 0}>
                    <div class="review-resolved opacity-80">
                      <For each={resolvedItems()} keyed={(i) => i.id}>
                        {(item) => feedbackRow(item, cur())}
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
