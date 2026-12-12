import type { JSX } from "@solidjs/web";
import {
  type Accessor,
  createEffect,
  createMemo,
  createSignal,
  onSettled,
  Show,
  untrack,
} from "solid-js";
import { pendingReviewThreads, type ReviewFeedback, type VisualReview } from "#domain/review";
import { formatPlural, t } from "../../app/i18n/client";
import { createChangeEffect, createLiveQuery } from "../../app/realtime/reads";
import { TicketActionBar } from "../../app/ui/ticket-action-bar";
import { serverCall } from "../../platform/server-functions/result";
import { getVisualReview } from "../../platform/server-functions/review";
import { ReviewComposer } from "./feedback-item";
import { ReviewPanelBody } from "./panel-body";
import {
  executeReviewCommand,
  focusFeedbackEntry,
  mountReviewScope,
  type PanelCommandContext,
  reviewMediaURL,
  seekFeedbackOnStage,
  submitReviewFeedback,
} from "./panel-commands";
import * as machine from "./panel-state";
import {
  calculateAddFeedbackPosition,
  countOpenThreads,
  type PanelReviewCapture,
  type PendingReviewCommand,
  reviewCommandKey,
  reviewTime,
  reviewViewKey,
} from "./panel-state";
import type { RecordingStageHandle } from "./player-controls";

export type ReviewRevisionAction = {
  count: number;
  disabled: boolean;
  disabledReason?: string | undefined;
  sending: boolean;
  request(): void;
};

export type ReviewActions = {
  revision: ReviewRevisionAction | undefined;
  addFeedback: (() => void) | undefined;
  reload(): void;
};

export function ReviewThreadStatus(props: { count: number }) {
  return (
    <span
      class="review-thread-count text-ink-muted text-xs [.ticket-document.has-review_.ticket-status-context_&]:whitespace-normal"
      role="status"
    >
      {formatPlural(props.count, {
        zero: "workspace.reviewNoOpenThreads",
        one: "workspace.reviewOpenThreadsBlockOne",
        other: "workspace.reviewOpenThreadsBlockOther",
      })}
    </span>
  );
}

export type ReviewCapture = PanelReviewCapture;

function localizedComposerSource(capture: PanelReviewCapture | undefined): string | undefined {
  if (!capture) return undefined;
  return capture.context.source === "recording"
    ? t("workspace.feedbackVideoTime", {
        time: reviewTime((capture.timestampMs ?? 0) / 1000, true),
      })
    : (capture.element ?? capture.page);
}

