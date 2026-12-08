import type { LearningView } from "#domain/conversation/learning";
import { formatDate, formatDateTime, formatNumber, formatPlural, t } from "../../app/i18n/client";
import type { LearningFlowPipelineItem, LearningFlowRecord } from "./flow";

export const PAGE_SIZE = 4;
export const BATCH_CAPACITY = 6;

export const FLOW_TONE_CLASSES =
  "[--flow-active:var(--color-river-deep)] data-[tone=applied]:[--flow-active:color-mix(in_srgb,var(--color-success)_85%,var(--color-ink))] data-[tone=pending]:[--flow-active:color-mix(in_srgb,var(--color-warning)_82%,var(--color-ink))] data-[tone=quiet]:[--flow-active:var(--color-river-deep)] data-[tone=attention]:[--flow-active:var(--color-danger)]";

type LoopStageId = "anchor:observed" | "anchor:live" | "stage:review" | "stage:adopt";

export type LoopStage = {
  id: LoopStageId;
  step: "01" | "02" | "03" | "04";
  isAnchor: boolean;
  eyebrow: string;
  title: string;
  status: string;
  target: string;
  tone: "quiet" | "pending" | "applied" | "attention";
  description: string;
  action?: "review-now" | "resume" | "history" | undefined;
  queueFilled?: number | undefined;
};

export type LoopStages = {
  observe: LoopStage;
  queue: LoopStage;
  review: LoopStage;
  adopt: LoopStage;
};

type LearningFlowAnchorItem = Extract<LearningFlowPipelineItem, { kind: "anchor" }>;
export type LearningFlowEventItem = Extract<LearningFlowPipelineItem, { kind: "event" }>;

export type SelectedDetail =
  | { kind: "stage"; stage: LoopStage }
  | { kind: "event"; item: LearningFlowEventItem };

export type CadenceDay = {
  date: string;
  observed: number;
  reviewed: number;
  problems: number;
  empty: boolean;
};

export type CenterStatus = {
  eyebrow: string;
  headline: string;
  tone: "quiet" | "pending" | "applied";
};

export type DetailSummary = {
  isEvent: boolean;
  tone: LoopStage["tone"];
  target: string;
  status: string;
  title: string;
  description: string;
  stageAction: LoopStage["action"];
  eventAt: string | undefined;
  eventDetailId: string | undefined;
};

export const formatFlowDay = (value: string) =>
  formatDate(value, { month: "short", day: "numeric", timeZone: "UTC" });

export const formatFlowTimestamp = (value: string) =>
  formatDateTime(value, {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "UTC",
  });

export const shortFlowTitle = (value: string) => {
  if (value.length <= 36) return value;
  return `${value.slice(0, 33).replace(/\s+\S*$/, "")}…`;
};

export const trimFlowDescription = (value: string) =>
  value.length <= 360 ? value : `${value.slice(0, 356).trimEnd()}…`;

function findAnchor(
  items: readonly LearningFlowPipelineItem[],
  id: "anchor:observed" | "anchor:live",
): LearningFlowAnchorItem | undefined {
  return items.find(
    (item): item is LearningFlowAnchorItem => item.kind === "anchor" && item.id === id,
  );
}

function buildObserveStage(observedAnchor: LearningFlowAnchorItem | undefined): LoopStage {
  return {
    id: "anchor:observed",
    step: "01",
    isAnchor: true,
    eyebrow: observedAnchor?.target ?? t("knowledge.learningFlowLast28Days"),
    title: observedAnchor?.title ?? t("knowledge.learningFlowObservedWork"),
    status: observedAnchor?.status ?? t("knowledge.learningFlowWaitingForWork"),
    target: observedAnchor?.target ?? t("knowledge.learningFlowLast28Days"),
    tone: observedAnchor?.tone ?? "quiet",
    description: observedAnchor?.description ?? t("knowledge.learningFlowObservedDesc"),
    action: observedAnchor?.action,
  };
}

function buildQueueStage(
  liveAnchor: LearningFlowAnchorItem | undefined,
  waiting: number,
): LoopStage {
  return {
    id: "anchor:live",
    step: "02",
    isAnchor: true,
    eyebrow: liveAnchor?.target ?? t("knowledge.learningFlowNextBatch"),
    title: liveAnchor?.title ?? t("knowledge.learningFlowListening"),
    status: liveAnchor?.status ?? t("knowledge.learningFlowQueuedZero"),
    target: liveAnchor?.target ?? t("knowledge.learningFlowNextBatch"),
    tone: liveAnchor?.tone ?? "quiet",
    description: liveAnchor?.description ?? t("knowledge.learningFlowQueueDesc"),
    action: liveAnchor?.action,
    queueFilled: Math.min(BATCH_CAPACITY, Math.max(0, waiting)),
  };
}

