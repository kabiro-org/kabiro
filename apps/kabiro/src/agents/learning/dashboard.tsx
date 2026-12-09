import { createSignal, Show } from "solid-js";
import type { LearningView } from "#domain/conversation/learning";
import { t } from "../../app/i18n/client";
import { SettingsCard } from "../../app/ui/settings-controls";
import { SettingsDialog } from "../../app/ui/settings-dialog";
import { LearningFlow } from "./learning-flow";
import { LearningEvidenceDetails, LearningHistory } from "./learning-history";
import {
  AutomationPolicyCard,
  calibrationNote,
  WorkQualitySummaryCard,
} from "./learning-policy-summary";
import {
  type LearningDecision,
  PendingProposalsCard,
  ProposalEvidenceDialog,
} from "./learning-proposals";
import { type LearningReviewNow, sum } from "./work-chart";

export type { LearningReviewNow };

export function LearningDashboard(props: {
  view: LearningView;
  busy?: boolean;
  refreshBusy?: boolean;
  onRefresh?: (() => void) | undefined;
  onToggle?: (() => void) | undefined;
  onAutomaticToggle?: (() => void) | undefined;
  onDecide?: LearningDecision | undefined;
  onRollback?: ((id: string, revisionId: string) => void) | undefined;
  onReviewNow?: LearningReviewNow | undefined;
  onOpenTicket?: ((id: string, projectId: string) => void) | undefined;
}) {
  let dashboard: HTMLElement | undefined;
  let reviewNowAnchor: HTMLDivElement | undefined;
  const [historyOpen, setHistoryOpen] = createSignal(false);
  const [methodOpen, setMethodOpen] = createSignal(false);
  const [evidenceProposalId, setEvidenceProposalId] = createSignal<string | undefined>();
  const [focusedReviewId, setFocusedReviewId] = createSignal<string | undefined>();
  const [focusedComparisonId, setFocusedComparisonId] = createSignal<string | undefined>();

  const total = (key: Parameters<typeof sum>[1]) => sum(props.view.days, key);
  const proposed = () => props.view.proposals.filter((proposal) => proposal.state === "proposed");
  const evidenceProposal = () =>
    evidenceProposalId()
      ? props.view.proposals.find((item) => item.id === evidenceProposalId())
      : undefined;

  function openHistory(reviewId?: string, comparisonId?: string) {
    setFocusedReviewId(reviewId);
    setFocusedComparisonId(comparisonId);
    setHistoryOpen(true);
  }

  function inspectRecord(id: string) {
    if (id.startsWith("work-review-")) {
      openHistory(id.slice("work-review-".length), undefined);
      return;
    }
    if (id.startsWith("work-comparison-")) {
      openHistory(undefined, id.slice("work-comparison-".length));
      return;
    }
    setHistoryOpen(false);
    queueMicrotask(() => {
      const target = dashboard?.querySelector<HTMLElement>(`#${CSS.escape(id)}`);
      target?.scrollIntoView({ block: "center", behavior: "instant" });
      target?.focus({ preventScroll: true });
    });
  }

  function inspectSource(reviewId: string, reference: string, kind: "case" | "evidence") {
    setEvidenceProposalId(undefined);
    openHistory(reviewId, undefined);
    const review = props.view.reviews.find((item) => item.id === reviewId);
    if (!review) return;
    let targetId: string | undefined;
    for (const [caseIndex, item] of review.cases.entries()) {
      if (kind === "case" && item.id === reference) targetId = `work-case-${reviewId}-${caseIndex}`;
      const evidenceIndex = item.evidence.findIndex((source) => source.id === reference);
      if (kind === "evidence" && evidenceIndex >= 0)
        targetId = `work-evidence-${reviewId}-${caseIndex}-${evidenceIndex}`;
    }
    if (!targetId) return;
    const focusId = targetId;
    requestAnimationFrame(() => {
      const target = document.getElementById(focusId);
      target?.scrollIntoView({ block: "center", behavior: "instant" });
      target?.focus({ preventScroll: true });
    });
  }

  return (
    <section
      class="learning-dashboard min-w-0 text-sm text-ink [&_code]:text-xs [&_code]:[overflow-wrap:anywhere] [&_summary]:cursor-pointer [&_summary]:[overflow-wrap:anywhere] [&_summary]:hover:text-river-deep pointer-coarse:[&_summary]:box-border pointer-coarse:[&_summary]:min-h-11 pointer-coarse:[&_summary]:py-3"
      aria-label={t("knowledge.learningDashboardAria")}
      ref={dashboard}
    >
      {/* 1. Hero Self-Learning Pipeline Visualization */}
      <Show when={props.view.projectId}>
        <SettingsCard class="work-hero-card">
          <LearningFlow
            view={props.view}
            busy={props.busy}
            onInspect={inspectRecord}
            onOpenHistory={() => openHistory()}
            onResumeLearning={
              props.view.canManage && !props.view.enabled ? props.onToggle : undefined
            }
            onScrollToReviewNow={() => {
              reviewNowAnchor?.scrollIntoView({ block: "center", behavior: "smooth" });
              reviewNowAnchor?.querySelector<HTMLButtonElement>("button")?.focus();
            }}
          />
        </SettingsCard>
      </Show>

      {/* 2. Pending Proposals & Waiting Review Action */}
      <PendingProposalsCard
        view={props.view}
        proposed={proposed()}
        busy={props.busy}
        onReviewNow={props.onReviewNow}
        onDecide={props.onDecide}
        onShowEvidence={(proposalId) => setEvidenceProposalId(proposalId)}
        onReviewNowAnchorRef={(element) => {
          reviewNowAnchor = element;
        }}
      />

      {/* 3. Automation Policy Card (Vercel-style rows + footer) */}
      <Show when={props.view.projectId}>
        <AutomationPolicyCard
          view={props.view}
          busy={props.busy}
          observed={total("observed")}
          selected={total("selected")}
          reviewed={total("reviewed")}
          onToggle={props.onToggle}
          onAutomaticToggle={props.onAutomaticToggle}
          onOpenMethod={() => setMethodOpen(true)}
          onOpenHistory={() => openHistory()}
        />

        <LearningHistory
          view={props.view}
          busy={props.busy}
          onRollback={props.onRollback}
          onOpenTicket={props.onOpenTicket}
        />
      </Show>

      {/* 4. Work, quality & cost Card */}
      <WorkQualitySummaryCard
        view={props.view}
        busy={props.busy}
        refreshBusy={props.refreshBusy}
        onRefresh={props.onRefresh}
      />

      {/* Modals for deep inspection & methodology only */}
      <Show when={props.view.projectId}>
        <SettingsDialog
          open={methodOpen()}
          title={t("knowledge.learningHowReviewsWork")}
          subtitle={t("knowledge.learningMethodSubtitle")}
          onClose={() => setMethodOpen(false)}
          footer={
            <button type="button" class="primary-button" onClick={() => setMethodOpen(false)}>
              {t("common.done")}
            </button>
          }
        >
          <p class="work-note m-0 max-w-[72ch] text-xs leading-[var(--leading-body)] text-ink-muted">
            {t("knowledge.learningMethodCadence")}
          </p>
          <p
            class="work-note m-0 max-w-[72ch] text-xs leading-[var(--leading-body)] text-ink-muted"
            data-calibration={props.view.calibration.state}
          >
            {calibrationNote(props.view.calibration)}
          </p>
          <p class="work-note m-0 max-w-[72ch] text-xs leading-[var(--leading-body)] text-ink-muted">
            {props.view.scope === "personal"
              ? t("knowledge.learningMethodAuthorityPersonal")
              : t("knowledge.learningMethodAuthorityProject")}
          </p>
        </SettingsDialog>

        <ProposalEvidenceDialog
          proposal={evidenceProposal()}
          onClose={() => setEvidenceProposalId(undefined)}
          onInspectSource={inspectSource}
        />

        <SettingsDialog
          open={historyOpen()}
          title={t("knowledge.learningReviewHistoryTitle")}
          subtitle={t("knowledge.learningReviewHistorySubtitle")}
          wide
          onClose={() => setHistoryOpen(false)}
          footer={
            <button type="button" class="primary-button" onClick={() => setHistoryOpen(false)}>
              {t("common.done")}
            </button>
          }
        >
          <LearningEvidenceDetails
            view={props.view}
            selectedReviewId={focusedReviewId()}
            selectedComparisonId={focusedComparisonId()}
          />
        </SettingsDialog>
      </Show>
    </section>
  );
}
