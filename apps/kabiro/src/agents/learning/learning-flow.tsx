import { bindLayer } from "@ui-sdk/core";
import {
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  For,
  onCleanup,
  Show,
} from "solid-js";
import type { LearningView } from "#domain/conversation/learning";
import { editorPopoverPosition } from "../../planning/editor/client";
import { formatDateTime, formatNumber, formatPlural, t } from "../../app/i18n/client";
import { type LearningFlowRecord, learningFlowPipelineItems, learningFlowRecords } from "./flow";
import {
  BATCH_CAPACITY,
  buildCadenceDays,
  buildCenterStatus,
  buildLoopStages,
  type CadenceDay,
  type CenterStatus,
  cadenceDayTip,
  cadenceDayTone,
  FLOW_TONE_CLASSES,
  formatFlowDay,
  formatFlowTimestamp,
  type LearningFlowEventItem,
  type LoopStage,
  PAGE_SIZE,
  resolveSelectedDetail,
  type SelectedDetail,
  shortFlowTitle,
  summarizeSelectedDetail,
  trimFlowDescription,
} from "./learning-flow-model";

const TRACK_PATH_D = "M 118 46 H 642 A 78 78 0 0 1 642 202 H 118 A 78 78 0 0 1 118 46 Z";
const BATCH_SLOTS = Array.from({ length: BATCH_CAPACITY }, (_, index) => index);

function LearningFlowPreview(props: {
  id: string;
  record: LearningFlowRecord | undefined;
  anchor: HTMLButtonElement | undefined;
  onHold: () => void;
  onLeave: () => void;
  onDismiss: () => void;
}) {
  let panel: HTMLDivElement | undefined;
  createEffect(
    () => ({ record: props.record, anchor: props.anchor }),
    ({ record, anchor }) => {
      const popup = panel;
      if (!popup || !record || !anchor) return;
      let disposed = false;
      let frame = 0;
      const position = () => {
        const button = anchor.getBoundingClientRect();
        const label = anchor.querySelector(".learning-flow-label")?.getBoundingClientRect();
        const bounds = {
          left: Math.min(button.left, label?.left ?? button.left),
          right: Math.max(button.right, label?.right ?? button.right),
          top: Math.min(button.top, label?.top ?? button.top),
          bottom: Math.max(button.bottom, label?.bottom ?? button.bottom),
        };
        const box = popup.getBoundingClientRect();
        const column = anchor.closest(".learning-flow")?.getBoundingClientRect();
        const left = Math.max(12, column?.left ?? 12);
        const right = Math.min(innerWidth - 12, column?.right ?? innerWidth - 12);
        const fitsColumn = right - left >= box.width;
        const point = editorPopoverPosition({
          anchor: bounds,
          bounds: {
            left: fitsColumn ? left : 12,
            right: fitsColumn ? right : innerWidth - 12,
            top: 12,
            bottom: innerHeight - 12,
          },
          width: box.width,
          height: box.height,
          gap: 8,
          preferBelow: false,
          align: "center",
        });
        popup.style.left = `${point.left}px`;
        popup.style.top = `${point.top}px`;
      };
      const schedulePosition = () => {
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(position);
      };
      let unbindLayer: (() => void) | undefined;
      queueMicrotask(() => {
        if (disposed || !popup.isConnected) return;
        popup.showPopover();
        position();
        unbindLayer = bindLayer(popup, {
          contains: (target) => anchor.contains(target),
          onDismiss: props.onDismiss,
        });
      });
      const observer = new ResizeObserver(schedulePosition);
      observer.observe(popup);
      observer.observe(anchor);
      window.addEventListener("resize", props.onDismiss);
      window.addEventListener("scroll", props.onDismiss, true);
      window.addEventListener("blur", props.onDismiss);
      return () => {
        disposed = true;
        cancelAnimationFrame(frame);
        unbindLayer?.();
        observer.disconnect();
        window.removeEventListener("resize", props.onDismiss);
        window.removeEventListener("scroll", props.onDismiss, true);
        window.removeEventListener("blur", props.onDismiss);
        if (popup.matches(":popover-open")) popup.hidePopover();
      };
    },
  );
  return (
    <div
      ref={panel}
      id={props.id}
      popover="manual"
      role="tooltip"
      class="learning-flow-preview fixed inset-auto m-0 max-h-[calc(100dvh-24px)] w-[min(320px,calc(100vw-24px))] overflow-auto rounded-md border border-glass-border bg-popover [background-image:var(--glass-sheen)] p-3 font-sans text-sm leading-[var(--leading-body)] text-ink shadow-float [backdrop-filter:var(--backdrop-popover)] [--flow-active:var(--color-river-deep)] data-[tone=applied]:[--flow-active:color-mix(in_srgb,var(--color-success)_85%,var(--color-ink))] data-[tone=pending]:[--flow-active:color-mix(in_srgb,var(--color-warning)_82%,var(--color-ink))] data-[tone=quiet]:[--flow-active:var(--color-river-deep)] data-[tone=attention]:[--flow-active:var(--color-danger)]"
      data-tone={props.record?.tone}
      onPointerEnter={props.onHold}
      onPointerLeave={props.onLeave}
    >
      <Show when={props.record}>
        {(record) => (
          <>
            <p class="learning-flow-meta m-0 flex flex-wrap items-center gap-x-2.5 gap-y-1.5 text-xs text-ink-muted">
              <span>{record().target}</span>
              <span class="learning-flow-outcome rounded-pill bg-[color-mix(in_srgb,var(--flow-active)_10%,transparent)] px-2 py-0.5 font-medium text-[var(--flow-active)]">
                {record().status}
              </span>
            </p>
            <strong class="mt-2 mb-1.5 block font-semibold [overflow-wrap:anywhere]">
              {record().title}
            </strong>
            <p class="learning-flow-preview-description m-0 text-xs text-ink-muted [overflow-wrap:anywhere]">
              {record().description.length > 240
                ? `${record().description.slice(0, 236).trimEnd()}…`
                : record().description}
            </p>
            <p class="learning-flow-preview-date mt-2 mb-0 text-xs text-ink-faint">
              {record().dateLabel} ·{" "}
              {formatDateTime(record().at, {
                month: "short",
                day: "numeric",
                year: "numeric",
                hour: "2-digit",
                minute: "2-digit",
                timeZone: "UTC",
              })}{" "}
              UTC
            </p>
          </>
        )}
      </Show>
    </div>
  );
}

