import { For, onCleanup, Show } from "solid-js";
import { formatNumber, t } from "../i18n/client";
import {
  BATCH_CAPACITY,
  type CadenceDay,
  type CenterStatus,
  cadenceDayTip,
  cadenceDayTone,
  FLOW_TONE_CLASSES,
  formatFlowDay,
  formatFlowTimestamp,
  type LearningFlowEventItem,
  type LoopStage,
  type SelectedDetail,
  shortFlowTitle,
  summarizeSelectedDetail,
  trimFlowDescription,
} from "./learning-flow-model";

const TRACK_PATH_D = "M 118 46 H 642 A 78 78 0 0 1 642 202 H 118 A 78 78 0 0 1 118 46 Z";
const BATCH_SLOTS = Array.from({ length: BATCH_CAPACITY }, (_, index) => index);

export function LoopTrackDiagram(props: {
  id: string;
  loopActive: boolean;
  reviewRunning: boolean;
}) {
  const pulseDuration = () => (props.reviewRunning ? "4.8s" : "9.2s");
  return (
    <svg
      class="learning-flow-drawing pointer-events-none absolute inset-0 block size-full max-[640px]:hidden"
      viewBox="0 0 760 248"
      preserveAspectRatio="none"
      role="img"
      aria-label={t("knowledge.learningFlowDiagramAria")}
    >
      <defs>
        <linearGradient id={`${props.id}-track-sheen`} x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stop-color="var(--color-ink)" stop-opacity="0.2" />
          <stop offset="50%" stop-color="var(--flow-active)" stop-opacity="0.34" />
          <stop offset="100%" stop-color="var(--color-ink)" stop-opacity="0.16" />
        </linearGradient>
        <linearGradient id={`${props.id}-pulse-glow`} x1="0%" y1="0%" x2="100%" y2="0%">
          <stop offset="0%" stop-color="var(--flow-active)" stop-opacity="0.25" />
          <stop offset="50%" stop-color="var(--flow-active)" stop-opacity="0.95" />
          <stop offset="100%" stop-color="var(--color-ink-inverse)" stop-opacity="0.85" />
        </linearGradient>
        <filter id={`${props.id}-soft-glow`} x="-25%" y="-25%" width="150%" height="150%">
          <feGaussianBlur stdDeviation="2.4" result="blur" />
          <feMerge>
            <feMergeNode in="blur" />
            <feMergeNode in="SourceGraphic" />
          </feMerge>
        </filter>
      </defs>

      {/* Soft recessed glass capillary groove */}
      <path
        d={TRACK_PATH_D}
        fill="none"
        stroke="var(--color-ink)"
        stroke-opacity="0.045"
        stroke-width="11"
      />
      {/* Subtle calibration ticks along the loop */}
      <path
        d={TRACK_PATH_D}
        fill="none"
        stroke="var(--color-ink)"
        stroke-opacity="0.14"
        stroke-width="3.5"
        stroke-dasharray="1 13"
      />
      {/* Crisp optical hairline track */}
      <path
        d={TRACK_PATH_D}
        fill="none"
        stroke={`url(#${props.id}-track-sheen)`}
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
      <Show when={props.loopActive}>
        <path
          d={TRACK_PATH_D}
          pathLength="1"
          fill="none"
          stroke={`url(#${props.id}-pulse-glow)`}
          stroke-width="3"
          stroke-linecap="round"
          stroke-dasharray="0.085 0.915"
          filter={`url(#${props.id}-soft-glow)`}
        >
          <animate
            attributeName="stroke-dashoffset"
            from="1"
            to="0"
            dur={pulseDuration()}
            repeatCount="indefinite"
          />
          <animate
            attributeName="opacity"
            values="0.45;0.9;0.55;0.9;0.45"
            dur={pulseDuration()}
            repeatCount="indefinite"
          />
        </path>
        <path
          d={TRACK_PATH_D}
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
            dur={pulseDuration()}
            begin="-4.6s"
            repeatCount="indefinite"
          />
        </path>
      </Show>
    </svg>
  );
}

