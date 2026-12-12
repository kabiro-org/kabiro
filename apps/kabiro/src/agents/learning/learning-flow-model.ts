import type { LearningView } from "#domain/learning";
import { formatDate, formatDateTime, formatNumber, formatPlural, t } from "../../app/i18n/client";
import type { LearningFlowPipelineItem, LearningFlowRecord } from "./flow";

export const PAGE_SIZE = 4;
export const BATCH_CAPACITY = 6;
export const FLOW_TONE_CLASSES =
  "[--flow-active:var(--color-river-deep)] data-[tone=applied]:[--flow-active:color-mix(in_srgb,var(--color-success)_85%,var(--color-ink))] data-[tone=pending]:[--flow-active:color-mix(in_srgb,var(--color-warning)_82%,var(--color-ink))] data-[tone=quiet]:[--flow-active:var(--color-river-deep)] data-[tone=attention]:[--flow-active:var(--color-danger)]";

export type LoopStage = {
  id: "anchor:observed" | "anchor:live" | "stage:review" | "stage:adopt";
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

type AnchorItem = Extract<LearningFlowPipelineItem, { kind: "anchor" }>;
type PluralKey = Parameters<typeof formatPlural>[1]["one"];
const plural = (n: number, one: PluralKey, other: PluralKey) =>
  formatPlural(n, { one, other }, { count: formatNumber(n) });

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
export const shortFlowTitle = (v: string) =>
  v.length <= 36 ? v : `${v.slice(0, 33).replace(/\s+\S*$/, "")}…`;
export const trimFlowDescription = (v: string) =>
  v.length <= 360 ? v : `${v.slice(0, 356).trimEnd()}…`;

function reviewStage(view: LearningView): LoopStage {
  const proposed = view.proposals.filter((i) => i.state === "proposed").length;
  const completed = view.reviews.filter((i) => i.kind === "work" && i.state === "completed").length;
  const cal = view.calibration.state;
  const tone: LoopStage["tone"] =
    cal === "closed" || cal === "unconfirmed"
      ? "attention"
      : view.reviewRunning || proposed > 0 || cal === "retrying"
        ? "pending"
        : "quiet";
  const title = view.reviewRunning
    ? t("knowledge.learningFlowReviewRunning")
    : proposed > 0
      ? plural(
          proposed,
          "knowledge.learningFlowProposalCountOne",
          "knowledge.learningFlowProposalCountOther",
        )
      : t("knowledge.learningFlowReviewCompare");
  const status = view.reviewRunning
    ? t("knowledge.learningFlowGradingBatch")
    : proposed > 0
      ? t("knowledge.learningFlowReadyForDecision")
      : completed > 0
        ? plural(
            completed,
            "knowledge.learningFlowReviewsRetainedOne",
            "knowledge.learningFlowReviewsRetainedOther",
          )
        : t("knowledge.learningFlowAwaitingFirstBatch");
  const description =
    proposed > 0
      ? plural(
          proposed,
          "knowledge.learningFlowProposalsReadyOne",
          "knowledge.learningFlowProposalsReadyOther",
        )
      : t(
          view.reviewRunning
            ? "knowledge.learningFlowGradingDesc"
            : "knowledge.learningFlowReviewDesc",
        );
  return {
    id: "stage:review",
    step: "03",
    isAnchor: false,
    eyebrow: t(
      cal === "passed"
        ? "knowledge.learningFlowJudgeCalibrated"
        : "knowledge.learningFlowReviewCompare",
    ),
    title,
    status,
    target: t("knowledge.learningFlowEvidenceReview"),
    tone,
    description,
    action: view.reviews.length > 0 ? "history" : undefined,
  };
}

function adoptStage(view: LearningView): LoopStage {
  const active = view.applications.filter((i) => i.state !== "reverted").length;
  const total = view.applications.length;
  return {
    id: "stage:adopt",
    step: "04",
    isAnchor: false,
    eyebrow: t(
      view.automaticSkills
        ? "knowledge.learningFlowAutoAdoptOn"
        : "knowledge.learningFlowHumanApproval",
    ),
    title: t("knowledge.learningFlowAdoptedChanges"),
    status:
      active > 0
        ? t("knowledge.learningFlowActiveCount", { count: formatNumber(active) })
        : total > 0
          ? t("knowledge.learningFlowRevertedCount", { count: formatNumber(total) })
          : t("knowledge.learningFlowNoneActive"),
    target: t("knowledge.learningFlowActiveRules"),
    tone: active > 0 ? "applied" : "quiet",
    description:
      active > 0
        ? plural(
            active,
            "knowledge.learningFlowAdoptedActiveOne",
            "knowledge.learningFlowAdoptedActiveOther",
          )
        : t("knowledge.learningFlowAdoptedDesc"),
    action: total > 0 ? "history" : undefined,
  };
}

export function buildLoopStages(
  view: LearningView,
  items: readonly LearningFlowPipelineItem[],
): LoopStages {
  const anchor = (id: "anchor:observed" | "anchor:live") =>
    items.find((i): i is AnchorItem => i.kind === "anchor" && i.id === id);
  const obs = anchor("anchor:observed");
  const live = anchor("anchor:live");
  return {
    observe: {
      id: "anchor:observed",
      step: "01",
      isAnchor: true,
      eyebrow: obs?.target ?? t("knowledge.learningFlowLast28Days"),
      title: obs?.title ?? t("knowledge.learningFlowObservedWork"),
      status: obs?.status ?? t("knowledge.learningFlowWaitingForWork"),
      target: obs?.target ?? t("knowledge.learningFlowLast28Days"),
      tone: obs?.tone ?? "quiet",
      description: obs?.description ?? t("knowledge.learningFlowObservedDesc"),
      action: obs?.action,
    },
    queue: {
      id: "anchor:live",
      step: "02",
      isAnchor: true,
      eyebrow: live?.target ?? t("knowledge.learningFlowNextBatch"),
      title: live?.title ?? t("knowledge.learningFlowListening"),
      status: live?.status ?? t("knowledge.learningFlowQueuedZero"),
      target: live?.target ?? t("knowledge.learningFlowNextBatch"),
      tone: live?.tone ?? "quiet",
      description: live?.description ?? t("knowledge.learningFlowQueueDesc"),
      action: live?.action,
      queueFilled: Math.min(BATCH_CAPACITY, Math.max(0, view.waiting)),
    },
    review: reviewStage(view),
    adopt: adoptStage(view),
  };
}

export function buildCadenceDays(days: LearningView["days"]): CadenceDay[] {
  const recent = days.slice(-28).map(({ date, observed, reviewed, problems }) => ({
    date,
    observed,
    reviewed,
    problems,
    empty: false,
  }));
  const pad = Math.max(0, 28 - recent.length);
  return [
    ...Array.from({ length: pad }, (_, i) => ({
      date: `pad-${i}`,
      observed: 0,
      reviewed: 0,
      problems: 0,
      empty: true,
    })),
    ...recent,
  ];
}

export const cadenceDayTone = (e: CadenceDay) =>
  e.empty
    ? "bg-[color-mix(in_srgb,var(--color-ink)_7%,transparent)] h-1.5"
    : e.problems > 0
      ? "bg-warning h-3"
      : e.reviewed > 0
        ? "bg-river-deep h-2.5"
        : e.observed > 0
          ? "bg-[color-mix(in_srgb,var(--color-ink)_36%,transparent)] h-2"
          : "bg-[color-mix(in_srgb,var(--color-ink)_10%,transparent)] h-1.5";

export const cadenceDayTip = (e: CadenceDay) =>
  e.empty
    ? undefined
    : t("knowledge.learningFlowCadenceTip", {
        date: formatFlowDay(e.date),
        observed: formatNumber(e.observed),
        reviewed: formatNumber(e.reviewed),
      });

export function buildCenterStatus(view: LearningView): CenterStatus {
  if (view.reviewRunning)
    return {
      eyebrow: t("knowledge.learningFlowActivePass"),
      headline: t("knowledge.learningFlowReviewingBatch"),
      tone: "pending",
    };
  if (!view.enabled)
    return {
      eyebrow: t("knowledge.learningFlowLoopPaused"),
      headline: t("knowledge.learningFlowPaused"),
      tone: "quiet",
    };
  if (view.waiting > 0)
    return {
      eyebrow: t("knowledge.learningFlowBatchQueued"),
      headline: t("knowledge.learningFlowQueuedOf", {
        count: formatNumber(view.waiting),
        total: formatNumber(BATCH_CAPACITY),
      }),
      tone: "pending",
    };
  const active = view.applications.filter((i) => i.state !== "reverted").length;
  return active > 0
    ? {
        eyebrow: t("knowledge.learningFlowClosedLoopActive"),
        headline: plural(
          active,
          "knowledge.learningFlowActiveRulesOne",
          "knowledge.learningFlowActiveRulesOther",
        ),
        tone: "applied",
      }
    : {
        eyebrow: t("knowledge.learningFlowClosedLoopActive"),
        headline: t("knowledge.learningFlowListening"),
        tone: "quiet",
      };
}

export function resolveSelectedDetail(
  picked: { scope: string; id: string } | undefined,
  scope: string,
  stages: LoopStages,
  items: readonly LearningFlowPipelineItem[],
  records: readonly LearningFlowRecord[],
): SelectedDetail {
  const findEv = (id: string) =>
    items.find((i): i is LearningFlowEventItem => i.kind === "event" && i.record.id === id);
  if (picked?.scope === scope) {
    const stage = [stages.observe, stages.queue, stages.review, stages.adopt].find(
      (s) => s.id === picked.id,
    );
    if (stage) return { kind: "stage", stage };
    const ev = findEv(picked.id);
    if (ev) return { kind: "event", item: ev };
  }
  const last = records.at(-1);
  const found = last ? findEv(last.id) : undefined;
  return found ? { kind: "event", item: found } : { kind: "stage", stage: stages.queue };
}

export function summarizeSelectedDetail(detail: SelectedDetail): DetailSummary {
  if (detail.kind === "stage") {
    const { tone, target, status, title, description, action } = detail.stage;
    return {
      isEvent: false,
      tone,
      target,
      status,
      title,
      description,
      stageAction: action,
      eventAt: undefined,
      eventDetailId: undefined,
    };
  }
  const { tone, target, status, title, description, at, detailId } = detail.item.record;
  return {
    isEvent: true,
    tone,
    target,
    status,
    title,
    description,
    stageAction: undefined,
    eventAt: at,
    eventDetailId: detailId,
  };
}