function resolveReviewTone(view: LearningView, proposedCount: number): LoopStage["tone"] {
  if (view.calibration.state === "closed" || view.calibration.state === "unconfirmed") {
    return "attention";
  }
  if (view.reviewRunning || proposedCount > 0 || view.calibration.state === "retrying") {
    return "pending";
  }
  return "quiet";
}

function resolveReviewTitle(view: LearningView, proposedCount: number): string {
  if (view.reviewRunning) return t("knowledge.learningFlowReviewRunning");
  if (proposedCount > 0) {
    return formatPlural(
      proposedCount,
      {
        one: "knowledge.learningFlowProposalCountOne",
        other: "knowledge.learningFlowProposalCountOther",
      },
      { count: formatNumber(proposedCount) },
    );
  }
  return t("knowledge.learningFlowReviewCompare");
}

function resolveReviewStatus(
  view: LearningView,
  proposedCount: number,
  completedReviews: number,
): string {
  if (view.reviewRunning) return t("knowledge.learningFlowGradingBatch");
  if (proposedCount > 0) return t("knowledge.learningFlowReadyForDecision");
  if (completedReviews > 0) {
    return formatPlural(
      completedReviews,
      {
        one: "knowledge.learningFlowReviewsRetainedOne",
        other: "knowledge.learningFlowReviewsRetainedOther",
      },
      { count: formatNumber(completedReviews) },
    );
  }
  return t("knowledge.learningFlowAwaitingFirstBatch");
}

function resolveReviewDescription(view: LearningView, proposedCount: number): string {
  if (proposedCount > 0) {
    return formatPlural(
      proposedCount,
      {
        one: "knowledge.learningFlowProposalsReadyOne",
        other: "knowledge.learningFlowProposalsReadyOther",
      },
      { count: formatNumber(proposedCount) },
    );
  }
  return view.reviewRunning
    ? t("knowledge.learningFlowGradingDesc")
    : t("knowledge.learningFlowReviewDesc");
}

function buildReviewStage(
  view: LearningView,
  proposedCount: number,
  completedReviews: number,
): LoopStage {
  return {
    id: "stage:review",
    step: "03",
    isAnchor: false,
    eyebrow:
      view.calibration.state === "passed"
        ? t("knowledge.learningFlowJudgeCalibrated")
        : t("knowledge.learningFlowReviewCompare"),
    title: resolveReviewTitle(view, proposedCount),
    status: resolveReviewStatus(view, proposedCount, completedReviews),
    target: t("knowledge.learningFlowEvidenceReview"),
    tone: resolveReviewTone(view, proposedCount),
    description: resolveReviewDescription(view, proposedCount),
    action: view.reviews.length > 0 ? "history" : undefined,
  };
}

function resolveAdoptStatus(activeAppliedCount: number, totalApplications: number): string {
  if (activeAppliedCount > 0) {
    return t("knowledge.learningFlowActiveCount", { count: formatNumber(activeAppliedCount) });
  }
  if (totalApplications > 0) {
    return t("knowledge.learningFlowRevertedCount", { count: formatNumber(totalApplications) });
  }
  return t("knowledge.learningFlowNoneActive");
}

function buildAdoptStage(view: LearningView, activeAppliedCount: number): LoopStage {
  return {
    id: "stage:adopt",
    step: "04",
    isAnchor: false,
    eyebrow: view.automaticSkills
      ? t("knowledge.learningFlowAutoAdoptOn")
      : t("knowledge.learningFlowHumanApproval"),
    title: t("knowledge.learningFlowAdoptedChanges"),
    status: resolveAdoptStatus(activeAppliedCount, view.applications.length),
    target: t("knowledge.learningFlowActiveRules"),
    tone: activeAppliedCount > 0 ? "applied" : "quiet",
    description:
      activeAppliedCount > 0
        ? formatPlural(
            activeAppliedCount,
            {
              one: "knowledge.learningFlowAdoptedActiveOne",
              other: "knowledge.learningFlowAdoptedActiveOther",
            },
            { count: formatNumber(activeAppliedCount) },
          )
        : t("knowledge.learningFlowAdoptedDesc"),
    action: view.applications.length > 0 ? "history" : undefined,
  };
}

export function buildLoopStages(
  view: LearningView,
  items: readonly LearningFlowPipelineItem[],
): LoopStages {
  const proposedCount = view.proposals.filter((item) => item.state === "proposed").length;
  const activeAppliedCount = view.applications.filter((item) => item.state !== "reverted").length;
  const completedReviews = view.reviews.filter(
    (item) => item.kind === "work" && item.state === "completed",
  ).length;
  return {
    observe: buildObserveStage(findAnchor(items, "anchor:observed")),
    queue: buildQueueStage(findAnchor(items, "anchor:live"), view.waiting),
    review: buildReviewStage(view, proposedCount, completedReviews),
    adopt: buildAdoptStage(view, activeAppliedCount),
  };
}