function ReviewPanelHeader(props: {
  compact: boolean;
  hasExternalActions: boolean;
  showThreadStatus: boolean;
  openCount: number;
  readOnly: boolean;
  hasView: boolean;
  loadFailed: boolean;
  canAddFeedback: boolean;
  feedbackID: string | undefined;
  revision: ReviewRevisionAction | undefined;
  onReload(): void;
  onOpenPreview?: (() => void) | undefined;
  onAddFeedback(): void;
}) {
  const revisionActions = () => {
    const action = props.revision;
    return action
      ? [
          {
            id: "revision",
            label: formatPlural(
              action.count,
              action.sending
                ? {
                    one: "workspace.reviewRequestingRevisionOne",
                    other: "workspace.reviewRequestingRevisionOther",
                  }
                : {
                    one: "workspace.reviewRequestRevisionOne",
                    other: "workspace.reviewRequestRevisionOther",
                  },
            ),
            disabled: action.disabled,
            title:
              action.disabledReason ??
              formatPlural(action.count, {
                one: "workspace.reviewReviseThreadsTitleOne",
                other: "workspace.reviewReviseThreadsTitleOther",
              }),
            primary: true,
            run: () => props.revision?.request(),
          },
        ]
      : [];
  };
  return (
    <header
      class={`review-heading ${
        props.compact
          ? "hidden"
          : props.hasExternalActions
            ? "sr-only"
            : "flex items-center justify-between flex-wrap gap-2 mb-1"
      }`}
    >
      <div class="min-w-0">
        <h3
          class={
            !props.compact || props.feedbackID
              ? "sr-only"
              : "m-0 font-sans text-lg font-medium leading-[1.4]"
          }
        >
          {props.compact
            ? props.feedbackID
              ? t("workspace.reviewFeedbackHeading")
              : t("workspace.reviewCommentOnPreviewHeading")
            : t("workspace.reviewHeading")}
        </h3>
        <Show when={props.showThreadStatus}>
          <ReviewThreadStatus count={props.openCount} />
        </Show>
      </div>
      <Show when={!props.compact && !props.hasExternalActions}>
        <TicketActionBar
          actions={[
            { id: "reload", label: t("workspace.reviewReload"), run: props.onReload },
            ...(props.onOpenPreview
              ? [
                  {
                    id: "preview",
                    label: t("workspace.reviewOpenLivePreview"),
                    run: props.onOpenPreview,
                  },
                ]
              : []),
            ...(!props.readOnly
              ? [
                  {
                    id: "feedback",
                    label: t("workspace.reviewAddFeedback"),
                    disabled: !props.canAddFeedback,
                    title: !props.hasView
                      ? props.loadFailed
                        ? t("workspace.reviewReloadBeforeFeedback")
                        : t("workspace.reviewWaitBeforeFeedback")
                      : undefined,
                    run: props.onAddFeedback,
                  },
                ]
              : []),
            ...revisionActions(),
          ]}
        />
      </Show>
    </header>
  );
}

function ReviewPanelStatus(props: {
  banner: machine.ReviewBannerState;
  commandState: machine.ReviewCommandState;
  onRetry(command: PendingReviewCommand): void;
}) {
  const retry = () => machine.pendingRetryCommand(props.commandState);
  return (
    <>
      <Show when={props.banner.error}>
        <p role="alert" class="review-error m-0 text-danger">
          {props.banner.error}{" "}
          <Show when={retry()}>
            {(pending) => (
              <button
                type="button"
                class="text-button"
                disabled={machine.isCommandBusy(props.commandState)}
                onClick={() => props.onRetry(pending())}
              >
                {pending().action === "send"
                  ? t("workspace.reviewRetryCorrection")
                  : t("workspace.reviewRetrySave")}
              </button>
            )}
          </Show>
        </p>
      </Show>
      <Show when={props.banner.notice}>
        <p role="status" class="m-0">
          {props.banner.notice}
        </p>
      </Show>
    </>
  );
}

