import { createEffect, createMemo, createSignal, createUniqueId, onCleanup, Show } from "solid-js";
import type { LearningView } from "#domain/conversation/learning";
import { formatNumber, formatPlural, t } from "../../app/i18n/client";
import { learningFlowPipelineItems, learningFlowRecords } from "./flow";
import { DecisionStrip, LearningFlowPreview, SelectedDetailBar } from "./learning-flow-details";
import { CenterStatusCore, LoopTrackDiagram, StationCapsule } from "./learning-flow-diagram";
import {
  buildCadenceDays,
  buildCenterStatus,
  buildLoopStages,
  FLOW_TONE_CLASSES,
  type LearningFlowEventItem,
  type LoopStage,
  PAGE_SIZE,
  resolveSelectedDetail,
} from "./learning-flow-model";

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
