import type { JSX } from "@solidjs/web";
import { type Accessor, createMemo, createSignal, onSettled, Show, untrack } from "solid-js";
import { z } from "zod";
import {
  feedbackCreateInput,
  feedbackDispatchInput,
  feedbackUpdateInput,
  pendingReviewThreads,
  type ReviewFeedback,
  type VisualReview,
} from "#domain/review";
import { formatPlural, t } from "../../app/i18n/client";
import { createChangeEffect, createLiveQuery } from "../../app/realtime/reads";
import { TicketActionBar } from "../../app/ui/ticket-action-bar";
import {
  createReviewFeedback,
  getVisualReview,
  sendReviewRevision,
  updateReviewFeedback,
} from "../../platform/server-functions/coding";
import { APIRequestError, protocolRequest } from "../../shared/api-client";
import { plainErrorMessage } from "../../shared/command-error";
import { ReviewComposer } from "./feedback-item";
import { ReviewPanelBody } from "./panel-body";
import {
  buildFeedbackAnnotation,
  type ComposerPhase,
  createObjectURL,
  focusFeedbackEntry,
  type PanelReviewCapture,
  type ReviewBannerState,
  type ReviewBusyAction,
  type ReviewDraftState,
  type ReviewLoadState,
  reviewTime,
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
  reload(): void;
};

export type ReviewCapture = PanelReviewCapture;