function ReviewPanelComposerPlacement(props: {
  changeID: string;
  compact: boolean;
  active: boolean;
  hasView: boolean;
  draft: machine.ReviewDraftState;
  composerPhase: machine.ComposerPhase;
  commandState: machine.ReviewCommandState;
  frameURL: string;
  setDraft(updater: (prev: machine.ReviewDraftState) => machine.ReviewDraftState): void;
  setComposerPhase(updater: (prev: machine.ComposerPhase) => machine.ComposerPhase): void;
  onSubmit(event: SubmitEvent): void;
  onCaptureCleared?: (() => void) | undefined;
  onClose?: (() => void) | undefined;
}) {
  const capture = () => props.composerPhase.capture;
  return (
    <div
      class={`review-composer-placement ${
        !props.compact
          ? "is-floating absolute left-[var(--review-composer-x)] top-[var(--review-composer-y)] z-30 w-80 max-w-[calc(100%-var(--space-6))] max-[780px]:relative max-[780px]:left-auto max-[780px]:top-auto max-[780px]:w-full max-[780px]:max-w-full max-[780px]:mt-4 [.review-discussion>&]:static [.review-discussion>&]:left-auto [.review-discussion>&]:top-auto [.review-discussion>&]:w-full [.review-discussion>&]:max-w-full [.review-discussion>&]:mb-3 [.review-discussion>&_.review-composer]:border [.review-discussion>&_.review-composer]:border-line-subtle [.review-discussion>&_.review-composer]:shadow-card"
          : "[&_.review-composer]:shadow-none"
      }`}
      style={
        !props.compact
          ? {
              "--review-composer-x": `${props.composerPhase.position.x}px`,
              "--review-composer-y": `${props.composerPhase.position.y}px`,
            }
          : undefined
      }
    >
      <ReviewComposer
        attachmentScopeKey={`feedback:${props.changeID}:new`}
        body={props.draft.body}
        kind={props.draft.kind}
        busy={machine.isCommandBusy(props.commandState)}
        locked={Boolean(machine.pendingRetryCommand(props.commandState)) || !props.hasView}
        source={localizedComposerSource(capture())}
        image={capture()?.frame ? props.frameURL || undefined : undefined}
        reconstructed={capture()?.context.source === "preview"}
        onBody={(body) => props.setDraft((prev) => ({ ...prev, body }))}
        onKind={(kind) => props.setDraft((prev) => ({ ...prev, kind }))}
        active={props.active}
        reveal={!props.compact && matchMedia("(max-width: 780px)").matches}
        onSubmit={props.onSubmit}
        onDismiss={() => {
          props.setComposerPhase(machine.dismissComposer);
          props.onClose?.();
        }}
        onCancel={() => {
          props.setDraft((prev) => ({ ...prev, body: "" }));
          props.setComposerPhase(machine.cancelComposer);
          props.onCaptureCleared?.();
          props.onClose?.();
        }}
      />
    </div>
  );
}