export function buildCadenceDays(days: LearningView["days"]): CadenceDay[] {
  const recent = days.slice(-28).map((entry) => ({
    date: entry.date,
    observed: entry.observed,
    reviewed: entry.reviewed,
    problems: entry.problems,
    empty: false,
  }));
  if (recent.length >= 28) return recent;
  return [
    ...Array.from({ length: 28 - recent.length }, (_, idx) => ({
      date: `pad-${idx}`,
      observed: 0,
      reviewed: 0,
      problems: 0,
      empty: true,
    })),
    ...recent,
  ];
}

export function cadenceDayTone(entry: CadenceDay): string {
  if (entry.empty) return "bg-[color-mix(in_srgb,var(--color-ink)_7%,transparent)] h-1.5";
  if (entry.problems > 0) return "bg-warning h-3";
  if (entry.reviewed > 0) return "bg-river-deep h-2.5";
  if (entry.observed > 0) return "bg-[color-mix(in_srgb,var(--color-ink)_36%,transparent)] h-2";
  return "bg-[color-mix(in_srgb,var(--color-ink)_10%,transparent)] h-1.5";
}

export function cadenceDayTip(entry: CadenceDay): string | undefined {
  if (entry.empty) return undefined;
  return t("knowledge.learningFlowCadenceTip", {
    date: formatFlowDay(entry.date),
    observed: formatNumber(entry.observed),
    reviewed: formatNumber(entry.reviewed),
  });
}

export function buildCenterStatus(view: LearningView): CenterStatus {
  if (view.reviewRunning) {
    return {
      eyebrow: t("knowledge.learningFlowActivePass"),
      headline: t("knowledge.learningFlowReviewingBatch"),
      tone: "pending",
    };
  }
  if (!view.enabled) {
    return {
      eyebrow: t("knowledge.learningFlowLoopPaused"),
      headline: t("knowledge.learningFlowPaused"),
      tone: "quiet",
    };
  }
  if (view.waiting > 0) {
    return {
      eyebrow: t("knowledge.learningFlowBatchQueued"),
      headline: t("knowledge.learningFlowQueuedOf", {
        count: formatNumber(view.waiting),
        total: formatNumber(BATCH_CAPACITY),
      }),
      tone: "pending",
    };
  }
  const activeCount = view.applications.filter((item) => item.state !== "reverted").length;
  if (activeCount > 0) {
    return {
      eyebrow: t("knowledge.learningFlowClosedLoopActive"),
      headline: formatPlural(
        activeCount,
        {
          one: "knowledge.learningFlowActiveRulesOne",
          other: "knowledge.learningFlowActiveRulesOther",
        },
        { count: formatNumber(activeCount) },
      ),
      tone: "applied",
    };
  }
  return {
    eyebrow: t("knowledge.learningFlowClosedLoopActive"),
    headline: t("knowledge.learningFlowListening"),
    tone: "quiet",
  };
}

function findEventById(
  items: readonly LearningFlowPipelineItem[],
  id: string,
): LearningFlowEventItem | undefined {
  return items.find(
    (item): item is LearningFlowEventItem => item.kind === "event" && item.record.id === id,
  );
}

export function resolveSelectedDetail(
  picked: { scope: string; id: string } | undefined,
  scope: string,
  stages: LoopStages,
  items: readonly LearningFlowPipelineItem[],
  records: readonly LearningFlowRecord[],
): SelectedDetail {
  const allStages = [stages.observe, stages.queue, stages.review, stages.adopt];
  if (picked?.scope === scope) {
    const stage = allStages.find((item) => item.id === picked.id);
    if (stage) return { kind: "stage", stage };
    const eventItem = findEventById(items, picked.id);
    if (eventItem) return { kind: "event", item: eventItem };
  }
  const lastEvent = records.at(-1);
  if (lastEvent) {
    const found = findEventById(items, lastEvent.id);
    if (found) return { kind: "event", item: found };
  }
  return { kind: "stage", stage: stages.queue };
}

export function summarizeSelectedDetail(detail: SelectedDetail): DetailSummary {
  if (detail.kind === "stage") {
    return {
      isEvent: false,
      tone: detail.stage.tone,
      target: detail.stage.target,
      status: detail.stage.status,
      title: detail.stage.title,
      description: detail.stage.description,
      stageAction: detail.stage.action,
      eventAt: undefined,
      eventDetailId: undefined,
    };
  }
  const record = detail.item.record;
  return {
    isEvent: true,
    tone: record.tone,
    target: record.target,
    status: record.status,
    title: record.title,
    description: record.description,
    stageAction: undefined,
    eventAt: record.at,
    eventDetailId: record.detailId,
  };
}