export function StationCapsule(props: {
  stage: LoopStage;
  selected: boolean;
  onSelect: (stage: LoopStage) => void;
}) {
  const queueFilled = () => props.stage.queueFilled;
  return (
    <button
      type="button"
      class={`${props.stage.isAnchor ? "learning-flow-anchor" : "learning-flow-stage"} group relative z-10 grid min-w-0 cursor-pointer gap-1 rounded-md border border-glass-border bg-[color-mix(in_srgb,var(--material-card)_92%,transparent)] px-3.5 py-2.5 text-left text-ink shadow-card [background-image:var(--glass-sheen)] [backdrop-filter:var(--backdrop-control)] transition-[border-color,background-color,box-shadow,translate] duration-[var(--duration-fast)] ease-standard hover:-translate-y-px hover:border-glass-border-strong hover:bg-card-hover hover:shadow-card-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus aria-[pressed=true]:border-[color-mix(in_srgb,var(--flow-active)_44%,var(--glass-border-strong))] aria-[pressed=true]:bg-[color-mix(in_srgb,var(--flow-active)_6%,var(--material-card))] aria-[pressed=true]:shadow-[0_0_0_1px_color-mix(in_srgb,var(--flow-active)_22%,transparent),var(--shadow-card)] ${FLOW_TONE_CLASSES}`}
      aria-pressed={props.selected ? "true" : "false"}
      aria-label={`${props.stage.title} · ${props.stage.status}`}
      data-tone={props.stage.tone}
      onClick={() => props.onSelect(props.stage)}
    >
      <span class="flex items-center justify-between gap-2">
        <span class="inline-flex items-center gap-1.5 font-mono text-[10px] font-medium tracking-[0.08em] text-ink-faint uppercase">
          <span
            class="size-1.5 rounded-full bg-[var(--flow-active)] opacity-80 group-aria-[pressed=true]:opacity-100"
            aria-hidden="true"
          />
          {props.stage.step} · {props.stage.eyebrow}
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
            <For each={BATCH_SLOTS}>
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
        {props.stage.title}
      </span>
      <span class="text-xs leading-[1.3] text-ink-muted">{props.stage.status}</span>
    </button>
  );
}

export function CenterStatusCore(props: {
  status: CenterStatus;
  enabled: boolean;
  cadenceDays: readonly CadenceDay[];
}) {
  return (
    <div
      class={`mx-auto flex flex-col items-center justify-center py-1.5 text-center ${FLOW_TONE_CLASSES}`}
      data-tone={props.status.tone}
    >
      <span class="inline-flex items-center gap-1.5 font-mono text-[10px] font-medium tracking-[0.1em] text-ink-faint uppercase">
        <span
          class={`size-1.5 rounded-full ${props.enabled ? "bg-[var(--flow-active)]" : "bg-ink-faint"}`}
          aria-hidden="true"
        />
        {props.status.eyebrow}
      </span>
      <p class="m-0 mt-0.5 font-display text-xl leading-[1.15] font-normal italic text-ink">
        {props.status.headline}
      </p>
      <div
        class="mt-2 inline-flex items-center gap-[3px]"
        role="img"
        aria-label={t("knowledge.learningFlowCadenceAria")}
        title={t("knowledge.learningFlowCadenceAria")}
      >
        <For each={props.cadenceDays}>
          {(entry) => (
            <span
              class={`block w-[5px] rounded-pill transition-[height,background-color] ${cadenceDayTone(entry)}`}
              title={cadenceDayTip(entry)}
            />
          )}
        </For>
      </div>
    </div>
  );
}

export function DecisionStrip(props: {
  events: readonly LearningFlowEventItem[];
  selectedId: string;
  previewRecordId: string | undefined;
  previewId: string;
  onRegisterAnchor: (id: string, element: HTMLButtonElement) => void;
  onRemoveAnchor: (id: string) => void;
  onHoverStart: (id: string) => void;
  onHoverLeave: () => void;
  onFocusStart: (id: string) => void;
  onFocusEnd: () => void;
  onClickItem: (item: LearningFlowEventItem) => void;
}) {
  return (
    <section
      class="learning-flow-decisions mt-3 grid grid-cols-[repeat(auto-fit,minmax(min(100%,11rem),1fr))] gap-2"
      aria-label={t("knowledge.learningFlowRecentDecisions")}
    >
      <For each={props.events} keyed={(item) => item.record.id}>
        {(item) => {
          const record = () => item().record;
          const isSelected = () => props.selectedId === record().id;
          onCleanup(() => props.onRemoveAnchor(record().id));
          return (
            <button
              ref={(element) => {
                props.onRegisterAnchor(record().id, element);
              }}
              type="button"
              class={`learning-flow-node group grid min-w-0 cursor-pointer gap-0.5 rounded-sm border border-line-subtle bg-[color-mix(in_srgb,var(--material-card)_76%,transparent)] px-3 py-2 text-left text-ink shadow-none transition-[border-color,background-color] duration-[var(--duration-fast)] ease-standard hover:border-line-accent hover:bg-card-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus aria-[pressed=true]:border-[color-mix(in_srgb,var(--flow-active)_42%,var(--line-subtle))] aria-[pressed=true]:bg-[color-mix(in_srgb,var(--flow-active)_7%,var(--material-card))] ${FLOW_TONE_CLASSES}`}
              aria-pressed={isSelected() ? "true" : "false"}
              aria-label={`${formatFlowDay(record().at)} ${record().title} ${record().status}`}
              aria-describedby={props.previewRecordId === record().id ? props.previewId : undefined}
              data-tone={record().tone}
              data-mark={record().mark}
              onPointerEnter={(event) => {
                if (event.pointerType !== "touch") props.onHoverStart(record().id);
              }}
              onPointerLeave={() => props.onHoverLeave()}
              onFocus={() => props.onFocusStart(record().id)}
              onBlur={() => props.onFocusEnd()}
              onClick={() => props.onClickItem(item())}
            >
              <span class="flex items-center justify-between gap-2 text-[11px] text-ink-muted">
                <span class="inline-flex items-center gap-1.5">
                  <span class="size-1.5 rounded-full bg-[var(--flow-active)]" aria-hidden="true" />
                  {formatFlowDay(record().at)}
                </span>
                <span class="truncate font-medium text-[var(--flow-active)]">
                  {record().status}
                </span>
              </span>
              <span class="line-clamp-1 text-xs font-semibold leading-[1.35] text-ink [overflow-wrap:anywhere]">
                {shortFlowTitle(record().title)}
              </span>
            </button>
          );
        }}
      </For>
    </section>
  );
}

