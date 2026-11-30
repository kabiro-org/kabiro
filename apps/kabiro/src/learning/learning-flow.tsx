import {
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  For,
  onCleanup,
  Show,
} from "solid-js";
import type { LearningView } from "#conversation-domain/learning";
import { formatDate, formatDateTime, formatNumber, formatPlural, t } from "../i18n/client";
import {
  type LearningFlowPipelineItem,
  learningFlowPipelineItems,
  learningFlowRecords,
} from "./flow";
import { LearningFlowPreview } from "./flow-preview";

const PAGE_SIZE = 4;
const BATCH_CAPACITY = 6;

const FLOW_TONE_CLASSES =
  "[--flow-active:var(--color-river-deep)] data-[tone=applied]:[--flow-active:color-mix(in_srgb,var(--color-success)_85%,var(--color-ink))] data-[tone=pending]:[--flow-active:color-mix(in_srgb,var(--color-warning)_82%,var(--color-ink))] data-[tone=quiet]:[--flow-active:var(--color-river-deep)] data-[tone=attention]:[--flow-active:var(--color-danger)]";

type LoopStageId = "anchor:observed" | "anchor:live" | "stage:review" | "stage:adopt";

type LoopStage = {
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

type SelectedDetail =
  | { kind: "stage"; stage: LoopStage }
  | { kind: "event"; item: Extract<LearningFlowPipelineItem, { kind: "event" }> };

const day = (value: string) =>
  formatDate(value, { month: "short", day: "numeric", timeZone: "UTC" });
const timestamp = (value: string) =>
  formatDateTime(value, {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "UTC",
  });
const shortTitle = (value: string) => {
  if (value.length <= 36) return value;
  return `${value.slice(0, 33).replace(/\s+\S*$/, "")}…`;
};
const trimDescription = (value: string) =>
  value.length <= 360 ? value : `${value.slice(0, 356).trimEnd()}…`;

export function LearningFlow(props: {
  view: LearningView;
  busy?: boolean | undefined;
  onInspect: (detailId: string) => void;
  onOpenHistory?: (() => void) | undefined;
  onResumeLearning?: (() => void) | undefined;
  onScrollToReviewNow?: (() => void) | undefined;
}) {
  const id = `learning-flow-${createUniqueId()}`;
  const previewId = `${id}-preview`;
  const anchors = new Map<string, HTMLButtonElement>();
  type Pick = { scope: string; id: string };
  type PreviewPick = { snapshot: symbol; id: string };
  const [pageOffset, setPageOffset] = createSignal(0);
  const [selection, setSelection] = createSignal<Pick>();
  const [hovered, setHovered] = createSignal<PreviewPick>();
  const [focused, setFocused] = createSignal<PreviewPick>();
  const [reducedMotion, setReducedMotion] = createSignal(false);
  let hideTimer: ReturnType<typeof setTimeout> | undefined;

  createEffect(
    () => typeof window !== "undefined",
    (browser) => {
      if (!browser || typeof window.matchMedia !== "function") return;
      const media = window.matchMedia("(prefers-reduced-motion: reduce)");
      setReducedMotion(media.matches);
      const onChange = (event: MediaQueryListEvent) => setReducedMotion(event.matches);
      media.addEventListener("change", onChange);
      return () => media.removeEventListener("change", onChange);
    },
  );

  onCleanup(() => clearTimeout(hideTimer));

  const scope = () => `${props.view.projectId}:${props.view.scope}`;
  const snapshot = createMemo(() => {
    const view = props.view;
    return Symbol(`${view.projectId}:${view.scope}`);
  });

  createEffect(scope, () => {
    setPageOffset(0);
    setSelection(undefined);
  });

  const history = createMemo(() => learningFlowRecords(props.view));
  const maxOffset = createMemo(() => Math.max(0, history().length - PAGE_SIZE));
  const clampedOffset = createMemo(() => Math.min(pageOffset(), maxOffset()));
  const records = createMemo(() => {
    const all = history();
    if (all.length <= PAGE_SIZE) return all;
    const end = all.length - clampedOffset();
    const start = Math.max(0, end - PAGE_SIZE);
    return all.slice(start, end);
  });

  const pipeline = createMemo(() => learningFlowPipelineItems(props.view, records()));

  const loopStages = createMemo(
    (): {
      observe: LoopStage;
      queue: LoopStage;
      review: LoopStage;
      adopt: LoopStage;
    } => {
      const view = props.view;
      const items = pipeline();
      const observedAnchor = items.find(
        (item): item is Extract<LearningFlowPipelineItem, { kind: "anchor" }> =>
          item.kind === "anchor" && item.id === "anchor:observed",
      );
      const liveAnchor = items.find(
        (item): item is Extract<LearningFlowPipelineItem, { kind: "anchor" }> =>
          item.kind === "anchor" && item.id === "anchor:live",
      );
      const proposedCount = view.proposals.filter((item) => item.state === "proposed").length;
      const activeApplied = view.applications.filter((item) => item.state !== "reverted");
      const completedReviews = view.reviews.filter(
        (item) => item.kind === "work" && item.state === "completed",
      ).length;

      const observe: LoopStage = {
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

      const queue: LoopStage = {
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
        queueFilled: Math.min(BATCH_CAPACITY, Math.max(0, view.waiting)),
      };

      const reviewTone: LoopStage["tone"] =
        view.calibration.state === "closed" || view.calibration.state === "unconfirmed"
          ? "attention"
          : view.reviewRunning || proposedCount > 0 || view.calibration.state === "retrying"
            ? "pending"
            : "quiet";

      const review: LoopStage = {
        id: "stage:review",
        step: "03",
        isAnchor: false,
        eyebrow:
          view.calibration.state === "passed"
            ? t("knowledge.learningFlowJudgeCalibrated")
            : t("knowledge.learningFlowReviewCompare"),
        title: view.reviewRunning
          ? t("knowledge.learningFlowReviewRunning")
          : proposedCount > 0
            ? formatPlural(
                proposedCount,
                {
                  one: "knowledge.learningFlowProposalCountOne",
                  other: "knowledge.learningFlowProposalCountOther",
                },
                { count: formatNumber(proposedCount) },
              )
            : t("knowledge.learningFlowReviewCompare"),
        status: view.reviewRunning
          ? t("knowledge.learningFlowGradingBatch")
          : proposedCount > 0
            ? t("knowledge.learningFlowReadyForDecision")
            : completedReviews > 0
              ? formatPlural(
                  completedReviews,
                  {
                    one: "knowledge.learningFlowReviewsRetainedOne",
                    other: "knowledge.learningFlowReviewsRetainedOther",
                  },
                  { count: formatNumber(completedReviews) },
                )
              : t("knowledge.learningFlowAwaitingFirstBatch"),
        target: t("knowledge.learningFlowEvidenceReview"),
        tone: reviewTone,
        description:
          proposedCount > 0
            ? formatPlural(
                proposedCount,
                {
                  one: "knowledge.learningFlowProposalsReadyOne",
                  other: "knowledge.learningFlowProposalsReadyOther",
                },
                { count: formatNumber(proposedCount) },
              )
            : view.reviewRunning
              ? t("knowledge.learningFlowGradingDesc")
              : t("knowledge.learningFlowReviewDesc"),
        action: view.reviews.length > 0 ? "history" : undefined,
      };

      const adopt: LoopStage = {
        id: "stage:adopt",
        step: "04",
        isAnchor: false,
        eyebrow: view.automaticSkills
          ? t("knowledge.learningFlowAutoAdoptOn")
          : t("knowledge.learningFlowHumanApproval"),
        title: t("knowledge.learningFlowAdoptedChanges"),
        status:
          activeApplied.length > 0
            ? t("knowledge.learningFlowActiveCount", {
                count: formatNumber(activeApplied.length),
              })
            : view.applications.length > 0
              ? t("knowledge.learningFlowRevertedCount", {
                  count: formatNumber(view.applications.length),
                })
              : t("knowledge.learningFlowNoneActive"),
        target: t("knowledge.learningFlowActiveRules"),
        tone: activeApplied.length > 0 ? "applied" : "quiet",
        description:
          activeApplied.length > 0
            ? formatPlural(
                activeApplied.length,
                {
                  one: "knowledge.learningFlowAdoptedActiveOne",
                  other: "knowledge.learningFlowAdoptedActiveOther",
                },
                { count: formatNumber(activeApplied.length) },
              )
            : t("knowledge.learningFlowAdoptedDesc"),
        action: view.applications.length > 0 ? "history" : undefined,
      };

      return { observe, queue, review, adopt };
    },
  );

  const allStages = createMemo(() => {
    const s = loopStages();
    return [s.observe, s.queue, s.review, s.adopt];
  });

  const cadenceDays = createMemo(() => {
    const days = props.view.days;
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
  });

  const centerStatus = createMemo(() => {
    const view = props.view;
    if (view.reviewRunning) {
      return {
        eyebrow: t("knowledge.learningFlowActivePass"),
        headline: t("knowledge.learningFlowReviewingBatch"),
        tone: "pending" as const,
      };
    }
    if (!view.enabled) {
      return {
        eyebrow: t("knowledge.learningFlowLoopPaused"),
        headline: t("knowledge.learningFlowPaused"),
        tone: "quiet" as const,
      };
    }
    if (view.waiting > 0) {
      return {
        eyebrow: t("knowledge.learningFlowBatchQueued"),
        headline: t("knowledge.learningFlowQueuedOf", {
          count: formatNumber(view.waiting),
          total: formatNumber(BATCH_CAPACITY),
        }),
        tone: "pending" as const,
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
        tone: "applied" as const,
      };
    }
    return {
      eyebrow: t("knowledge.learningFlowClosedLoopActive"),
      headline: t("knowledge.learningFlowListening"),
      tone: "quiet" as const,
    };
  });

  const currentDetail = createMemo((): SelectedDetail => {
    const picked = selection();
    if (picked?.scope === scope()) {
      const stage = allStages().find((item) => item.id === picked.id);
      if (stage) return { kind: "stage", stage };
      const eventItem = pipeline().find(
        (item): item is Extract<LearningFlowPipelineItem, { kind: "event" }> =>
          item.kind === "event" && item.record.id === picked.id,
      );
      if (eventItem) return { kind: "event", item: eventItem };
    }
    const lastEvent = records().at(-1);
    if (lastEvent) {
      const found = pipeline().find(
        (item): item is Extract<LearningFlowPipelineItem, { kind: "event" }> =>
          item.kind === "event" && item.record.id === lastEvent.id,
      );
      if (found) return { kind: "event", item: found };
    }
    return { kind: "stage", stage: loopStages().queue };
  });

  const selectedId = () => {
    const detail = currentDetail();
    return detail.kind === "stage" ? detail.stage.id : detail.item.record.id;
  };

  const activeTone = () => {
    const detail = currentDetail();
    return detail.kind === "stage" ? detail.stage.tone : detail.item.record.tone;
  };

  const previewRecordObj = () => {
    const context = snapshot();
    const pick = [hovered(), focused()].find((item) => item?.snapshot === context);
    if (!pick) return undefined;
    const found = pipeline().find((item) => item.kind === "event" && item.record.id === pick.id);
    return found?.kind === "event" ? found.record : undefined;
  };

  const holdPreview = () => clearTimeout(hideTimer);
  const dismissPreview = () => {
    holdPreview();
    setHovered(undefined);
    setFocused(undefined);
  };
  const leavePreview = () => {
    holdPreview();
    hideTimer = setTimeout(() => setHovered(undefined), 120);
  };

  function handleStageClick(stage: LoopStage) {
    const already = selectedId() === stage.id;
    dismissPreview();
    setSelection({ scope: scope(), id: stage.id });
    if (already) {
      if (stage.action === "history") props.onOpenHistory?.();
      else if (stage.action === "review-now") props.onScrollToReviewNow?.();
      else if (stage.action === "resume") props.onResumeLearning?.();
    }
  }

  function handleRecordClick(item: Extract<LearningFlowPipelineItem, { kind: "event" }>) {
    const already = selectedId() === item.record.id;
    dismissPreview();
    setSelection({ scope: scope(), id: item.record.id });
    if (already) props.onInspect(item.record.detailId);
  }

  const StationCapsule = (stationProps: { stage: LoopStage }) => {
    const isSelected = () => selectedId() === stationProps.stage.id;
    const queueFilled = () => stationProps.stage.queueFilled;
    return (
      <button
        type="button"
        class={`${stationProps.stage.isAnchor ? "learning-flow-anchor" : "learning-flow-stage"} group relative z-10 grid min-w-0 cursor-pointer gap-1 rounded-md border border-glass-border bg-[color-mix(in_srgb,var(--material-card)_92%,transparent)] px-3.5 py-2.5 text-left text-ink shadow-card [background-image:var(--glass-sheen)] [backdrop-filter:var(--backdrop-control)] transition-[border-color,background-color,box-shadow,translate] duration-[var(--duration-fast)] ease-standard hover:-translate-y-px hover:border-glass-border-strong hover:bg-card-hover hover:shadow-card-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus aria-[pressed=true]:border-[color-mix(in_srgb,var(--flow-active)_44%,var(--glass-border-strong))] aria-[pressed=true]:bg-[color-mix(in_srgb,var(--flow-active)_6%,var(--material-card))] aria-[pressed=true]:shadow-[0_0_0_1px_color-mix(in_srgb,var(--flow-active)_22%,transparent),var(--shadow-card)] ${FLOW_TONE_CLASSES}`}
        aria-pressed={isSelected() ? "true" : "false"}
        aria-label={`${stationProps.stage.title} · ${stationProps.stage.status}`}
        data-tone={stationProps.stage.tone}
        onClick={() => handleStageClick(stationProps.stage)}
      >
        <span class="flex items-center justify-between gap-2">
          <span class="inline-flex items-center gap-1.5 font-mono text-[10px] font-medium tracking-[0.08em] text-ink-faint uppercase">
            <span
              class="size-1.5 rounded-full bg-[var(--flow-active)] opacity-80 group-aria-[pressed=true]:opacity-100"
              aria-hidden="true"
            />
            {stationProps.stage.step} · {stationProps.stage.eyebrow}
          </span>
          <Show when={queueFilled() !== undefined}>
            <span
              class="inline-flex items-center gap-[3px]"
              aria-hidden="true"
              title={t("knowledge.learningFlowQueuedOf", {
                count: formatNumber(queueFilled() ?? 0),
                total: formatNumber(BATCH_CAPACITY),
              })}
            >
              <For each={Array.from({ length: BATCH_CAPACITY }, (_, index) => index)}>
                {(slot) => (
                  <span
                    class={
                      slot < (queueFilled() ?? 0)
                        ? "h-1.5 w-2.5 rounded-pill bg-[var(--flow-active)] transition-colors"
                        : "h-1.5 w-2.5 rounded-pill bg-[color-mix(in_srgb,var(--color-ink)_11%,transparent)] transition-colors"
                    }
                  />
                )}
              </For>
            </span>
          </Show>
        </span>
        <span class="text-sm font-semibold leading-[1.25] text-ink group-aria-[pressed=true]:text-[var(--flow-active)]">
          {stationProps.stage.title}
        </span>
        <span class="text-xs leading-[1.3] text-ink-muted">{stationProps.stage.status}</span>
      </button>
    );
  };

  const loopActive = () => props.view.enabled && !reducedMotion();

  return (
    <section
      class="learning-flow min-w-0 bg-transparent [&::selection]:bg-river-deep [&::selection]:text-ink-inverse [&_*::selection]:bg-river-deep [&_*::selection]:text-ink-inverse"
      aria-label={t("knowledge.learningFlowAria")}
    >
      <header class="learning-flow-heading flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div>
          <h3 class="m-0 font-sans text-md font-semibold leading-[var(--leading-label)] tracking-[-0.01em] text-ink">
            {t("knowledge.learningPipelineTitle")}
          </h3>
          <p class="mt-0.5 mb-0 text-xs text-ink-muted">
            {history().length > 0
              ? formatPlural(
                  history().length,
                  {
                    one: "knowledge.learningFlowDecisionsOne",
                    other: "knowledge.learningFlowDecisionsOther",
                  },
                  { count: formatNumber(history().length) },
                )
              : t("knowledge.learningFlowLiveHint")}
          </p>
        </div>
        <Show when={history().length > PAGE_SIZE}>
          <fieldset
            class="learning-flow-pager m-0 inline-flex items-center gap-1.5 border-0 p-0"
            aria-label={t("knowledge.learningFlowPagerAria")}
          >
            <button
              type="button"
              class="quiet-button"
              disabled={clampedOffset() >= maxOffset()}
              onClick={() => setPageOffset((value) => Math.min(maxOffset(), value + 1))}
            >
              {t("knowledge.learningFlowEarlier")}
            </button>
            <button
              type="button"
              class="quiet-button"
              disabled={clampedOffset() <= 0}
              onClick={() => setPageOffset((value) => Math.max(0, value - 1))}
            >
              {t("knowledge.learningFlowNewer")}
            </button>
          </fieldset>
        </Show>
      </header>

      {/* Glass Loop Precision Instrument */}
      <div
        class={`learning-flow-field relative mt-3 overflow-hidden rounded-md border border-glass-border bg-[radial-gradient(ellipse_at_50%_50%,color-mix(in_srgb,var(--flow-active)_7%,transparent),transparent_72%),color-mix(in_srgb,var(--material-panel)_46%,transparent)] p-4 shadow-[inset_0_1px_0_var(--glass-specular-top)] max-[640px]:p-3 ${FLOW_TONE_CLASSES}`}
        data-tone={activeTone()}
        data-active-record={selectedId()}
      >
        {/* Closed Stadium Glass Track (Desktop & Tablet) */}
        <svg
          class="learning-flow-drawing pointer-events-none absolute inset-0 block size-full max-[640px]:hidden"
          viewBox="0 0 760 248"
          preserveAspectRatio="none"
          role="img"
          aria-label={t("knowledge.learningFlowDiagramAria")}
        >
          <defs>
            <linearGradient id={`${id}-track-sheen`} x1="0%" y1="0%" x2="100%" y2="100%">
              <stop offset="0%" stop-color="var(--color-ink)" stop-opacity="0.2" />
              <stop offset="50%" stop-color="var(--flow-active)" stop-opacity="0.34" />
              <stop offset="100%" stop-color="var(--color-ink)" stop-opacity="0.16" />
            </linearGradient>
            <linearGradient id={`${id}-pulse-glow`} x1="0%" y1="0%" x2="100%" y2="0%">
              <stop offset="0%" stop-color="var(--flow-active)" stop-opacity="0.25" />
              <stop offset="50%" stop-color="var(--flow-active)" stop-opacity="0.95" />
              <stop offset="100%" stop-color="var(--color-ink-inverse)" stop-opacity="0.85" />
            </linearGradient>
            <filter id={`${id}-soft-glow`} x="-25%" y="-25%" width="150%" height="150%">
              <feGaussianBlur stdDeviation="2.4" result="blur" />
              <feMerge>
                <feMergeNode in="blur" />
                <feMergeNode in="SourceGraphic" />
              </feMerge>
            </filter>
          </defs>

          {/* Soft recessed glass capillary groove */}
          <path
            d="M 118 46 H 642 A 78 78 0 0 1 642 202 H 118 A 78 78 0 0 1 118 46 Z"
            fill="none"
            stroke="var(--color-ink)"
            stroke-opacity="0.045"
            stroke-width="11"
          />
          {/* Subtle calibration ticks along the loop */}
          <path
            d="M 118 46 H 642 A 78 78 0 0 1 642 202 H 118 A 78 78 0 0 1 118 46 Z"
            fill="none"
            stroke="var(--color-ink)"
            stroke-opacity="0.14"
            stroke-width="3.5"
            stroke-dasharray="1 13"
          />
          {/* Crisp optical hairline track */}
          <path
            d="M 118 46 H 642 A 78 78 0 0 1 642 202 H 118 A 78 78 0 0 1 118 46 Z"
            fill="none"
            stroke={`url(#${id}-track-sheen)`}
            stroke-width="1.25"
          />
          {/* Subtle directional flow chevrons (clockwise: top →, right ↓, bottom ←, left ↑) */}
          <path
            d="M 377 42.5 L 383 46 L 377 49.5"
            fill="none"
            stroke="var(--flow-active)"
            stroke-opacity="0.52"
            stroke-width="1.3"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
          <path
            d="M 383 198.5 L 377 202 L 383 205.5"
            fill="none"
            stroke="var(--flow-active)"
            stroke-opacity="0.52"
            stroke-width="1.3"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
          <path
            d="M 716.5 121 L 720 127 L 723.5 121"
            fill="none"
            stroke="var(--flow-active)"
            stroke-opacity="0.45"
            stroke-width="1.3"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
          <path
            d="M 36.5 127 L 40 121 L 43.5 127"
            fill="none"
            stroke="var(--flow-active)"
            stroke-opacity="0.45"
            stroke-width="1.3"
            stroke-linecap="round"
            stroke-linejoin="round"
          />

          {/* Silky optical light pulse continuously gliding around the glass loop */}
          <Show when={loopActive()}>
            <path
              d="M 118 46 H 642 A 78 78 0 0 1 642 202 H 118 A 78 78 0 0 1 118 46 Z"
              pathLength="1"
              fill="none"
              stroke={`url(#${id}-pulse-glow)`}
              stroke-width="3"
              stroke-linecap="round"
              stroke-dasharray="0.085 0.915"
              filter={`url(#${id}-soft-glow)`}
            >
              <animate
                attributeName="stroke-dashoffset"
                from="1"
                to="0"
                dur={props.view.reviewRunning ? "4.8s" : "9.2s"}
                repeatCount="indefinite"
              />
              <animate
                attributeName="opacity"
                values="0.45;0.9;0.55;0.9;0.45"
                dur={props.view.reviewRunning ? "4.8s" : "9.2s"}
                repeatCount="indefinite"
              />
            </path>
            <path
              d="M 118 46 H 642 A 78 78 0 0 1 642 202 H 118 A 78 78 0 0 1 118 46 Z"
              pathLength="1"
              fill="none"
              stroke="var(--flow-active)"
              stroke-width="1.6"
              stroke-linecap="round"
              stroke-dasharray="0.035 0.965"
              opacity="0.45"
            >
              <animate
                attributeName="stroke-dashoffset"
                from="1"
                to="0"
                dur={props.view.reviewRunning ? "4.8s" : "9.2s"}
                begin="-4.6s"
                repeatCount="indefinite"
              />
            </path>
          </Show>
        </svg>

        {/* Responsive 3-Row Instrument Layout: Top Stations → Editorial Focus Core → Bottom Stations */}
        <div class="relative z-10 grid gap-3.5 px-8 max-[640px]:px-0">
          {/* Top straight: 01 Observe → 02 Queue */}
          <div class="grid grid-cols-2 gap-4 max-[640px]:grid-cols-1 max-[640px]:gap-2.5">
            <StationCapsule stage={loopStages().observe} />
            <StationCapsule stage={loopStages().queue} />
          </div>

          {/* Center Editorial Status Core + 28-Day Real Cadence Dots */}
          <div
            class={`mx-auto flex flex-col items-center justify-center py-1.5 text-center ${FLOW_TONE_CLASSES}`}
            data-tone={centerStatus().tone}
          >
            <span class="inline-flex items-center gap-1.5 font-mono text-[10px] font-medium tracking-[0.1em] text-ink-faint uppercase">
              <span
                class={`size-1.5 rounded-full ${props.view.enabled ? "bg-[var(--flow-active)]" : "bg-ink-faint"}`}
                aria-hidden="true"
              />
              {centerStatus().eyebrow}
            </span>
            <p class="m-0 mt-0.5 font-display text-xl leading-[1.15] font-normal italic text-ink">
              {centerStatus().headline}
            </p>
            <div
              class="mt-2 inline-flex items-center gap-[3px]"
              role="img"
              aria-label={t("knowledge.learningFlowCadenceAria")}
              title={t("knowledge.learningFlowCadenceAria")}
            >
              <For each={cadenceDays()}>
                {(entry) => {
                  const tone = entry.empty
                    ? "bg-[color-mix(in_srgb,var(--color-ink)_7%,transparent)] h-1.5"
                    : entry.problems > 0
                      ? "bg-warning h-3"
                      : entry.reviewed > 0
                        ? "bg-river-deep h-2.5"
                        : entry.observed > 0
                          ? "bg-[color-mix(in_srgb,var(--color-ink)_36%,transparent)] h-2"
                          : "bg-[color-mix(in_srgb,var(--color-ink)_10%,transparent)] h-1.5";
                  const tip = entry.empty
                    ? undefined
                    : t("knowledge.learningFlowCadenceTip", {
                        date: day(entry.date),
                        observed: formatNumber(entry.observed),
                        reviewed: formatNumber(entry.reviewed),
                      });
                  return (
                    <span
                      class={`block w-[5px] rounded-pill transition-[height,background-color] ${tone}`}
                      title={tip}
                    />
                  );
                }}
              </For>
            </div>
          </div>

          {/* Bottom straight: 04 Adopt ← 03 Review (clockwise visual order) */}
          <div class="grid grid-cols-2 gap-4 max-[640px]:grid-cols-1 max-[640px]:gap-2.5">
            <StationCapsule stage={loopStages().adopt} />
            <StationCapsule stage={loopStages().review} />
          </div>
        </div>
      </div>

      {/* Decision Strip (appears cleanly whenever retained decisions exist) */}
      <Show when={records().length > 0}>
        <section
          class="learning-flow-decisions mt-3 grid grid-cols-[repeat(auto-fit,minmax(min(100%,11rem),1fr))] gap-2"
          aria-label={t("knowledge.learningFlowRecentDecisions")}
        >
          <For
            each={pipeline().filter(
              (item): item is Extract<LearningFlowPipelineItem, { kind: "event" }> =>
                item.kind === "event",
            )}
            keyed={(item) => item.record.id}
          >
            {(item) => {
              const record = () => item().record;
              const isSelected = () => selectedId() === record().id;
              onCleanup(() => anchors.delete(record().id));
              return (
                <button
                  ref={(element) => {
                    anchors.set(record().id, element);
                  }}
                  type="button"
                  class={`learning-flow-node group grid min-w-0 cursor-pointer gap-0.5 rounded-sm border border-line-subtle bg-[color-mix(in_srgb,var(--material-card)_76%,transparent)] px-3 py-2 text-left text-ink shadow-none transition-[border-color,background-color] duration-[var(--duration-fast)] ease-standard hover:border-line-accent hover:bg-card-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus aria-[pressed=true]:border-[color-mix(in_srgb,var(--flow-active)_42%,var(--line-subtle))] aria-[pressed=true]:bg-[color-mix(in_srgb,var(--flow-active)_7%,var(--material-card))] ${FLOW_TONE_CLASSES}`}
                  aria-pressed={isSelected() ? "true" : "false"}
                  aria-label={`${day(record().at)} ${record().title} ${record().status}`}
                  aria-describedby={previewRecordObj()?.id === record().id ? previewId : undefined}
                  data-tone={record().tone}
                  data-mark={record().mark}
                  onPointerEnter={(event) => {
                    if (event.pointerType !== "touch") {
                      holdPreview();
                      setHovered({ snapshot: snapshot(), id: record().id });
                    }
                  }}
                  onPointerLeave={leavePreview}
                  onFocus={() => {
                    holdPreview();
                    setFocused({ snapshot: snapshot(), id: record().id });
                  }}
                  onBlur={() => setFocused(undefined)}
                  onClick={() => handleRecordClick(item())}
                >
                  <span class="flex items-center justify-between gap-2 text-[11px] text-ink-muted">
                    <span class="inline-flex items-center gap-1.5">
                      <span
                        class="size-1.5 rounded-full bg-[var(--flow-active)]"
                        aria-hidden="true"
                      />
                      {day(record().at)}
                    </span>
                    <span class="truncate font-medium text-[var(--flow-active)]">
                      {record().status}
                    </span>
                  </span>
                  <span class="line-clamp-1 text-xs font-semibold leading-[1.35] text-ink [overflow-wrap:anywhere]">
                    {shortTitle(record().title)}
                  </span>
                </button>
              );
            }}
          </For>
        </section>
      </Show>

      {/* Selected Detail Bar */}
      <Show when={currentDetail()}>
        {(selected) => {
          const isEvent = () => selected().kind === "event";
          const detailTone = () =>
            selected().kind === "stage"
              ? (selected() as Extract<SelectedDetail, { kind: "stage" }>).stage.tone
              : (selected() as Extract<SelectedDetail, { kind: "event" }>).item.record.tone;
          const detailTarget = () =>
            selected().kind === "stage"
              ? (selected() as Extract<SelectedDetail, { kind: "stage" }>).stage.target
              : (selected() as Extract<SelectedDetail, { kind: "event" }>).item.record.target;
          const detailStatus = () =>
            selected().kind === "stage"
              ? (selected() as Extract<SelectedDetail, { kind: "stage" }>).stage.status
              : (selected() as Extract<SelectedDetail, { kind: "event" }>).item.record.status;
          const detailTitle = () =>
            selected().kind === "stage"
              ? (selected() as Extract<SelectedDetail, { kind: "stage" }>).stage.title
              : (selected() as Extract<SelectedDetail, { kind: "event" }>).item.record.title;
          const detailDescription = () =>
            selected().kind === "stage"
              ? (selected() as Extract<SelectedDetail, { kind: "stage" }>).stage.description
              : (selected() as Extract<SelectedDetail, { kind: "event" }>).item.record.description;
          const stageAction = () =>
            selected().kind === "stage"
              ? (selected() as Extract<SelectedDetail, { kind: "stage" }>).stage.action
              : undefined;

          return (
            <div
              class={`learning-flow-detail mt-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-3 rounded-sm border-t border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_55%,transparent)] px-4 py-3.5 ${FLOW_TONE_CLASSES}`}
              data-tone={detailTone()}
            >
              <div
                class="learning-flow-detail-copy min-w-0 flex-[1_1_20rem]"
                aria-live="polite"
                aria-atomic="true"
              >
                <p class="learning-flow-meta m-0 flex flex-wrap items-center gap-x-2.5 gap-y-1.5 text-xs text-ink-muted">
                  <span>{detailTarget()}</span>
                  <span class="learning-flow-outcome rounded-pill bg-[color-mix(in_srgb,var(--flow-active)_10%,transparent)] px-2 py-0.5 font-medium text-[var(--flow-active)]">
                    {detailStatus()}
                  </span>
                  <Show when={isEvent()}>
                    <span class="learning-flow-timestamp text-xs text-ink-faint">
                      {timestamp(
                        (selected() as Extract<SelectedDetail, { kind: "event" }>).item.record.at,
                      )}{" "}
                      UTC
                    </span>
                  </Show>
                </p>
                <h4 class="mt-1.5 mb-1 text-md font-semibold leading-[1.3] text-ink [overflow-wrap:anywhere]">
                  {detailTitle()}
                </h4>
                <p class="learning-flow-description m-0 max-w-[68ch] text-xs leading-[var(--leading-body)] text-ink-muted">
                  {trimDescription(detailDescription())}
                </p>
              </div>
              <div class="learning-flow-detail-actions flex flex-none flex-wrap items-center gap-2">
                <Show when={isEvent()}>
                  <button
                    type="button"
                    class="quiet-button learning-flow-inspect max-[760px]:min-h-11 pointer-coarse:min-h-11"
                    onClick={() => {
                      dismissPreview();
                      const entry = selected();
                      if (entry.kind === "event") props.onInspect(entry.item.record.detailId);
                    }}
                  >
                    {t("knowledge.learningInspectDecision")}
                  </button>
                </Show>
                <Show when={stageAction() === "review-now" && props.onScrollToReviewNow}>
                  <button
                    type="button"
                    class="primary-button"
                    disabled={props.busy}
                    onClick={() => props.onScrollToReviewNow?.()}
                  >
                    {t("knowledge.learningReviewWaitingBatch")}
                  </button>
                </Show>
                <Show when={stageAction() === "resume" && props.onResumeLearning}>
                  <button
                    type="button"
                    class="primary-button"
                    disabled={props.busy}
                    onClick={() => props.onResumeLearning?.()}
                  >
                    {t("knowledge.learningResumeAction")}
                  </button>
                </Show>
                <Show when={stageAction() === "history" && props.onOpenHistory}>
                  <button
                    type="button"
                    class="quiet-button"
                    onClick={() => props.onOpenHistory?.()}
                  >
                    {t("knowledge.learningBrowseReviewHistory")}
                  </button>
                </Show>
              </div>
            </div>
          );
        }}
      </Show>

      <LearningFlowPreview
        id={previewId}
        record={previewRecordObj()}
        anchor={anchors.get(previewRecordObj()?.id ?? "")}
        onHold={holdPreview}
        onLeave={leavePreview}
        onDismiss={dismissPreview}
      />
    </section>
  );
}