function ReviewThreadStatus(props: { count: number }) {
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

const localizedComposerSource = (capture: PanelReviewCapture | undefined) =>
  !capture
    ? undefined
    : capture.context.source === "recording"
      ? t("workspace.feedbackVideoTime", {
          time: reviewTime((capture.timestampMs ?? 0) / 1000, true),
        })
      : (capture.element ?? capture.page);

const reviewMediaURL = (changeID: string, mediaID: string) =>
  `/api/changes/${changeID}/review/media/${mediaID}`;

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
  stageVisible?: boolean | undefined;
  projectID?: string | undefined;
  onFeedback?(feedback: ReviewFeedback[], readOnly: boolean): void;
  onDraftChange?(dirty: boolean): void;
  onClose?(): void;
  onOpenPreview?: (() => void) | undefined;
  livePreview?: (() => JSX.Element) | undefined;
  onActions?(actions: Accessor<ReviewActions | undefined> | undefined): void;
}) {
  const viewKey = () =>
    `${props.userID}:${props.changeID}:${props.compact ? (props.viewID ?? "preview") : "ticket"}`;
  const [busyAction, setBusyAction] = createSignal<ReviewBusyAction>((): ReviewBusyAction => {
    viewKey();
    return null;
  });
  const [composerState, setComposerState] = createSignal<{
    readonly key: string;
    readonly phase: ComposerPhase;
  }>((prev) => {
    const key = viewKey();
    const capture = props.capture;
    const position = prev && prev.key === key ? prev.phase.position : { x: 12, y: 12 };
    if (capture) return { key, phase: { kind: "open", position, capture } };
    if (props.compact) {
      return {
        key,
        phase: {
          kind: props.active !== false && !props.feedbackID ? "open" : "closed",
          position,
        },
      };
    }
    return { key, phase: { kind: "closed", position } };
  });
  const composerPhase = () => composerState().phase;
  const setComposerPhase = (next: ComposerPhase | ((prev: ComposerPhase) => ComposerPhase)) =>
    setComposerState((prev) => ({
      key: prev.key,
      phase: typeof next === "function" ? next(prev.phase) : next,
    }));
  const [draft, setDraft] = createSignal<ReviewDraftState>((): ReviewDraftState => {
    viewKey();
    return { body: "", kind: "thread", replies: {} };
  });
  const draftDirty = createMemo(() => Boolean(draft().body.trim()));
  createChangeEffect(draftDirty, (dirty) => {
    props.onDraftChange?.(dirty);
  });
  const [bannerState, setBannerState] = createSignal<{
    readonly key: string;
    readonly state: ReviewBannerState;
  }>((prev) => {
    const key = viewKey();
    void props.capture;
    void props.feedbackID;
    return {
      key,
      state:
        prev && prev.key === key
          ? { error: prev.state.error, notice: "" }
          : { error: "", notice: "" },
    };
  });
  const banner = () => bannerState().state;
  const setBanner = (next: ReviewBannerState | ((prev: ReviewBannerState) => ReviewBannerState)) =>
    setBannerState((prev) => ({
      key: prev.key,
      state: typeof next === "function" ? next(prev.state) : next,
    }));
  const [selectedScenario, setSelectedScenario] = createSignal(() => {
    viewKey();
    return "";
  });
  let surface: HTMLElement | undefined;
  let mounted = true;
  let inFlightScope = "";
  let stageEntry: { scope: string; handle: RecordingStageHandle } | undefined;
  const currentScope = () => (mounted ? untrack(viewKey) : "");
  const isInFlight = () => inFlightScope !== "" && inFlightScope === currentScope();
  const currentStage = () =>
    stageEntry && stageEntry.scope === currentScope() ? stageEntry.handle : undefined;

  const reviewQuery = createLiveQuery<
    VisualReview,
    { readonly changeID: string; readonly attemptID?: string | undefined }
  >({
    scope: () =>
      props.changeID
        ? { changeID: props.changeID, ...(props.attemptID ? { attemptID: props.attemptID } : {}) }
        : undefined,
    staleCacheKey: (scope) => `review:${scope.changeID}:${scope.attemptID ?? "latest"}`,
    readSource: ({ changeID }) =>
      props.projectID && props.active !== false
        ? { projectId: props.projectID, scope: "review", resourceId: changeID }
        : null,
    fetch: ({ changeID }, signal) =>
      getVisualReview({ data: changeID, ...(signal ? { signal } : {}) }),
    fallbackError: t("workspace.reviewLoadFailed"),
    shouldRefresh: () => !isInFlight(),
    onError: () =>
      setBanner((prev) =>
        prev.error ? prev : { ...prev, error: t("workspace.reviewLoadFailed") },
      ),
  });

  const loadState = createMemo<ReviewLoadState>(() => {
    const current = reviewQuery.data();
    if (current) return { kind: "loaded", view: current };
    return reviewQuery.error() ? { kind: "failed" } : { kind: "loading" };
  });
  const view = () => {
    const s = loadState();
    return s.kind === "loaded" ? s.view : undefined;
  };
  const busy = () => busyAction() !== null;
  const openThreadCount = (feedback: readonly ReviewFeedback[]) =>
    feedback.filter((item) => item.kind === "thread" && item.state !== "resolved").length;
  const readOnly = () => Boolean(props.readOnly || view()?.readOnly);
  const frameURL = createObjectURL(() => composerPhase().capture?.frame);
  const visibleFeedback = () =>
    view()?.feedback.filter((item) => !props.compact || item.id === props.feedbackID) ?? [];
  const resolvedFeedbackTarget = createMemo(() =>
    props.feedbackID &&
    visibleFeedback().some((item) => item.id === props.feedbackID && item.state === "resolved")
      ? props.feedbackID
      : undefined,
  );
  const [resolvedOpen, setResolvedOpen] = createSignal(() => {
    viewKey();
    return Boolean(resolvedFeedbackTarget());
  });
  const setError = (error: string) => setBanner((prev) => ({ ...prev, error }));

  const refresh = async (): Promise<void> => {
    await reviewQuery.reload({
      changeID: props.changeID,
      ...(props.attemptID ? { attemptID: props.attemptID } : {}),
    });
    const loadError = untrack(reviewQuery.error);
    if (loadError) throw new Error(loadError);
  };

  async function runFlight<R>(
    action: Exclude<ReviewBusyAction, null>,
    fallbackError: string,
    work: () => Promise<R>,
    opts?: { clearBanner?: boolean; onError?: (cause: unknown) => void },
  ): Promise<{ ok: true; value: R } | { ok: false }> {
    const scope = currentScope();
    if (!scope || inFlightScope === scope) return { ok: false };
    inFlightScope = scope;
    if (opts?.clearBanner) setBanner({ error: "", notice: "" });
    setBusyAction(action);
    try {
      const value = await work();
      return currentScope() === scope ? { ok: true, value } : { ok: false };
    } catch (cause) {
      if (currentScope() === scope) {
        opts?.onError?.(cause);
        setError(cause instanceof Error ? plainErrorMessage(cause.message) : fallbackError);
      }
      return { ok: false };
    } finally {
      if (inFlightScope === scope) inFlightScope = "";
      if (currentScope() === scope) setBusyAction((prev) => (prev === action ? null : prev));
    }
  }

  async function runCommand(
    action: "feedback" | "update" | "send",
    input: unknown,
  ): Promise<boolean> {
    const scope = currentScope();
    const result = await runFlight(
      action,
      t("workspace.reviewSaveFailedRetry"),
      async () => {
        const changeID = props.changeID;
        if (action === "feedback")
          await createReviewFeedback({
            data: { id: changeID, input: feedbackCreateInput.parse(input) },
          });
        else if (action === "update")
          await updateReviewFeedback({
            data: { id: changeID, input: feedbackUpdateInput.parse(input) },
          });
        else
          await sendReviewRevision({
            data: { id: changeID, input: feedbackDispatchInput.parse(input) },
          });
        if (currentScope() !== scope) return false;
        if (action === "feedback") {
          setDraft((prev) => ({ ...prev, body: "", kind: "thread" }));
          setComposerPhase((prev) => ({
            kind: props.compact ? "open" : "closed",
            position: prev.position,
          }));
          props.onCaptureCleared?.();
          setBanner((prev) => ({ ...prev, notice: t("workspace.reviewFeedbackSavedNotice") }));
        } else if (action === "send") {
          setBanner((prev) => ({ ...prev, notice: t("workspace.reviewRevisionRequestedNotice") }));
        }
        await refresh().catch(() => {
          if (currentScope() === scope) setError(t("workspace.reviewSavedRefreshFailed"));
        });
        return true;
      },
      {
        clearBanner: true,
        onError: (cause) => {
          if (cause instanceof APIRequestError && cause.status >= 400 && cause.status < 500)
            void refresh().catch(() => {});
        },
      },
    );
    return result.ok && result.value;
  }

  async function submitFeedback(event: SubmitEvent) {
    event.preventDefault();
    if (!draft().body.trim() || isInFlight()) return;
    const frozen = composerPhase().capture;
    let annotation: unknown;
    if (frozen) {
      const prepared = await runFlight(
        "uploading",
        t("workspace.reviewFrameSaveFailed"),
        async () => {
          let media: { id: string; page?: string | undefined } | undefined;
          if (frozen.frame) {
            try {
              media = await uploadReviewStill(props.changeID, {
                id: frozen.id,
                frame: frozen.frame,
                context: frozen.context,
              });
            } catch (cause) {
              if (frozen.context.source === "recording") throw cause;
              setBanner((prev) => ({ ...prev, notice: t("workspace.reviewContextImageFailed") }));
            }
          }
          return buildFeedbackAnnotation(frozen, media);
        },
      );
      if (!prepared.ok) return;
      annotation = prepared.value;
    }
    const submitted = draft();
    if (
      await runCommand("feedback", {
        commandId: crypto.randomUUID(),
        kind: submitted.kind,
        body: submitted.body,
        ...(annotation ? { annotation } : {}),
      })
    )
      setDraft((prev) => ({ ...prev, body: "" }));
  }

  const pendingThreads = () => pendingReviewThreads(view()?.feedback ?? []);
  const revisionAction = createMemo<ReviewRevisionAction | undefined>(() =>
    !props.compact && !readOnly() && pendingThreads().length
      ? {
          count: pendingThreads().length,
          disabled: busy() || view()?.canSendCorrections === false,
          disabledReason:
            view()?.canSendCorrections === false ? t("tickets.actionTipRevisionBusy") : undefined,
          sending: busyAction() === "send",
          request: () =>
            void runCommand("send", {
              commandId: crypto.randomUUID(),
              feedback: pendingThreads().map((item) => ({ id: item.id, version: item.version })),
            }),
        }
      : undefined,
  );
  const canAddFeedback = () => Boolean(view()) && !readOnly();
  const showComposer = () =>
    composerPhase().kind === "open" && (!props.compact || !props.feedbackID) && !readOnly();

  async function reloadReview() {
    setError("");
    if (loadState().kind === "failed") reviewQuery.reset();
    await refresh().catch(() => setError(t("workspace.reviewLoadFailed")));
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
    if (composerPhase().kind === "open" && hasBody) return focusActiveComposer();
    if (!hasBody) setDraft((prev) => ({ ...prev, kind: "thread" }));
    setComposerPhase((prev) => ({
      kind: "open",
      position: { x: Math.max(12, (surface?.clientWidth ?? 340) - 326), y: 12 },
      capture: hasBody ? prev.capture : undefined,
    }));
    focusActiveComposer();
  }

  const actions = createMemo<ReviewActions | undefined>(() =>
    props.compact
      ? undefined
      : {
          revision: revisionAction(),
          reload: () => void reloadReview(),
        },
  );
  onSettled(() => {
    if (props.stageVisible === false) currentStage()?.pause();
  });
  onSettled(() => {
    const publish = untrack(() => props.onActions);
    publish?.(actions);
    const unsubscribe = reviewQuery.subscribe(
      (result) => {
        props.onThreadCount?.(openThreadCount(result.feedback));
        props.onFeedback?.(result.feedback, Boolean(result.readOnly));
      },
      { replayStale: true },
    );
    const visibility =
      typeof IntersectionObserver === "function" && surface
        ? new IntersectionObserver((entries) => {
            if (entries.some((entry) => !entry.isIntersecting) && props.active === false) {
              stageEntry?.handle.pause();
            }
          })
        : undefined;
    if (visibility && surface) visibility.observe(surface);
    return () => {
      visibility?.disconnect();
      unsubscribe();
      publish?.(undefined);
      mounted = false;
      inFlightScope = "";
      stageEntry?.handle.pause();
    };
  });

  const seekOnStage = (item: ReviewFeedback, recordingID: string | undefined) => {
    const a = item.annotation;
    const activeStage = currentStage();
    if (a?.source !== "recording" || a.recordingId !== recordingID || !activeStage) return;
    activeStage.pause();
    activeStage.seek(a.timestampMs / 1000);
    activeStage.scrollIntoView();
  };

  const composerPlacement = () => (
    <div
      class={[
        "review-composer-placement",
        !props.compact
          ? "is-floating absolute left-[var(--review-composer-x)] top-[var(--review-composer-y)] z-30 w-80 max-w-[calc(100%-var(--space-6))] max-[780px]:relative max-[780px]:left-auto max-[780px]:top-auto max-[780px]:w-full max-[780px]:max-w-full max-[780px]:mt-4 [.review-discussion>&]:static [.review-discussion>&]:left-auto [.review-discussion>&]:top-auto [.review-discussion>&]:w-full [.review-discussion>&]:max-w-full [.review-discussion>&]:mb-3 [.review-discussion>&_.review-composer]:border [.review-discussion>&_.review-composer]:border-line-subtle [.review-discussion>&_.review-composer]:shadow-card"
          : "[&_.review-composer]:shadow-none",
      ]}
      style={
        !props.compact
          ? {
              "--review-composer-x": `${composerPhase().position.x}px`,
              "--review-composer-y": `${composerPhase().position.y}px`,
            }
          : undefined
      }
    >
      <ReviewComposer
        attachmentScopeKey={`feedback:${props.changeID}:new`}
        body={draft().body}
        kind={draft().kind}
        busy={busy()}
        locked={!view()}
        source={localizedComposerSource(composerPhase().capture)}
        image={composerPhase().capture?.frame ? frameURL() || undefined : undefined}
        reconstructed={composerPhase().capture?.context.source === "preview"}
        onBody={(body) => setDraft((prev) => ({ ...prev, body }))}
        onKind={(kind) => setDraft((prev) => ({ ...prev, kind }))}
        active={props.active !== false && showComposer()}
        reveal={!props.compact && matchMedia("(max-width: 780px)").matches}
        onSubmit={(event) => void submitFeedback(event)}
        onDismiss={() => {
          setComposerPhase((p) => ({ kind: "closed", position: p.position, capture: p.capture }));
          props.onClose?.();
        }}
        onCancel={() => {
          setDraft((prev) => ({ ...prev, body: "" }));
          setComposerPhase((p) => ({ kind: "closed", position: p.position }));
          props.onCaptureCleared?.();
          props.onClose?.();
        }}
      />
    </div>
  );

  const headerActions = () => [
    { id: "reload", label: t("workspace.reviewReload"), run: () => void reloadReview() },
    ...(props.onOpenPreview
      ? [{ id: "preview", label: t("workspace.reviewOpenLivePreview"), run: props.onOpenPreview }]
      : []),
    ...(!readOnly()
      ? [
          {
            id: "feedback",
            label: t("common.addFeedback"),
            disabled: !canAddFeedback(),
            title: !view()
              ? t(
                  loadState().kind === "failed"
                    ? "workspace.reviewReloadBeforeFeedback"
                    : "workspace.reviewWaitBeforeFeedback",
                )
              : undefined,
            run: addFeedback,
          },
        ]
      : []),
    ...(revisionAction()
      ? [
          {
            id: "revision",
            label: t(
              revisionAction()?.sending
                ? "common.requestingChangesCount"
                : "common.requestChangesCount",
              { count: revisionAction()?.count ?? 0 },
            ),
            disabled: Boolean(revisionAction()?.disabled),
            title:
              revisionAction()?.disabledReason ??
              formatPlural(revisionAction()?.count ?? 0, {
                one: "common.requestChangesTipOne",
                other: "common.requestChangesTipOther",
              }),
            primary: true,
            run: () => revisionAction()?.request(),
          },
        ]
      : []),
  ];

  return (
    <section
      ref={surface}
      class={[
        "visual-review relative min-w-0 text-ink font-sans text-sm font-normal leading-[1.5] [.ticket-document.has-review>&]:mt-2 [.ticket-document.has-review>&]:mb-0 [&_p]:my-2 [&_p]:[overflow-wrap:anywhere] [&_p]:max-w-[70ch] [&_small]:text-ink-muted [&_textarea]:w-full [&_textarea]:block [&_textarea]:my-2 [&_select]:w-full pointer-coarse:[&_textarea]:text-lg pointer-coarse:[&_select]:text-lg pointer-coarse:[&_button]:min-h-11 pointer-coarse:[&_.bare-icon]:size-[var(--touch-target)] [&_button>svg]:size-[var(--control-icon-size)] [&_button>svg]:flex-none [&_summary:focus-visible]:outline-2 [&_summary:focus-visible]:outline-focus [&_summary:focus-visible]:outline-offset-[3px] [&_.quiet-button]:inline-flex [&_.quiet-button]:items-center [&_.quiet-button]:gap-2 [&_button:not(.primary-button,.review-video-selection,.review-text-action,.review-composer-send,.review-stage-tab,.review-chapter-pill,.review-comment-fab):hover:not(:disabled)]:bg-chrome-hover",
        props.compact ? "compact m-0 p-0 bg-popover rounded-md [&>p]:px-3" : "mt-0 mb-3",
        { "is-loading min-h-96": Boolean(!props.compact && loadState().kind === "loading") },
      ]}
      aria-label={t("workspace.reviewSectionAria")}
    >
      <header
        class={[
          "review-heading",
          props.compact
            ? "hidden"
            : props.onActions
              ? "sr-only"
              : "flex items-center justify-between flex-wrap gap-2 mb-1",
        ]}
      >
        <div class="min-w-0">
          <h3
            class={
              !props.compact || props.feedbackID
                ? "sr-only"
                : "m-0 font-sans text-lg font-medium leading-[1.4]"
            }
          >
            {t(
              props.compact
                ? props.feedbackID
                  ? "common.feedback"
                  : "workspace.reviewCommentOnPreviewHeading"
                : "common.review",
            )}
          </h3>
          <Show when={!props.onThreadCount && Boolean(view())}>
            <ReviewThreadStatus count={openThreadCount(view()?.feedback ?? [])} />
          </Show>
        </div>
        <Show when={!props.compact && !props.onActions}>
          <TicketActionBar actions={headerActions()} />
        </Show>
      </header>
      <Show when={banner().error}>
        <p role="alert" class="review-error m-0 text-danger">
          {banner().error}
        </p>
      </Show>
      <Show when={banner().notice}>
        <p role="status" class="m-0">
          {banner().notice}
        </p>
      </Show>
      <ReviewPanelBody
        changeID={props.changeID}
        compact={Boolean(props.compact)}
        feedbackID={props.feedbackID}
        userID={props.userID}
        canDevelop={props.canDevelop}
        hasExternalActions={Boolean(props.onActions)}
        revisionAction={revisionAction()}
        livePreview={props.livePreview}
        onOpenPreview={props.onOpenPreview}
        readOnly={readOnly()}
        loadState={loadState()}
        busy={busy()}
        composerPhase={composerPhase()}
        draft={draft()}
        selectedScenario={selectedScenario()}
        resolvedOpen={resolvedOpen()}
        showComposer={showComposer()}
        visibleFeedback={visibleFeedback()}
        mediaURL={(id) => reviewMediaURL(props.changeID, id)}
        surfaceRect={() => surface?.getBoundingClientRect()}
        composer={composerPlacement}
        onSubmitGeneral={(event) => {
          setComposerPhase((prev) => ({ kind: "closed", position: prev.position }));
          void submitFeedback(event);
        }}
        onReload={() => void reloadReview()}
        setComposerPhase={setComposerPhase}
        onSelectedScenario={setSelectedScenario}
        onFocusFeedback={(item) =>
          void focusFeedbackEntry(item, view(), currentStage(), surface, () =>
            setResolvedOpen(true),
          )
        }
        onError={setError}
        onStageReady={(handle) => {
          stageEntry = handle ? { scope: currentScope(), handle } : undefined;
        }}
        pauseStage={() => currentStage()?.pause()}
        onResolvedOpen={setResolvedOpen}
        setDraft={setDraft}
        onSeek={(item, currentView) => seekOnStage(item, currentView.recording?.id)}
        onUpdateFeedback={(item, action, reply) =>
          runCommand("update", {
            commandId: crypto.randomUUID(),
            feedbackId: item.id,
            expectedVersion: item.version,
            action,
            ...(reply ? { body: reply } : {}),
          })
        }
      />
      <Show when={props.compact && showComposer()}>{composerPlacement()}</Show>
    </section>
  );
}