function LoopTrackDiagram(props: { id: string; loopActive: boolean; reviewRunning: boolean }) {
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

function StationCapsule(props: {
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

function CenterStatusCore(props: {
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

function DecisionStrip(props: {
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

function SelectedDetailBar(props: {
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
  const eventItems = createMemo(() =>
    pipeline().filter((item): item is LearningFlowEventItem => item.kind === "event"),
  );
  const loopStages = createMemo(() => buildLoopStages(props.view, pipeline()));
  const cadenceDays = createMemo(() => buildCadenceDays(props.view.days));
  const centerStatus = createMemo(() => buildCenterStatus(props.view));
  const currentDetail = createMemo(() =>
    resolveSelectedDetail(selection(), scope(), loopStages(), pipeline(), records()),
  );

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
    if (!already) return;
    if (stage.action === "history") props.onOpenHistory?.();
    else if (stage.action === "review-now") props.onScrollToReviewNow?.();
    else if (stage.action === "resume") props.onResumeLearning?.();
  }

  function handleRecordClick(item: LearningFlowEventItem) {
    const already = selectedId() === item.record.id;
    dismissPreview();
    setSelection({ scope: scope(), id: item.record.id });
    if (already) props.onInspect(item.record.detailId);
  }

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
        <LoopTrackDiagram
          id={id}
          loopActive={loopActive()}
          reviewRunning={props.view.reviewRunning}
        />

        {/* Responsive 3-Row Instrument Layout: Top Stations → Editorial Focus Core → Bottom Stations */}
        <div class="relative z-10 grid gap-3.5 px-8 max-[640px]:px-0">
          {/* Top straight: 01 Observe → 02 Queue */}
          <div class="grid grid-cols-2 gap-4 max-[640px]:grid-cols-1 max-[640px]:gap-2.5">
            <StationCapsule
              stage={loopStages().observe}
              selected={selectedId() === loopStages().observe.id}
              onSelect={handleStageClick}
            />
            <StationCapsule
              stage={loopStages().queue}
              selected={selectedId() === loopStages().queue.id}
              onSelect={handleStageClick}
            />
          </div>

          <CenterStatusCore
            status={centerStatus()}
            enabled={props.view.enabled}
            cadenceDays={cadenceDays()}
          />

          {/* Bottom straight: 04 Adopt ← 03 Review (clockwise visual order) */}
          <div class="grid grid-cols-2 gap-4 max-[640px]:grid-cols-1 max-[640px]:gap-2.5">
            <StationCapsule
              stage={loopStages().adopt}
              selected={selectedId() === loopStages().adopt.id}
              onSelect={handleStageClick}
            />
            <StationCapsule
              stage={loopStages().review}
              selected={selectedId() === loopStages().review.id}
              onSelect={handleStageClick}
            />
          </div>
        </div>
      </div>

      {/* Decision Strip (appears cleanly whenever retained decisions exist) */}
      <Show when={records().length > 0}>
        <DecisionStrip
          events={eventItems()}
          selectedId={selectedId()}
          previewRecordId={previewRecordObj()?.id}
          previewId={previewId}
          onRegisterAnchor={(recordId, element) => anchors.set(recordId, element)}
          onRemoveAnchor={(recordId) => anchors.delete(recordId)}
          onHoverStart={(recordId) => {
            holdPreview();
            setHovered({ snapshot: snapshot(), id: recordId });
          }}
          onHoverLeave={leavePreview}
          onFocusStart={(recordId) => {
            holdPreview();
            setFocused({ snapshot: snapshot(), id: recordId });
          }}
          onFocusEnd={() => setFocused(undefined)}
          onClickItem={handleRecordClick}
        />
      </Show>

      {/* Selected Detail Bar */}
      <Show when={currentDetail()}>
        {(selected) => (
          <SelectedDetailBar
            detail={selected()}
            busy={props.busy}
            onDismissPreview={dismissPreview}
            onInspect={(detailId) => props.onInspect(detailId)}
            onOpenHistory={props.onOpenHistory}
            onResumeLearning={props.onResumeLearning}
            onScrollToReviewNow={props.onScrollToReviewNow}
          />
        )}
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
