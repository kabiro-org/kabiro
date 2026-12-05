import { For, Show } from "solid-js";
import type { ReviewFeedback, VisualReview } from "#domain/conversation/visual-review";
import { formatPlural, t } from "../i18n/client";
import { TicketActionBar } from "../tickets/ticket-action-bar";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { ReviewComposer } from "./composer";
import { FeedbackItem } from "./feedback-item";
import {
  type ComposerPhase,
  cancelComposer,
  dismissComposer,
  isCommandBusy,
  isCommandLocked,
  pendingRetryCommand,
  type ReviewBannerState,
  type ReviewCommandState,
  type ReviewDraftState,
} from "./panel-machine";
import {
  isFeedbackSeekable,
  type PanelReviewCapture,
  type PendingReviewCommand,
} from "./panel-state";
import { reviewTime } from "./playback";

function localizedComposerSource(capture: PanelReviewCapture | undefined): string | undefined {
  if (!capture) return undefined;
  return capture.context.source === "recording"
    ? t("workspace.feedbackVideoTime", {
        time: reviewTime((capture.timestampMs ?? 0) / 1000, true),
      })
    : (capture.element ?? capture.page);
}

export type PanelRevisionSummary = {
  count: number;
  disabled: boolean;
  sending: boolean;
  request(): void;
};

export function ReviewPanelHeader(props: {
  compact: boolean;
  hasExternalActions: boolean;
  showThreadStatus: boolean;
  openCount: number;
  readOnly: boolean;
  hasView: boolean;
  loadFailed: boolean;
  canAddFeedback: boolean;
  feedbackID: string | undefined;
  revision: PanelRevisionSummary | undefined;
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
            title: formatPlural(action.count, {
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
          <span
            class="review-thread-count text-ink-muted text-xs [.ticket-document.has-review_.ticket-status-context_&]:whitespace-normal"
            role="status"
          >
            {formatPlural(props.openCount, {
              zero: "workspace.reviewNoOpenThreads",
              one: "workspace.reviewOpenThreadsBlockOne",
              other: "workspace.reviewOpenThreadsBlockOther",
            })}
          </span>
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

export function ReviewPanelStatus(props: {
  banner: ReviewBannerState;
  commandState: ReviewCommandState;
  onRetry(command: PendingReviewCommand): void;
}) {
  const retry = () => pendingRetryCommand(props.commandState);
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
                disabled={isCommandBusy(props.commandState)}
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

export function ReviewPanelComposerPlacement(props: {
  changeID: string;
  compact: boolean;
  active: boolean;
  hasView: boolean;
  draft: ReviewDraftState;
  composerPhase: ComposerPhase;
  commandState: ReviewCommandState;
  frameURL: string;
  setDraft(updater: (prev: ReviewDraftState) => ReviewDraftState): void;
  setComposerPhase(updater: (prev: ComposerPhase) => ComposerPhase): void;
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
        busy={isCommandBusy(props.commandState)}
        locked={Boolean(pendingRetryCommand(props.commandState)) || !props.hasView}
        source={localizedComposerSource(capture())}
        image={capture()?.frame ? props.frameURL || undefined : undefined}
        reconstructed={capture()?.context.source === "preview"}
        onBody={(body) => props.setDraft((prev) => ({ ...prev, body }))}
        onKind={(kind) => props.setDraft((prev) => ({ ...prev, kind }))}
        active={props.active}
        reveal={!props.compact && matchMedia("(max-width: 780px)").matches}
        onSubmit={props.onSubmit}
        onDismiss={() => {
          props.setComposerPhase(dismissComposer);
          props.onClose?.();
        }}
        onCancel={() => {
          props.setDraft((prev) => ({ ...prev, body: "" }));
          props.setComposerPhase(cancelComposer);
          props.onCaptureCleared?.();
          props.onClose?.();
        }}
      />
    </div>
  );
}

export function ReviewFeedbackList(props: {
  view: VisualReview;
  visibleFeedback: ReviewFeedback[];
  compact: boolean;
  feedbackID: string | undefined;
  userID: string;
  canDevelop: boolean;
  readOnly: boolean;
  commandState: ReviewCommandState;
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
      busy={isCommandLocked(props.commandState)}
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
        <For
          each={props.visibleFeedback.filter((item) => item.state !== "resolved")}
          keyed={(item) => item.id}
        >
          {feedbackRow}
        </For>
        <Show when={props.visibleFeedback.some((item) => item.state === "resolved")}>
          <Collapsible
            class="review-resolved mt-3"
            open={
              props.resolvedOpen ||
              props.compact ||
              props.visibleFeedback.some(
                (item) => item.id === props.feedbackID && item.state === "resolved",
              )
            }
            onOpenChange={(next) => props.onResolvedOpen(next)}
          >
            <CollapsibleTrigger class="cursor-pointer [overflow-wrap:anywhere] text-xs pointer-coarse:box-border pointer-coarse:min-h-11 pointer-coarse:py-3">
              {t("workspace.reviewResolvedCount", {
                count: props.visibleFeedback.filter((item) => item.state === "resolved").length,
              })}
            </CollapsibleTrigger>
            <CollapsiblePanel>
              <For
                each={props.visibleFeedback.filter((item) => item.state === "resolved")}
                keyed={(item) => item.id}
              >
                {feedbackRow}
              </For>
            </CollapsiblePanel>
          </Collapsible>
        </Show>
      </Show>
    </div>
  );
}