export function ReviewPanel(props: {
  changeID: string;
  attemptID?: string | undefined;
  userID: string;
  canDevelop: boolean;
  readOnly?: boolean;
  capture?: ReviewCapture | undefined;
  onCaptureCleared?: () => void;
  onThreadCount?: (count: number) => void;
  compact?: boolean;
  viewID?: string;
  feedbackID?: string | undefined;
  active?: boolean | undefined;
  projectID?: string | undefined;
  onFeedback?(feedback: ReviewFeedback[], readOnly: boolean): void;
  onDraftChange?(dirty: boolean): void;
  onClose?(): void;
  onOpenPreview?: (() => void) | undefined;
  livePreview?: (() => JSX.Element) | undefined;
  onActions?(actions: Accessor<ReviewActions | undefined> | undefined): void;
}) {
  const [commandState, setCommandState] = createSignal<machine.ReviewCommandState>({
    kind: "idle",
  });
  const [composerPhase, setComposerPhase] = createSignal<machine.ComposerPhase>(
    machine.initialComposerPhase(untrack(() => Boolean(props.compact))),
  );
  const [draft, setDraft] = createSignal<machine.ReviewDraftState>(machine.initialDraftState());
  const [banner, setBanner] = createSignal<machine.ReviewBannerState>({ error: "", notice: "" });
  const [resolvedOpen, setResolvedOpen] = createSignal(false);
  const [selectedScenario, setSelectedScenario] = createSignal("");
  const [frameURL, setFrameURL] = createSignal("");
  const tracker = machine.createReviewSessionTracker();
  let surface: HTMLElement | undefined;
  let stage: RecordingStageHandle | undefined;

  type ReviewQueryScope = {
    readonly changeID: string;
    readonly attemptID?: string | undefined;
  };

  const reviewQuery = createLiveQuery<VisualReview, ReviewQueryScope>({
    scope: () =>
      props.changeID
        ? {
            changeID: props.changeID,
            ...(props.attemptID ? { attemptID: props.attemptID } : {}),
          }
        : undefined,
    staleCacheKey: (scope) => `review:${scope.changeID}:${scope.attemptID ?? "latest"}`,
    readSource: ({ changeID }) =>
      props.projectID && props.active !== false
        ? { projectId: props.projectID, scope: "review", resourceId: changeID }
        : null,
    fetch: ({ changeID }, signal) =>
      serverCall(getVisualReview({ data: [changeID], ...(signal ? { signal } : {}) })),
    fallbackError: t("workspace.reviewLoadFailed"),
    shouldRefresh: () => !tracker.isInFlight(),
    onError: () => {
      setBanner((prev) =>
        prev.error ? prev : { ...prev, error: t("workspace.reviewLoadFailed") },
      );
    },
  });

  const loadState = createMemo<machine.ReviewLoadState>(() => {
    const current = reviewQuery.data();
    if (current) return { kind: "loaded", view: current };
    if (reviewQuery.error()) return { kind: "failed" };
    return { kind: "loading" };
  });
  const view = () => machine.reviewViewOf(loadState());
  const commandKey = () => reviewCommandKey(props.userID, props.changeID);
  const viewKey = () =>
    reviewViewKey(props.userID, props.changeID, Boolean(props.compact), props.viewID);
  const mediaURL = (id: string) => reviewMediaURL(props.changeID, id);
  const readOnly = () => Boolean(props.readOnly || view()?.readOnly);
  const capturedBlob = createMemo(() => composerPhase().capture?.frame);
  const visibleFeedback = () =>
    view()?.feedback.filter((item) => !props.compact || item.id === props.feedbackID) ?? [];
  const scopeIdentity = createMemo(viewKey);
  const setError = (error: string) => setBanner((prev) => ({ ...prev, error }));
  const setNotice = (notice: string) => setBanner((prev) => ({ ...prev, notice }));

  createEffect(
    () => reviewQuery.data(),
    (result) => {
      if (!result) return;
      props.onThreadCount?.(countOpenThreads(result.feedback));
      props.onFeedback?.(result.feedback, Boolean(result.readOnly));
    },
  );

  const refresh = async (fresh = false, changeID = props.changeID): Promise<void> => {
    // Initial scope mount reads are driven by `reviewQuery` (with staleCacheKey warm paint).
    if (!fresh) return;
    await reviewQuery.reload({
      changeID,
      ...(props.attemptID ? { attemptID: props.attemptID } : {}),
    });
    const loadError = untrack(reviewQuery.error);
    if (loadError) throw new Error(loadError);
  };

  const commandContext: PanelCommandContext = {
    changeID: () => props.changeID,
    compact: () => Boolean(props.compact),
    commandKey,
    tracker,
    getDraft: draft,
    setDraft,
    getComposerPhase: composerPhase,
    setComposerPhase,
    setCommandState,
    setBanner,
    refresh,
    onCaptureCleared: () => props.onCaptureCleared?.(),
  };

  createEffect(
    () => draft().body,
    (value) => {
      props.onDraftChange?.(Boolean(value.trim()));
    },
  );

  // Reset only for a new view identity, not when its current Change snapshot updates.
  createEffect(
    () => {
      const key = scopeIdentity();
      return untrack(() => ({
        key,
        commandKey: commandKey(),
        changeID: props.changeID,
        compact: Boolean(props.compact),
      }));
    },
    (scope) =>
      mountReviewScope({
        ...scope,
        isActive: () => props.active !== false,
        tracker,
        getDraft: draft,
        setDraft,
        getComposerPhase: composerPhase,
        setComposerPhase,
        getSelectedScenario: selectedScenario,
        setSelectedScenario,
        setLoadState: () => {},
        setCommandState,
        setBanner,
        setResolvedOpen,
        getRecordingID: () => view()?.recording?.id,
        getStage: () => stage,
        clearStage: () => {
          stage = undefined;
        },
        refresh,
      }),
  );

  createChangeEffect(
    () => props.capture,
    (value) => {
      if (!value) return;
      setComposerPhase((prev) => machine.openComposerWithCapture(prev, value));
      setNotice("");
    },
  );
  createChangeEffect(
    () => props.feedbackID,
    () => {
      setNotice("");
    },
  );
  createEffect(capturedBlob, (value) => {
    if (!value) {
      setFrameURL("");
      return;
    }
    const url = URL.createObjectURL(value);
    setFrameURL(url);
    return () => URL.revokeObjectURL(url);
  });
  createChangeEffect(
    () => props.active,
    (active) => {
      if (active === false) stage?.pause();
      else if (props.compact && !props.feedbackID)
        setComposerPhase(machine.openComposerKeepingPosition);
    },
  );

  const pendingThreads = () => pendingReviewThreads(view()?.feedback ?? []);
  const revisionAction = createMemo<ReviewRevisionAction | undefined>(() =>
    !props.compact && !readOnly() && pendingThreads().length
      ? {
          count: pendingThreads().length,
          disabled: machine.isCommandLocked(commandState()) || view()?.canSendCorrections === false,
          disabledReason:
            view()?.canSendCorrections === false ? t("tickets.actionTipRevisionBusy") : undefined,
          sending: machine.isSendingRevision(commandState()),
          request: () => {
            void executeReviewCommand(commandContext, "send", {
              commandId: crypto.randomUUID(),
              feedback: pendingThreads().map((item) => ({ id: item.id, version: item.version })),
            });
          },
        }
      : undefined,
  );
  const canAddFeedback = () => Boolean(view()) && !readOnly();
  const showComposer = () =>
    composerPhase().kind === "open" && (!props.compact || !props.feedbackID) && !readOnly();

  async function reloadReview() {
    setError("");
    if (loadState().kind === "failed") reviewQuery.reset();
    await refresh(true).catch(() => setError(t("workspace.reviewLoadFailed")));
  }

  function focusActiveComposer() {
    queueMicrotask(() => {
      const textarea = surface?.querySelector<HTMLTextAreaElement>(
        ".review-composer textarea:not(:disabled)",
      );
      if (!textarea) return;
      textarea.closest(".review-composer")?.scrollIntoView({ block: "nearest" });
      textarea.focus({ preventScroll: true });
    });
  }

  function addFeedback() {
    if (!canAddFeedback()) {
      setError(readOnly() ? t("workspace.reviewReadOnly") : t("workspace.reviewUnavailableReload"));
      return;
    }
    const hasBody = Boolean(draft().body.trim());
    if (composerPhase().kind === "open" && hasBody) {
      focusActiveComposer();
      return;
    }
    if (!hasBody) setDraft((prev) => ({ ...prev, kind: "thread" }));
    setComposerPhase((prev) =>
      machine.openComposerAt(prev, calculateAddFeedbackPosition(surface?.clientWidth), hasBody),
    );
    focusActiveComposer();
  }

  const actions = createMemo<ReviewActions | undefined>(() =>
    props.compact
      ? undefined
      : {
          revision: revisionAction(),
          addFeedback: canAddFeedback() ? addFeedback : undefined,
          reload: () => void reloadReview(),
        },
  );
  onSettled(() => {
    const publish = untrack(() => props.onActions);
    publish?.(actions);
    return () => publish?.(undefined);
  });

  const composerPlacement = () => (
    <ReviewPanelComposerPlacement
      changeID={props.changeID}
      compact={Boolean(props.compact)}
      active={props.active !== false && showComposer()}
      hasView={Boolean(view())}
      draft={draft()}
      composerPhase={composerPhase()}
      commandState={commandState()}
      frameURL={frameURL()}
      setDraft={setDraft}
      setComposerPhase={setComposerPhase}
      onSubmit={(event) => void submitReviewFeedback(commandContext, event)}
      onCaptureCleared={props.onCaptureCleared}
      onClose={props.onClose}
    />
  );

  return (
    <section
      ref={surface}
      class={`visual-review relative min-w-0 text-ink font-sans text-sm font-normal leading-[1.5] [.ticket-document.has-review>&]:mt-2 [.ticket-document.has-review>&]:mb-0 [&_p]:my-2 [&_p]:[overflow-wrap:anywhere] [&_p]:max-w-[70ch] [&_small]:text-ink-muted [&_textarea]:w-full [&_textarea]:block [&_textarea]:my-2 [&_select]:w-full pointer-coarse:[&_textarea]:text-lg pointer-coarse:[&_select]:text-lg pointer-coarse:[&_button]:min-h-11 pointer-coarse:[&_.bare-icon]:size-[var(--touch-target)] [&_button>svg]:size-[var(--control-icon-size)] [&_button>svg]:fill-none [&_button>svg]:stroke-current [&_button>svg]:[stroke-width:1.6] [&_button>svg]:[stroke-linecap:round] [&_button>svg]:[stroke-linejoin:round] [&_button>svg]:flex-none [&_summary:focus-visible]:outline-2 [&_summary:focus-visible]:outline-focus [&_summary:focus-visible]:outline-offset-[3px] [&_.quiet-button]:inline-flex [&_.quiet-button]:items-center [&_.quiet-button]:gap-2 [&_button:not(.primary-button,.review-video-selection,.review-text-action,.review-composer-send,.review-stage-tab,.review-chapter-pill):hover:not(:disabled)]:bg-chrome-hover ${
        props.compact ? "compact m-0 p-0 bg-popover rounded-md [&>p]:px-3" : "mt-0 mb-3"
      }${!props.compact && loadState().kind === "loading" ? " is-loading min-h-96" : ""}`}
      aria-label={t("workspace.reviewSectionAria")}
    >
      <ReviewPanelHeader
        compact={Boolean(props.compact)}
        hasExternalActions={Boolean(props.onActions)}
        showThreadStatus={!props.onThreadCount && Boolean(view())}
        openCount={countOpenThreads(view()?.feedback ?? [])}
        readOnly={readOnly()}
        hasView={Boolean(view())}
        loadFailed={loadState().kind === "failed"}
        canAddFeedback={canAddFeedback()}
        feedbackID={props.feedbackID}
        revision={revisionAction()}
        onReload={() => void reloadReview()}
        onOpenPreview={props.onOpenPreview}
        onAddFeedback={addFeedback}
      />
      <ReviewPanelStatus
        banner={banner()}
        commandState={commandState()}
        onRetry={(pending) =>
          void executeReviewCommand(commandContext, pending.action, pending.input)
        }
      />
      <ReviewPanelBody
        changeID={props.changeID}
        state={{
          loadState: loadState(),
          commandState: commandState(),
          composerPhase: composerPhase(),
          draft: draft(),
          selectedScenario: selectedScenario(),
          resolvedOpen: resolvedOpen(),
          showComposer: showComposer(),
          visibleFeedback: visibleFeedback(),
        }}
        compact={Boolean(props.compact)}
        hasExternalActions={Boolean(props.onActions)}
        viewKey={viewKey()}
        active={props.active}
        readOnly={readOnly()}
        feedbackID={props.feedbackID}
        userID={props.userID}
        canDevelop={props.canDevelop}
        livePreview={props.livePreview}
        onOpenPreview={props.onOpenPreview}
        mediaURL={mediaURL}
        surfaceRect={() => surface?.getBoundingClientRect()}
        composer={composerPlacement}
        onSubmitGeneral={(event) => {
          setComposerPhase((prev) => ({ kind: "closed", position: prev.position }));
          void submitReviewFeedback(commandContext, event);
        }}
        onReload={() => void reloadReview()}
        setComposerPhase={setComposerPhase}
        onSelectedScenario={setSelectedScenario}
        onFocusFeedback={(item) =>
          void focusFeedbackEntry(item, view(), stage, surface, () => setResolvedOpen(true))
        }
        onError={setError}
        onStageReady={(handle) => {
          stage = handle;
        }}
        onResolvedOpen={setResolvedOpen}
        setDraft={setDraft}
        onSeek={(item, currentView) => seekFeedbackOnStage(item, currentView.recording?.id, stage)}
        commandContext={commandContext}
      />
      <Show when={props.compact && showComposer()}>{composerPlacement()}</Show>
    </section>
  );
}
