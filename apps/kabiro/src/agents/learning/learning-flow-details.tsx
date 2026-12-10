import { bindLayer } from "@ui-sdk/core";
import { For, onCleanup, Show } from "solid-js";
import { formatDateTime, t } from "../../app/i18n/client";
import { createChangeEffect } from "../../app/realtime/reads";
import { editorPopoverPosition } from "../../planning/editor/client";
import type { LearningFlowRecord } from "./flow";
import {
  FLOW_TONE_CLASSES,
  formatFlowDay,
  formatFlowTimestamp,
  type LearningFlowEventItem,
  type SelectedDetail,
  shortFlowTitle,
  summarizeSelectedDetail,
  trimFlowDescription,
} from "./learning-flow-model";

export function LearningFlowPreview(props: {
  id: string;
  record: LearningFlowRecord | undefined;
  anchor: HTMLButtonElement | undefined;
  onHold: () => void;
  onLeave: () => void;
  onDismiss: () => void;
}) {
  let panel: HTMLDivElement | undefined;
  createChangeEffect(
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