export function SelectedDetailBar(props: {
  detail: SelectedDetail;
  busy?: boolean | undefined;
  onDismissPreview: () => void;
  onInspect: (detailId: string) => void;
  onOpenHistory?: (() => void) | undefined;
  onResumeLearning?: (() => void) | undefined;
  onScrollToReviewNow?: (() => void) | undefined;
}) {
  const summary = () => summarizeSelectedDetail(props.detail);
  return (
    <div
      class={`learning-flow-detail mt-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-3 rounded-sm border-t border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_55%,transparent)] px-4 py-3.5 ${FLOW_TONE_CLASSES}`}
      data-tone={summary().tone}
    >
      <div
        class="learning-flow-detail-copy min-w-0 flex-[1_1_20rem]"
        aria-live="polite"
        aria-atomic="true"
      >
        <p class="learning-flow-meta m-0 flex flex-wrap items-center gap-x-2.5 gap-y-1.5 text-xs text-ink-muted">
          <span>{summary().target}</span>
          <span class="learning-flow-outcome rounded-pill bg-[color-mix(in_srgb,var(--flow-active)_10%,transparent)] px-2 py-0.5 font-medium text-[var(--flow-active)]">
            {summary().status}
          </span>
          <Show when={summary().eventAt}>
            {(at) => (
              <span class="learning-flow-timestamp text-xs text-ink-faint">
                {formatFlowTimestamp(at())} UTC
              </span>
            )}
          </Show>
        </p>
        <h4 class="mt-1.5 mb-1 text-md font-semibold leading-[1.3] text-ink [overflow-wrap:anywhere]">
          {summary().title}
        </h4>
        <p class="learning-flow-description m-0 max-w-[68ch] text-xs leading-[var(--leading-body)] text-ink-muted">
          {trimFlowDescription(summary().description)}
        </p>
      </div>
      <div class="learning-flow-detail-actions flex flex-none flex-wrap items-center gap-2">
        <Show when={summary().eventDetailId}>
          {(detailId) => (
            <button
              type="button"
              class="quiet-button learning-flow-inspect max-[760px]:min-h-11 pointer-coarse:min-h-11"
              onClick={() => {
                props.onDismissPreview();
                props.onInspect(detailId());
              }}
            >
              {t("knowledge.learningInspectDecision")}
            </button>
          )}
        </Show>
        <Show when={summary().stageAction === "review-now" && props.onScrollToReviewNow}>
          <button
            type="button"
            class="primary-button"
            disabled={props.busy}
            onClick={() => props.onScrollToReviewNow?.()}
          >
            {t("knowledge.learningReviewWaitingBatch")}
          </button>
        </Show>
        <Show when={summary().stageAction === "resume" && props.onResumeLearning}>
          <button
            type="button"
            class="primary-button"
            disabled={props.busy}
            onClick={() => props.onResumeLearning?.()}
          >
            {t("knowledge.learningResumeAction")}
          </button>
        </Show>
        <Show when={summary().stageAction === "history" && props.onOpenHistory}>
          <button type="button" class="quiet-button" onClick={() => props.onOpenHistory?.()}>
            {t("knowledge.learningBrowseReviewHistory")}
          </button>
        </Show>
      </div>
    </div>
  );
}
