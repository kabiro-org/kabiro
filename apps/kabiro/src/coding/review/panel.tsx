import type { JSX } from "@solidjs/web";
import {
  type Accessor,
  createContext,
  createMemo,
  createSignal,
  For,
  onCleanup,
  Show,
} from "solid-js";
import type { ReviewFeedback, VisualReview } from "#domain/review";
import { t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Icon } from "../../app/ui/icon";
import { Toggle, ToggleGroup } from "../../app/ui/tabs";
import { createChangeEffect } from "../../shared/change-effect";
import { FeedbackItem, ReviewComposer, type useReviewFeedback } from "./feedback-item";
import {
  defaultReviewStageTab,
  isFeedbackSeekable,
  type PanelReviewCapture,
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

const TAB =
  "inline-flex items-center gap-1.5 min-h-[1.65rem] px-2 border-0 rounded-xs bg-transparent text-ink-muted text-xs font-medium cursor-pointer hover:text-ink aria-pressed:bg-[color-mix(in_srgb,var(--color-ink)_8%,transparent)] aria-pressed:text-ink [&>svg]:size-3";

type PreviewFeedbackDraft = { body: string; capture: PanelReviewCapture | undefined };

export function createPreviewFeedbackDraft() {
  const empty = (): PreviewFeedbackDraft => ({ body: "", capture: undefined });
  const [draft, setDraft] = createSignal({ scope: "", ...empty() });
  return {
    read: (scope: string): PreviewFeedbackDraft => (draft().scope === scope ? draft() : empty()),
    activate: (scope: string) =>
      setDraft((current) => (current.scope === scope ? current : { scope, ...empty() })),
    update: (scope: string, patch: Partial<PreviewFeedbackDraft>) =>
      setDraft((current) => ({
        ...(current.scope === scope ? current : { scope, ...empty() }),
        ...patch,
      })),
    clear: () => setDraft({ scope: "", ...empty() }),
  };
}

export const PreviewFeedbackDraftContext =
  createContext<ReturnType<typeof createPreviewFeedbackDraft>>();

export function ReviewPanel(props: {
  review: ReturnType<typeof useReviewFeedback>;
  changeID: string;
  userID: string;
  canDevelop: boolean;
  feedbackID?: string | undefined;
  active?: boolean | undefined;
  stageVisible?: boolean | undefined;
  onOpenPreview?: (() => void) | undefined;
  livePreview?: (() => JSX.Element) | undefined;
}) {
  const review = props.review;
  const [body, setBody] = createSignal("");
  const previewDraft = createPreviewFeedbackDraft();
  const [chosenTab, setChosenTab] = createSignal<"recording" | "preview" | undefined>();
  const [selectedScenario, setSelectedScenario] = createSignal("");
  const [resolvedOpen, setResolvedOpen] = createSignal(false);
  const [staleExpanded, setStaleExpanded] = createSignal(false);
  let seekRecording: ((seconds: number, scroll?: boolean) => void) | undefined;
  let pendingSeekRaf = 0;
  let surface: HTMLElement | undefined;
  let stageShell: HTMLDivElement | undefined;

  const cancelPendingSeek = () => {
    if (pendingSeekRaf) {
      cancelAnimationFrame(pendingSeekRaf);
      pendingSeekRaf = 0;
    }
  };
  onCleanup(cancelPendingSeek);

  const openItems = createMemo(() => review.feedback().filter((i) => i.state !== "resolved"));
  const resolvedItems = createMemo(() => review.feedback().filter((i) => i.state === "resolved"));
  createChangeEffect(
    () => `${props.userID}:${props.changeID}`,
    () => {
      cancelPendingSeek();
      setBody("");
      previewDraft.clear();
      setChosenTab(undefined);
      setSelectedScenario("");
      setStaleExpanded(false);
      setResolvedOpen(
        Boolean(props.feedbackID && resolvedItems().some((i) => i.id === props.feedbackID)),
      );
    },
  );

  const presentation = createMemo(() =>
    resolveReviewStagePresentation({
      recording: review.view()?.recording,
      recordingCurrent: review.view()?.recordingCurrent,
      scenarios: review.view()?.scenarios ?? [],
      hasLivePreview: Boolean(props.livePreview),
    }),
  );
  createChangeEffect(
    () => presentation() === "stale-video",
    (stale) => {
      if (!stale) {
        cancelPendingSeek();
        setStaleExpanded(false);
      }
    },
  );
  const stageMode = () =>
    chosenTab() ?? defaultReviewStageTab(presentation(), Boolean(props.livePreview));
  const visibleLivePreview = () =>
    props.active !== false && props.stageVisible !== false && stageMode() === "preview"
      ? props.livePreview
      : undefined;

  const seekInRecording = (seconds: number, scroll?: boolean) => {
    cancelPendingSeek();
    setChosenTab("recording");
    if (presentation() === "stale-video" && !staleExpanded()) {
      const expectedScope = `${props.userID}:${props.changeID}`;
      const expectedRecID = review.view()?.recording?.id;
      setStaleExpanded(true);
      pendingSeekRaf = requestAnimationFrame(() => {
        pendingSeekRaf = 0;
        if (
          `${props.userID}:${props.changeID}` !== expectedScope ||
          review.view()?.recording?.id !== expectedRecID ||
          !staleExpanded()
        )
          return;
        seekRecording?.(seconds, scroll);
      });
      return;
    }
    seekRecording?.(seconds, scroll);
  };

  async function focusFeedback(item: ReviewFeedback) {
    const a = item.annotation;
    if (a?.source === "recording" && a.recordingId === review.view()?.recording?.id)
      seekInRecording(a.timestampMs / 1000);
    if (item.state === "resolved") {
      setResolvedOpen(true);
      await new Promise<void>((r) => requestAnimationFrame(() => r()));
    }
    const entry = surface?.querySelector<HTMLElement>(`#review-feedback-${item.id}`);
    entry?.scrollIntoView({ block: "nearest" });
    entry?.focus({ preventScroll: true });
  }

  const recordingStageEl = (cur: Accessor<VisualReview>, isPreview: Accessor<boolean>) => (
    <RecordingStage
      changeID={props.changeID}
      view={cur()}
      readOnly={review.readOnly()}
      busy={review.action.busy()}
      active={props.active !== false && props.stageVisible !== false && !isPreview()}
      onRegisterSeek={(fn) => {
        seekRecording = fn;
      }}
      stageShell={() => stageShell}
      onSubmitFeedback={(text, capture) => review.createFeedback({ body: text, capture })}
      onFocusFeedback={(item) => void focusFeedback(item)}
      onError={review.action.setError}
    />
  );

  const recordingBody = (cur: Accessor<VisualReview>, isPreview: Accessor<boolean>) => {
    const mode = presentation();
    if (mode === "video") return recordingStageEl(cur, isPreview);
    if (mode === "live-progress")
      return (
        <div class="flex flex-col gap-2.5 rounded-sm border border-line-subtle bg-subpane p-3.5">
          <span class="text-xs font-medium text-ink">
            {cur().scenarios.find((s) => s.status === null)?.title ??
              t("workspace.recordingEmptyCapturing")}
          </span>
          <RecordingScenarioSummary
            view={cur()}
            selectedScenario={selectedScenario()}
            onSelectScenario={(s) => setSelectedScenario(s.id)}
          />
        </div>
      );
    if (mode === "stale-video")
      return (
        <div class="flex flex-col gap-2.5">
          <div class="flex flex-wrap items-center justify-between gap-2 rounded-sm border border-line-subtle bg-subpane px-3 py-2 text-xs text-ink-muted">
            <span>
              {t("workspace.recordingStaleNotice", {
                sha: cur().recording?.commitSha.slice(0, 7) ?? "",
              })}
            </span>
            <Button
              variant="ghost"
              size="xs"
              class="h-6 min-h-0 px-2 text-xs text-ink"
              aria-expanded={staleExpanded() ? "true" : "false"}
              onClick={() => setStaleExpanded((v) => !v)}
            >
              {t(
                staleExpanded()
                  ? "workspace.recordingHidePrevious"
                  : "workspace.recordingShowPrevious",
              )}
            </Button>
          </div>
          <Show when={staleExpanded()}>{recordingStageEl(cur, isPreview)}</Show>
        </div>
      );
    return null;
  };

  const feedbackRow = (item: Accessor<ReviewFeedback>, cur: Accessor<VisualReview>) => (
    <FeedbackItem
      item={item()}
      mediaURL={(id) => reviewMediaURL(props.changeID, id)}
      readOnly={review.readOnly()}
      canResolve={props.canDevelop || props.userID === item().authorId}
      busy={review.action.busy()}
      reply={review.replies()[item().id] ?? ""}
      onReply={(v) => review.setReply(item().id, v)}
      canSeek={isFeedbackSeekable(item(), cur())}
      onSeek={() => {
        const a = item().annotation;
        if (a?.source === "recording" && a.recordingId === review.view()?.recording?.id)
          seekInRecording(a.timestampMs / 1000, true);
      }}
      onAction={(act, reply) => review.updateFeedback(item(), act, reply)}
    />
  );

  return (
    <section
      ref={surface}
      class="visual-review relative mb-3 min-w-0 font-sans text-sm leading-[1.5] text-ink"
      aria-label={t("workspace.reviewSectionAria")}
    >
      {review.action.error() && (
        <p role="alert" class="m-0 text-danger">
          {review.action.error()}
        </p>
      )}
      {review.action.notice() && (
        <p role="status" class="m-0">
          {review.action.notice()}
        </p>
      )}
      <Show
        when={review.view()}
        fallback={
          review.query.error() ? (
            <p role="status">
              {t("workspace.reviewUnavailableReload")}{" "}
              <Button variant="quiet" size="md" onClick={() => void review.forceReload()}>
                {t("workspace.reviewReload")}
              </Button>
            </p>
          ) : (
            <p role="status">{t("workspace.reviewLoading")}</p>
          )
        }
      >
        {(cur) => {
          const isPreview = () => stageMode() === "preview";
          const showTabs = () =>
            presentation() !== "collapsed" &&
            presentation() !== "preview" &&
            Boolean(props.livePreview || props.onOpenPreview);
          const notice = () => resolveRecordingNotice(cur().recording);
          const collapsedNotice = () =>
            notice() ?? (cur().scenarios.length > 0 ? t("workspace.recordingCodeOnly") : undefined);
          return (
            <div class="flex flex-col gap-4">
              {presentation() === "collapsed" && !props.livePreview ? (
                <div class="flex min-w-0 flex-col gap-2">
                  {collapsedNotice() && (
                    <p class="m-0 rounded-sm border border-line-subtle bg-subpane px-3 py-2 text-xs text-ink-muted">
                      {collapsedNotice()}
                    </p>
                  )}
                  <RecordingScenarioSummary
                    view={cur()}
                    selectedScenario={selectedScenario()}
                    onSelectScenario={(s) => setSelectedScenario(s.id)}
                  />
                </div>
              ) : (
                <div ref={stageShell} class="review-stage-shell relative flex min-w-0 flex-col">
                  {showTabs() && (
                    <div
                      class="pb-2"
                      role="toolbar"
                      aria-label={t("workspace.reviewStageModeAria")}
                    >
                      <ToggleGroup
                        class="inline-flex items-center gap-1"
                        deselectable={false}
                        value={[isPreview() ? "preview" : "recording"]}
                        onValueChange={(v) => {
                          if (v[0] === "recording") setChosenTab("recording");
                          else if (v[0] === "preview")
                            props.livePreview ? setChosenTab("preview") : props.onOpenPreview?.();
                        }}
                      >
                        <Toggle value="recording" class={TAB}>
                          <Icon name="play" />
                          {t("workspace.reviewStageRecording")}
                        </Toggle>
                        <Toggle value="preview" class={TAB}>
                          <Icon name="preview" />
                          {t("workspace.feedbackLivePreview")}
                        </Toggle>
                      </ToggleGroup>
                    </div>
                  )}
                  <div hidden={isPreview() && Boolean(props.livePreview)}>
                    {recordingBody(cur, isPreview)}
                  </div>
                  <Show when={visibleLivePreview()}>
                    {(renderPreview) => (
                      <div class="flex flex-col gap-2">
                        {notice() && (
                          <p class="m-0 rounded-sm border border-line-subtle bg-subpane px-3 py-1.5 text-xs text-ink-muted">
                            {notice()}
                          </p>
                        )}
                        <div class="relative h-[min(64vh,36rem)] min-h-[22rem] w-full overflow-hidden rounded-sm border border-line-subtle bg-subpane [&>.runtime-workspace-tab]:h-full [&>.runtime-workspace]:h-full">
                          <PreviewFeedbackDraftContext value={previewDraft}>
                            {renderPreview()()}
                          </PreviewFeedbackDraftContext>
                        </div>
                      </div>
                    )}
                  </Show>
                </div>
              )}
              <div class="mt-2 grid min-w-0 gap-3 border-t border-line-subtle pt-5">
                <header class="flex flex-wrap items-center justify-between gap-2">
                  <div class="inline-flex items-center gap-2">
                    <h3 class="m-0 text-xs font-semibold text-ink">{t("common.feedback")}</h3>
                    {openItems().length > 0 && (
                      <span class="rounded-pill bg-metadata px-1.5 font-mono text-[11px] tabular-nums text-ink-muted">
                        {openItems().length}
                      </span>
                    )}
                    {review.readOnly() && (
                      <span class="rounded-pill border border-line-subtle bg-subpane px-2 py-0.5 text-[11px] text-ink-faint">
                        {t("common.readOnly")}
                      </span>
                    )}
                  </div>
                  {resolvedItems().length > 0 && (
                    <button
                      type="button"
                      class="cursor-pointer border-0 bg-transparent p-0 text-xs font-medium text-ink-muted hover:text-ink"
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
                  )}
                </header>
                {!review.readOnly() && (
                  <ReviewComposer
                    attachmentScopeKey={`feedback:${props.changeID}:general`}
                    body={body()}
                    busy={review.action.busy()}
                    active={false}
                    placeholder={t("workspace.reviewInlineGeneralPlaceholder")}
                    onBody={setBody}
                    onSubmit={async (e) => {
                      e.preventDefault();
                      const text = body().trim();
                      if (
                        text &&
                        !review.action.busy() &&
                        (await review.createFeedback({ body: text }))
                      )
                        setBody("");
                    }}
                  />
                )}
                <div class="review-feedback-list">
                  <For each={openItems()} keyed={(i) => i.id}>
                    {(item) => feedbackRow(item, cur)}
                  </For>
                  {resolvedOpen() && resolvedItems().length > 0 && (
                    <div class="opacity-80">
                      <For each={resolvedItems()} keyed={(i) => i.id}>
                        {(item) => feedbackRow(item, cur)}
                      </For>
                    </div>
                  )}
                </div>
              </div>
            </div>
          );
        }}
      </Show>
    </section>
  );
}
