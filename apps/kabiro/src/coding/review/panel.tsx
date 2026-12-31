import type { JSX } from "@solidjs/web";
import { type Accessor, createContext, createMemo, createSignal, For, Show } from "solid-js";
import type { ReviewFeedback, VisualReview } from "#domain/review";
import { t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { createChangeEffect } from "../../shared/change-effect";
import {
  EvidenceDeckStage,
  EvidenceScenarioFilmstrip,
  type EvidenceStageMode,
} from "./evidence-deck";
import { FeedbackItem, ReviewComposer, type useReviewFeedback } from "./feedback-item";
import {
  defaultReviewStageTab,
  isFeedbackJumpable,
  type PanelReviewCapture,
  resolveEvidencePresentation,
  resolveInitialScenarioId,
  reviewMediaURL,
} from "./panel-state";

export type ReviewActions = {
  revision:
    | {
        count: number;
        disabled: boolean;
        disabledReason?: string | undefined;
        sending: boolean;
        canCarryApproval: boolean;
        carryDisabledReason?: string | undefined;
        request(carryApproval?: boolean): void;
      }
    | undefined;
  reload(): void;
};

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
  const [chosenTab, setChosenTab] = createSignal<"evidence" | "preview" | undefined>();
  const [selectedScenario, setSelectedScenario] = createSignal("");
  const [selectedPhase, setSelectedPhase] = createSignal<EvidenceStageMode>("after");
  const [generalComposerOpen, setGeneralComposerOpen] = createSignal(false);
  const [resolvedOpen, setResolvedOpen] = createSignal(false);
  const [staleExpanded, setStaleExpanded] = createSignal(false);
  let surface: HTMLElement | undefined;
  let stageShell: HTMLDivElement | undefined;

  const openItems = createMemo(() => review.feedback().filter((i) => i.state !== "resolved"));
  const resolvedItems = createMemo(() => review.feedback().filter((i) => i.state === "resolved"));
  createChangeEffect(
    () => `${props.userID}:${props.changeID}`,
    () => {
      setBody("");
      previewDraft.clear();
      setChosenTab(undefined);
      setSelectedScenario("");
      setSelectedPhase("after");
      setGeneralComposerOpen(false);
      setStaleExpanded(false);
      setResolvedOpen(
        Boolean(props.feedbackID && resolvedItems().some((i) => i.id === props.feedbackID)),
      );
    },
  );

  const activeScenarioId = createMemo(() => {
    const scenarios = review.view()?.scenarios ?? [];
    const cur = selectedScenario();
    if (cur && scenarios.some((s) => s.id === cur)) return cur;
    return resolveInitialScenarioId(scenarios);
  });

  const presentation = createMemo(() =>
    resolveEvidencePresentation({
      evidenceCurrent: review.view()?.evidenceCurrent,
      capturing: review.view()?.capturing,
      scenarios: review.view()?.scenarios ?? [],
      hasLivePreview: Boolean(props.livePreview),
    }),
  );
  createChangeEffect(
    () => presentation() === "stale-deck",
    (stale) => {
      if (!stale) setStaleExpanded(false);
    },
  );
  const stageMode = () =>
    chosenTab() ?? defaultReviewStageTab(presentation(), Boolean(props.livePreview));
  const visibleLivePreview = () =>
    props.active !== false && props.stageVisible !== false && stageMode() === "preview"
      ? props.livePreview
      : undefined;

  const openPreview = () => {
    if (props.livePreview) setChosenTab("preview");
    else props.onOpenPreview?.();
  };

  const jumpToEvidence = (scenarioId: string, phase?: "before" | "after") => {
    setChosenTab("evidence");
    setSelectedScenario(scenarioId);
    setSelectedPhase(phase ?? "after");
    if (presentation() === "stale-deck") setStaleExpanded(true);
    stageShell?.scrollIntoView({ block: "nearest" });
  };

  async function focusFeedback(item: ReviewFeedback) {
    const a = item.annotation;
    if (a?.source === "evidence") jumpToEvidence(a.scenarioId, a.phase);
    if (item.state === "resolved") {
      setResolvedOpen(true);
      await new Promise<void>((r) => requestAnimationFrame(() => r()));
    }
    const entry = surface?.querySelector<HTMLElement>(`#review-feedback-${item.id}`);
    entry?.scrollIntoView({ block: "nearest" });
    entry?.focus({ preventScroll: true });
  }

  const focusGeneralComposer = () => {
    setGeneralComposerOpen(true);
    requestAnimationFrame(() => {
      const textarea = surface?.querySelector<HTMLTextAreaElement>(
        ".review-general-composer textarea",
      );
      textarea?.focus();
      textarea?.scrollIntoView({ block: "nearest" });
    });
  };

  const deckEl = (cur: Accessor<VisualReview>, isPreview: Accessor<boolean>) => (
    <EvidenceDeckStage
      changeID={props.changeID}
      view={cur()}
      selectedScenario={activeScenarioId()}
      phase={selectedPhase()}
      readOnly={review.readOnly()}
      busy={review.action.busy()}
      active={props.active !== false && props.stageVisible !== false && !isPreview()}
      stageShell={() => stageShell}
      onSelectScenario={(id) => {
        setSelectedScenario(id);
        setSelectedPhase("after");
      }}
      onSelectPhase={setSelectedPhase}
      onSubmitFeedback={(text, capture) => review.createFeedback({ body: text, capture })}
      onFocusFeedback={(item) => void focusFeedback(item)}
      onRequestComment={focusGeneralComposer}
      onOpenPreview={props.livePreview || props.onOpenPreview ? openPreview : undefined}
    />
  );

  const evidenceBody = (cur: Accessor<VisualReview>, isPreview: Accessor<boolean>) => {
    const mode = presentation();
    if (mode === "deck") return deckEl(cur, isPreview);
    if (mode === "live-progress")
      return (
        <div class="flex flex-col gap-2.5 rounded-sm border border-line-subtle bg-subpane p-3.5">
          <span class="text-xs font-medium text-ink">
            {cur().scenarios.find((s) => s.status === null)?.title ??
              t("workspace.evidenceCapturing")}
          </span>
          <EvidenceScenarioFilmstrip
            changeID={props.changeID}
            scenarios={cur().scenarios}
            selectedScenario={activeScenarioId()}
            onSelectScenario={(s) => setSelectedScenario(s.id)}
          />
        </div>
      );
    if (mode === "stale-deck")
      return (
        <div class="flex flex-col gap-2.5">
          <div class="flex flex-wrap items-center justify-between gap-2 rounded-sm border border-line-subtle bg-subpane px-3 py-2 text-xs text-ink-muted">
            <span>{t("workspace.evidenceStaleNotice")}</span>
            <Button
              variant="ghost"
              size="xs"
              class="h-6 min-h-0 px-2 text-xs text-ink"
              aria-expanded={staleExpanded() ? "true" : "false"}
              onClick={() => setStaleExpanded((v) => !v)}
            >
              {t(
                staleExpanded()
                  ? "workspace.evidenceHidePrevious"
                  : "workspace.evidenceShowPrevious",
              )}
            </Button>
          </div>
          <Show when={staleExpanded()}>{deckEl(cur, isPreview)}</Show>
        </div>
      );
    return null;
  };

  const feedbackRow = (item: Accessor<ReviewFeedback>, cur: Accessor<VisualReview>) => (
    <FeedbackItem
      item={item()}
      mediaURL={(id) => reviewMediaURL(props.changeID, id)}
      currentUserID={props.userID}
      readOnly={review.readOnly()}
      canModerate={props.canDevelop}
      canResolve={props.canDevelop || props.userID === item().authorId}
      busy={review.action.busy()}
      reply={review.replies()[item().id] ?? ""}
      onReply={(v) => review.setReply(item().id, v)}
      canJump={isFeedbackJumpable(item(), cur())}
      onJump={() => {
        const a = item().annotation;
        if (a?.source === "evidence") jumpToEvidence(a.scenarioId, a.phase);
      }}
      onAction={(act, body, messageId) => review.updateFeedback(item(), act, body, messageId)}
    />
  );

  return (
    <section
      ref={surface}
      class="visual-review relative mb-3 min-w-0 font-sans text-sm leading-normal text-ink"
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
          const canReturnToEvidence = () =>
            presentation() !== "collapsed" && presentation() !== "preview";
          return (
            <div class="flex flex-col gap-4">
              {presentation() === "collapsed" && !props.livePreview ? (
                <div class="flex min-w-0 flex-col gap-2">
                  <p class="m-0 rounded-sm border border-line-subtle bg-subpane px-3 py-2 text-xs text-ink-muted">
                    {t("workspace.evidenceEmpty")}
                  </p>
                </div>
              ) : (
                <div ref={stageShell} class="review-stage-shell relative flex min-w-0 flex-col">
                  <div hidden={isPreview() && Boolean(props.livePreview)}>
                    {evidenceBody(cur, isPreview)}
                  </div>
                  <Show when={visibleLivePreview()}>
                    {(renderPreview) => (
                      <div class="flex flex-col gap-2">
                        <Show when={canReturnToEvidence()}>
                          <div class="flex items-center justify-between gap-2">
                            <button
                              type="button"
                              class="inline-flex h-6 min-h-0 cursor-pointer items-center gap-1 rounded-xs border-0 bg-transparent px-1.5 text-xs font-medium text-ink-muted hover:bg-row-hover hover:text-ink"
                              onClick={() => setChosenTab("evidence")}
                            >
                              ← {t("workspace.evidenceBackToEvidence")}
                            </button>
                          </div>
                        </Show>
                        <div class="relative h-[min(64vh,36rem)] min-h-[22rem] w-full overflow-hidden rounded-md border border-line-subtle bg-subpane [&>.runtime-workspace-tab]:h-full [&>.runtime-workspace]:h-full">
                          <PreviewFeedbackDraftContext value={previewDraft}>
                            {renderPreview()()}
                          </PreviewFeedbackDraftContext>
                        </div>
                      </div>
                    )}
                  </Show>
                </div>
              )}
              <Show
                when={
                  !review.readOnly() ||
                  openItems().length > 0 ||
                  resolvedItems().length > 0 ||
                  generalComposerOpen() ||
                  Boolean(body().trim())
                }
              >
                <div class="review-general-composer mt-1 grid min-w-0 gap-3 border-t border-line-subtle pt-4">
                  <header class="flex flex-wrap items-center justify-between gap-2">
                    <div class="inline-flex items-center gap-2">
                      <h3 class="m-0 text-xs font-semibold text-ink">{t("common.feedback")}</h3>
                      {openItems().length > 0 && (
                        <span class="rounded-pill bg-metadata px-1.5 font-mono text-2xs tabular-nums text-ink-muted">
                          {openItems().length}
                        </span>
                      )}
                      {review.readOnly() && (
                        <span class="rounded-pill border border-line-subtle bg-subpane px-2 py-0.5 text-2xs text-ink-faint">
                          {t("common.readOnly")}
                        </span>
                      )}
                    </div>
                    <div class="flex items-center gap-3">
                      <Show when={!review.readOnly() && !generalComposerOpen()}>
                        <button
                          type="button"
                          class="min-h-0 cursor-pointer border-0 bg-transparent p-0 text-xs font-medium text-ink-muted hover:text-ink"
                          onClick={focusGeneralComposer}
                        >
                          + {t("workspace.reviewAddGeneralComment")}
                        </button>
                      </Show>
                      {resolvedItems().length > 0 && (
                        <button
                          type="button"
                          class="min-h-0 cursor-pointer border-0 bg-transparent p-0 text-xs font-medium text-ink-muted hover:text-ink"
                          aria-expanded={resolvedOpen() ? "true" : "false"}
                          onClick={() => setResolvedOpen((v) => !v)}
                        >
                          {t(
                            resolvedOpen()
                              ? "workspace.reviewHideResolvedCount"
                              : "workspace.reviewResolvedCount",
                            { count: cur().resolvedTotal ?? resolvedItems().length },
                          )}
                        </button>
                      )}
                    </div>
                  </header>
                  <Show
                    when={!review.readOnly() && (generalComposerOpen() || Boolean(body().trim()))}
                  >
                    <ReviewComposer
                      attachmentScopeKey={`feedback:${props.changeID}:general`}
                      body={body()}
                      busy={review.action.busy()}
                      active={generalComposerOpen()}
                      placeholder={t("workspace.reviewInlineGeneralPlaceholder")}
                      onBody={setBody}
                      onClose={() => {
                        setBody("");
                        setGeneralComposerOpen(false);
                      }}
                      onSubmit={async (e) => {
                        e.preventDefault();
                        const text = body().trim();
                        if (
                          text &&
                          !review.action.busy() &&
                          (await review.createFeedback({ body: text }))
                        ) {
                          setBody("");
                          setGeneralComposerOpen(false);
                        }
                      }}
                    />
                  </Show>
                  <div class="review-feedback-list">
                    <For each={openItems()} keyed={(i) => i.id}>
                      {(item) => feedbackRow(item, cur)}
                    </For>
                    {resolvedOpen() && resolvedItems().length > 0 && (
                      <div class="opacity-80">
                        <For each={resolvedItems()} keyed={(i) => i.id}>
                          {(item) => feedbackRow(item, cur)}
                        </For>
                        <Show when={cur().hasMoreResolved}>
                          <div class="mt-2 flex justify-center">
                            <button
                              type="button"
                              class="min-h-0 cursor-pointer border-0 bg-transparent p-0 text-xs font-medium text-ink-muted hover:text-ink"
                              onClick={() => void review.loadMoreResolved()}
                            >
                              {t("workspace.reviewLoadMoreResolved")}
                            </button>
                          </div>
                        </Show>
                      </div>
                    )}
                  </div>
                </div>
              </Show>
            </div>
          );
        }}
      </Show>
    </section>
  );
}
