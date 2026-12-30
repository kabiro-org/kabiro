import { createMemo, createSignal, For, onSettled, Show } from "solid-js";
import type { ReviewFeedback, VisualReview } from "#domain/review";
import { t } from "../../app/i18n/client";
import { Icon } from "../../app/ui/icon";
import { Toggle, ToggleGroup } from "../../app/ui/tabs";
import { createChangeEffect } from "../../shared/change-effect";
import { ReviewComposer } from "./feedback-item";
import {
  calculatePopoverPosition,
  type PanelReviewCapture,
  reviewMediaURL,
  stepScenarioId,
} from "./panel-state";

type Scenario = VisualReview["scenarios"][number];
export type EvidenceStageMode = "before" | "compare" | "after";
type PinState =
  | { kind: "idle" }
  | { kind: "pinning"; mediaId: string; phase: "before" | "after"; scenario: Scenario }
  | { kind: "composing"; capture: PanelReviewCapture; position: { x: number; y: number } };

const MARKS = {
  passed: "✓ text-success",
  failed: "✕ text-danger",
  unverified: "○ text-warning",
  unfinished: "● text-river-deep",
} as const;

const PHASE_TAB =
  "inline-flex min-h-6 cursor-pointer items-center rounded-xs border-0 bg-transparent px-2 text-xs font-medium text-ink-muted transition-colors hover:text-ink aria-pressed:bg-[color-mix(in_srgb,var(--color-ink)_9%,transparent)] aria-pressed:text-ink";

const STAGE_ACTION_BTN =
  "inline-flex h-6 cursor-pointer items-center gap-1 rounded-xs border-0 bg-transparent px-2 text-xs font-medium text-ink-muted transition-colors hover:bg-row-hover hover:text-ink disabled:opacity-40 [&>svg]:size-3";

const isTypingTarget = (target: EventTarget | null) => {
  const el = target as HTMLElement | null;
  if (!el) return false;
  return (
    /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) ||
    el.isContentEditable ||
    el.getAttribute("role") === "slider" ||
    Boolean(el.closest("[role='dialog'], [role='menu']"))
  );
};

function BeforeAfterCompare(props: { beforeSrc: string; afterSrc: string; title: string }) {
  const [split, setSplit] = createSignal(50);
  const [dragging, setDragging] = createSignal(false);
  let frameEl: HTMLDivElement | undefined;

  const updateFromClientX = (clientX: number) => {
    const rect = frameEl?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return;
    const pct = ((clientX - rect.left) / rect.width) * 100;
    setSplit(Math.max(4, Math.min(96, pct)));
  };

  return (
    <div
      ref={frameEl}
      class="evidence-compare-stage relative h-full w-full select-none overflow-hidden"
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        setDragging(true);
        updateFromClientX(e.clientX);
      }}
      onPointerMove={(e) => {
        if (dragging()) updateFromClientX(e.clientX);
      }}
      onPointerUp={(e) => {
        if (!dragging()) return;
        setDragging(false);
        if (e.currentTarget.hasPointerCapture(e.pointerId))
          e.currentTarget.releasePointerCapture(e.pointerId);
      }}
      onPointerCancel={() => setDragging(false)}
    >
      <img
        src={props.afterSrc}
        alt={`${props.title} (after)`}
        decoding="async"
        class="pointer-events-none block h-full w-full object-contain"
        draggable={false}
      />
      <img
        src={props.beforeSrc}
        alt={`${props.title} (before)`}
        decoding="async"
        class="pointer-events-none absolute inset-0 block h-full w-full object-contain"
        style={{ "clip-path": `inset(0 ${(100 - split()).toFixed(2)}% 0 0)` }}
        draggable={false}
      />
      <span
        aria-hidden="true"
        class="pointer-events-none absolute start-2.5 top-2.5 rounded-pill border border-line-default bg-chrome/90 px-2 py-0.5 font-mono text-[10.5px] font-medium text-ink shadow-xs backdrop-blur-sm transition-opacity"
        style={{ opacity: split() < 16 ? "0.2" : "1" }}
      >
        {t("workspace.evidencePhaseBefore")}
      </span>
      <span
        aria-hidden="true"
        class="pointer-events-none absolute end-2.5 top-2.5 rounded-pill border border-line-default bg-chrome/90 px-2 py-0.5 font-mono text-[10.5px] font-medium text-ink shadow-xs backdrop-blur-sm transition-opacity"
        style={{ opacity: split() > 84 ? "0.2" : "1" }}
      >
        {t("workspace.evidencePhaseAfter")}
      </span>
      <div
        role="slider"
        tabindex="0"
        aria-label={t("workspace.evidenceCompareSliderAria")}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(split())}
        class="absolute inset-y-0 z-[2] w-7 -translate-x-1/2 cursor-ew-resize outline-none focus-visible:[&_.compare-knob]:ring-2 focus-visible:[&_.compare-knob]:ring-focus"
        style={{ left: `${split().toFixed(2)}%` }}
        onKeyDown={(e) => {
          const step = e.shiftKey ? 10 : 5;
          if (e.key === "ArrowLeft") {
            e.preventDefault();
            e.stopPropagation();
            setSplit((v) => Math.max(4, v - step));
          } else if (e.key === "ArrowRight") {
            e.preventDefault();
            e.stopPropagation();
            setSplit((v) => Math.min(96, v + step));
          }
        }}
      >
        <span
          aria-hidden="true"
          class="pointer-events-none absolute inset-y-0 left-1/2 w-[2px] -translate-x-1/2 bg-ink/85 shadow-[0_0_0_1px_rgba(255,255,255,0.85)]"
        />
        <span
          aria-hidden="true"
          class="compare-knob pointer-events-none absolute top-1/2 left-1/2 grid size-8 -translate-x-1/2 -translate-y-1/2 place-items-center rounded-full border border-line-strong bg-chrome font-mono text-xs font-semibold text-ink shadow-float transition-transform"
        >
          ↔
        </span>
      </div>
    </div>
  );
}

export function EvidenceScenarioFilmstrip(props: {
  changeID: string;
  scenarios: readonly Scenario[];
  selectedScenario: string;
  onSelectScenario(scenario: Scenario): void;
  onStep?(delta: -1 | 1): void;
}) {
  let stripEl: HTMLDivElement | undefined;
  const [overflows, setOverflows] = createSignal(false);

  const measureOverflow = () => {
    if (!stripEl) return;
    setOverflows(stripEl.scrollWidth - stripEl.clientWidth > 4);
  };

  onSettled(() => {
    measureOverflow();
    if (!stripEl || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measureOverflow);
    ro.observe(stripEl);
    return () => ro.disconnect();
  });

  createChangeEffect(
    () => props.scenarios.length,
    () => queueMicrotask(measureOverflow),
  );

  createChangeEffect(
    () => props.selectedScenario,
    (id) => {
      if (!id || !stripEl) return;
      stripEl
        .querySelector<HTMLElement>(`[data-scenario-id="${CSS.escape(id)}"]`)
        ?.scrollIntoView({ inline: "nearest", block: "nearest", behavior: "smooth" });
    },
    { defer: true },
  );

  return (
    <Show when={props.scenarios.length > 0}>
      <div class="flex min-w-0 items-center gap-1.5">
        <Show when={overflows() && props.onStep}>
          <button
            type="button"
            class="grid size-6 flex-none cursor-pointer place-items-center rounded-pill border border-line-subtle bg-subpane text-xs font-medium text-ink-muted transition-colors hover:border-line-default hover:text-ink"
            aria-label={t("workspace.evidencePrevAria")}
            onClick={() => props.onStep?.(-1)}
          >
            ‹
          </button>
        </Show>
        <div
          ref={stripEl}
          class="review-filmstrip flex min-w-0 max-w-full flex-nowrap items-stretch gap-2 overflow-x-auto scroll-px-1 py-0.5 snap-x snap-mandatory [scrollbar-width:none]"
          role="listbox"
          aria-label={t("workspace.evidenceFilmstripAria")}
        >
          <For each={props.scenarios} keyed={(s) => s.id}>
            {(sc, idx) => {
              const mark = () => MARKS[sc().status ?? "unfinished"].split(" ");
              const thumbID = () => sc().afterMediaId ?? sc().beforeMediaId;
              const hasPair = () =>
                Boolean(
                  sc().beforeMediaId &&
                    sc().afterMediaId &&
                    sc().beforeMediaId !== sc().afterMediaId,
                );
              const selected = () => props.selectedScenario === sc().id;
              return (
                <button
                  type="button"
                  role="option"
                  aria-selected={selected() ? "true" : "false"}
                  data-scenario-id={sc().id}
                  data-active={selected() ? "true" : "false"}
                  class={[
                    "group/card relative flex w-56 flex-none snap-start cursor-pointer items-center gap-2 overflow-hidden rounded-sm border px-2 py-1.5 text-left transition-[border-color,background-color,box-shadow] duration-[var(--duration-fast)]",
                    selected()
                      ? "border-river-deep bg-chrome text-ink shadow-xs ring-1 ring-river-deep/30"
                      : "border-line-subtle bg-subpane/65 text-ink-muted hover:border-line-default hover:bg-subpane hover:text-ink",
                  ]}
                  onClick={() => props.onSelectScenario(sc())}
                >
                  <Show when={selected()}>
                    <span
                      aria-hidden="true"
                      class="pointer-events-none absolute inset-x-0 bottom-0 h-[2px] bg-river-deep"
                    />
                  </Show>
                  <Show when={thumbID()}>
                    {(mediaID) => (
                      <div class="h-8 w-14 flex-none overflow-hidden rounded-xs border border-line-subtle/70 bg-subpane">
                        <img
                          src={reviewMediaURL(props.changeID, mediaID(), true)}
                          alt=""
                          loading="lazy"
                          decoding="async"
                          class="block h-full w-full object-cover object-top transition-transform duration-200 group-hover/card:scale-[1.04]"
                        />
                      </div>
                    )}
                  </Show>
                  <div class="flex min-w-0 flex-1 flex-col gap-0.5">
                    <div class="flex items-center gap-1.5 text-[10.5px]">
                      <span class="font-mono font-semibold tabular-nums text-ink-faint">
                        {idx() + 1}
                      </span>
                      <span class={`font-semibold ${mark()[1]}`} aria-hidden="true">
                        {mark()[0]}
                      </span>
                      <Show when={hasPair()}>
                        <span class="ms-auto rounded-[3px] bg-[color-mix(in_srgb,var(--color-ink)_7%,transparent)] px-1 font-mono text-[9.5px] text-ink-faint">
                          B/A
                        </span>
                      </Show>
                    </div>
                    <span class="truncate text-xs font-medium">{sc().title}</span>
                  </div>
                </button>
              );
            }}
          </For>
        </div>
        <Show when={overflows() && props.onStep}>
          <button
            type="button"
            class="grid size-6 flex-none cursor-pointer place-items-center rounded-pill border border-line-subtle bg-subpane text-xs font-medium text-ink-muted transition-colors hover:border-line-default hover:text-ink"
            aria-label={t("workspace.evidenceNextAria")}
            onClick={() => props.onStep?.(1)}
          >
            ›
          </button>
        </Show>
      </div>
    </Show>
  );
}

export function EvidenceDeckStage(props: {
  changeID: string;
  view: VisualReview;
  selectedScenario: string;
  phase: EvidenceStageMode;
  readOnly: boolean;
  busy: boolean;
  active: boolean;
  stageShell?: () => HTMLDivElement | undefined;
  onSelectScenario(id: string): void;
  onSelectPhase(phase: EvidenceStageMode): void;
  onSubmitFeedback(body: string, capture: PanelReviewCapture): Promise<boolean>;
  onFocusFeedback(item: ReviewFeedback): void;
  onRequestComment?: (() => void) | undefined;
  onOpenPreview?: (() => void) | undefined;
}) {
  const [pin, setPin] = createSignal<PinState>({ kind: "idle" });
  const [pinBody, setPinBody] = createSignal("");

  const activeScenario = createMemo(
    () =>
      props.view.scenarios.find((s) => s.id === props.selectedScenario) ?? props.view.scenarios[0],
  );
  const activeIndex = createMemo(() => {
    const id = activeScenario()?.id;
    return id ? props.view.scenarios.findIndex((s) => s.id === id) : -1;
  });
  const hasBeforeAfter = createMemo(() => {
    const sc = activeScenario();
    return Boolean(sc?.beforeMediaId && sc?.afterMediaId && sc.beforeMediaId !== sc.afterMediaId);
  });
  const effectiveMode = createMemo<EvidenceStageMode>(() => {
    const sc = activeScenario();
    if (!sc) return "after";
    if (props.phase === "compare" && hasBeforeAfter()) return "compare";
    if (props.phase === "before" && sc.beforeMediaId) return "before";
    return sc.afterMediaId ? "after" : "before";
  });
  const activeSinglePhase = createMemo<"before" | "after">(() =>
    effectiveMode() === "before" ? "before" : "after",
  );
  const activeMediaID = createMemo(() => {
    const sc = activeScenario();
    if (!sc || sc.observationKind === "source") return null;
    return activeSinglePhase() === "before"
      ? (sc.beforeMediaId ?? sc.afterMediaId ?? null)
      : (sc.afterMediaId ?? sc.beforeMediaId ?? null);
  });

  createChangeEffect(
    () => `${props.changeID}:${activeScenario()?.id ?? ""}:${effectiveMode()}`,
    () => {
      setPin({ kind: "idle" });
      setPinBody("");
    },
    { defer: true },
  );

  // Quietly warm browser cache for adjacent scenarios and the alternate Before/After phase
  // so ArrowLeft/ArrowRight and Before/Compare/After toggles switch instantaneously.
  const preloaded = new Set<string>();
  createChangeEffect(
    () => [props.active, props.changeID, activeIndex(), props.view.scenarios] as const,
    ([active, changeID, idx, list]) => {
      if (!active || !changeID || idx < 0 || typeof Image === "undefined") return;
      const cur = list[idx];
      const prev = list[(idx - 1 + list.length) % list.length];
      const next = list[(idx + 1) % list.length];
      const ids = [
        cur?.beforeMediaId,
        cur?.afterMediaId,
        prev?.afterMediaId ?? prev?.beforeMediaId,
        next?.afterMediaId ?? next?.beforeMediaId,
      ];
      for (const id of ids) {
        if (!id) continue;
        const url = reviewMediaURL(changeID, id);
        if (preloaded.has(url)) continue;
        preloaded.add(url);
        const img = new Image();
        img.decoding = "async";
        img.src = url;
      }
    },
  );

  const visiblePins = createMemo(() => {
    const mediaID = activeMediaID();
    if (!mediaID || effectiveMode() === "compare" || pin().kind === "pinning") return [];
    return props.view.feedback.flatMap((item, index) => {
      const a = item.annotation;
      if (a?.source !== "evidence" || a.mediaId !== mediaID || !a.region) return [];
      return [{ item, index, x: a.region.x, y: a.region.y }];
    });
  });

  const startPinning = () => {
    const sc = activeScenario();
    const mediaId = activeMediaID();
    if (props.readOnly || props.busy || !sc || !mediaId) {
      props.onRequestComment?.();
      return;
    }
    if (effectiveMode() === "compare") props.onSelectPhase("after");
    setPin((cur) =>
      cur.kind === "pinning"
        ? { kind: "idle" }
        : { kind: "pinning", mediaId, phase: activeSinglePhase(), scenario: sc },
    );
  };

  const stepScenario = (delta: -1 | 1) => {
    const next = stepScenarioId(props.view.scenarios, activeScenario()?.id ?? "", delta);
    if (next) props.onSelectScenario(next);
  };

  const handleDeckShortcut = (e: KeyboardEvent) => {
    if (e.key === "Escape" && pin().kind !== "idle") {
      e.preventDefault();
      setPin({ kind: "idle" });
      setPinBody("");
      return;
    }
    if (pin().kind !== "idle") return;
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      e.preventDefault();
      stepScenario(e.key === "ArrowLeft" ? -1 : 1);
    } else if ((e.key === "c" || e.key === "C") && !props.readOnly) {
      e.preventDefault();
      startPinning();
    }
  };

  onSettled(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!props.active || e.metaKey || e.ctrlKey || e.altKey || isTypingTarget(e.target)) return;
      handleDeckShortcut(e);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  return (
    <div class="evidence-deck flex min-w-0 flex-col gap-3">
      <EvidenceScenarioFilmstrip
        changeID={props.changeID}
        scenarios={props.view.scenarios}
        selectedScenario={activeScenario()?.id ?? ""}
        onSelectScenario={(sc) => props.onSelectScenario(sc.id)}
        onStep={stepScenario}
      />

      <Show when={activeScenario()}>
        {(sc) => {
          const mark = () => MARKS[sc().status ?? "unfinished"].split(" ");
          const statusLabel = () =>
            sc().status === "passed"
              ? t("workspace.evidenceStatusPassed")
              : sc().status === "failed"
                ? t("workspace.evidenceStatusFailed")
                : sc().status === "unverified"
                  ? t("workspace.evidenceStatusUnverified")
                  : t("workspace.evidenceStatusRunning");
          return (
            <div class="flex min-w-0 flex-col gap-2">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <div class="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                  <span class="font-mono text-[11px] tabular-nums text-ink-faint">
                    {activeIndex() + 1}/{props.view.scenarios.length}
                  </span>
                  <h3 class="m-0 min-w-0 truncate text-sm font-semibold text-ink">{sc().title}</h3>
                  <span
                    class={`inline-flex items-center gap-1 rounded-pill bg-[color-mix(in_srgb,var(--color-ink)_5%,transparent)] px-2 py-0.5 text-[11px] font-medium ${mark()[1]}`}
                  >
                    <span aria-hidden="true">{mark()[0]}</span>
                    {statusLabel()}
                  </span>
                </div>
                <div class="flex flex-none items-center gap-1">
                  <Show when={hasBeforeAfter()}>
                    <ToggleGroup
                      class="inline-flex items-center gap-0.5 rounded-xs border border-line-subtle bg-subpane p-0.5"
                      deselectable={false}
                      value={[effectiveMode()]}
                      onValueChange={(v) => {
                        const next = v[0];
                        if (next === "before" || next === "compare" || next === "after")
                          props.onSelectPhase(next);
                      }}
                    >
                      <Toggle value="before" class={PHASE_TAB}>
                        {t("workspace.evidencePhaseBefore")}
                      </Toggle>
                      <Toggle value="compare" class={PHASE_TAB}>
                        {t("workspace.evidencePhaseCompare")}
                      </Toggle>
                      <Toggle value="after" class={PHASE_TAB}>
                        {t("workspace.evidencePhaseAfter")}
                      </Toggle>
                    </ToggleGroup>
                  </Show>
                  <Show when={!props.readOnly && activeMediaID()}>
                    <button
                      type="button"
                      class={`review-comment-fab ${STAGE_ACTION_BTN} text-ink aria-pressed:bg-ink aria-pressed:text-ink-inverse`}
                      disabled={props.busy}
                      aria-pressed={pin().kind === "pinning" ? "true" : "false"}
                      onClick={startPinning}
                    >
                      <Icon name="comment" />
                      {t(pin().kind === "pinning" ? "common.cancel" : "workspace.recordingComment")}
                    </button>
                  </Show>
                  <Show when={props.onOpenPreview}>
                    <button
                      type="button"
                      class={STAGE_ACTION_BTN}
                      onClick={() => props.onOpenPreview?.()}
                    >
                      <Icon name="preview" />
                      {t("workspace.feedbackLivePreview")}
                    </button>
                  </Show>
                </div>
              </div>

              <Show when={activeMediaID()}>
                {(mediaID) => (
                  <div class="evidence-screenshot-frame relative aspect-video w-full overflow-hidden rounded-md border border-line-subtle bg-chrome">
                    <Show
                      when={
                        effectiveMode() === "compare" && sc().beforeMediaId && sc().afterMediaId
                      }
                      fallback={
                        <img
                          src={reviewMediaURL(props.changeID, mediaID())}
                          alt={`${sc().title} (${activeSinglePhase()})`}
                          decoding="async"
                          class="block h-full w-full object-contain"
                          draggable={false}
                        />
                      }
                    >
                      <BeforeAfterCompare
                        beforeSrc={reviewMediaURL(props.changeID, sc().beforeMediaId as string)}
                        afterSrc={reviewMediaURL(props.changeID, sc().afterMediaId as string)}
                        title={sc().title}
                      />
                    </Show>
                    <For each={visiblePins()} keyed={(e) => e.item.id}>
                      {(e) => (
                        <button
                          type="button"
                          class="absolute z-[2] grid size-7 -translate-x-1/2 -translate-y-1/2 cursor-pointer place-items-center rounded-[50%_50%_50%_3px] border-2 border-ink-inverse bg-river-deep text-xs font-medium text-ink-inverse"
                          aria-label={t("workspace.recordingOpenFeedbackAria", {
                            index: e().index + 1,
                          })}
                          style={{ left: `${e().x * 100}%`, top: `${e().y * 100}%` }}
                          onClick={() => props.onFocusFeedback(e().item)}
                        >
                          {e().index + 1}
                        </button>
                      )}
                    </For>
                    <Show
                      when={
                        pin().kind === "pinning"
                          ? (pin() as Extract<PinState, { kind: "pinning" }>)
                          : undefined
                      }
                    >
                      {(st) => (
                        <button
                          type="button"
                          class="absolute inset-0 z-[2] w-full cursor-crosshair border-0 bg-transparent"
                          aria-label={t("workspace.evidenceChoosePointAria")}
                          onClick={(e) => {
                            const r = e.currentTarget.getBoundingClientRect();
                            const norm = (c: number, start: number, sz: number) =>
                              e.detail === 0 ? 0.5 : Math.max(0, Math.min(0.999, (c - start) / sz));
                            const [x, y] = [
                              norm(e.clientX, r.x, r.width),
                              norm(e.clientY, r.y, r.height),
                            ];
                            setPin({
                              kind: "composing",
                              capture: {
                                id: crypto.randomUUID(),
                                context: {
                                  source: "evidence",
                                  scenarioId: st().scenario.id,
                                  mediaId: st().mediaId,
                                  phase: st().phase,
                                },
                                page: st().scenario.page ?? st().scenario.title,
                                region: { x, y, width: 0.001, height: 0.001 },
                              },
                              position: calculatePopoverPosition(
                                props.stageShell?.()?.getBoundingClientRect(),
                                r,
                                x,
                                y,
                              ),
                            });
                          }}
                        >
                          <span class="absolute start-3 top-3 rounded-sm border border-line-subtle bg-popover px-3 py-1.5 text-xs font-medium text-ink shadow-float">
                            {t("workspace.evidenceClickToPin")}
                          </span>
                        </button>
                      )}
                    </Show>
                  </div>
                )}
              </Show>

              <div class="grid gap-4 pt-1 text-xs sm:grid-cols-2">
                <div class="grid gap-0.5">
                  <span class="font-mono text-[10px] font-semibold uppercase tracking-[0.05em] text-ink-faint">
                    {t("workspace.evidenceExpected")}
                  </span>
                  <p class="m-0 leading-relaxed text-ink">{sc().expected || "—"}</p>
                </div>
                <div class="grid gap-0.5">
                  <span class="font-mono text-[10px] font-semibold uppercase tracking-[0.05em] text-ink-faint">
                    {t("workspace.evidenceObserved")}
                  </span>
                  <p
                    class={`m-0 leading-relaxed ${sc().status === "failed" ? "text-danger" : "text-ink-muted"}`}
                  >
                    {sc().observed ||
                      (sc().status === "unverified"
                        ? t("workspace.recordingCheckFlowManually")
                        : "—")}
                  </p>
                </div>
              </div>
            </div>
          );
        }}
      </Show>

      <Show
        when={
          pin().kind === "composing"
            ? (pin() as Extract<PinState, { kind: "composing" }>)
            : undefined
        }
      >
        {(st) => (
          <div
            class="review-composer-placement is-floating absolute z-30 w-80 max-w-[calc(100%-var(--space-6))] max-[780px]:static max-[780px]:w-full"
            style={{ left: `${st().position.x}px`, top: `${st().position.y}px` }}
          >
            <ReviewComposer
              popover
              attachmentScopeKey={`feedback:${props.changeID}:new`}
              body={pinBody()}
              busy={props.busy}
              active={props.active}
              source={activeScenario()?.title}
              onBody={setPinBody}
              onSubmit={async (e) => {
                e.preventDefault();
                const text = pinBody().trim();
                if (text && !props.busy && (await props.onSubmitFeedback(text, st().capture))) {
                  setPinBody("");
                  setPin({ kind: "idle" });
                }
              }}
              onClose={() => {
                setPinBody("");
                setPin({ kind: "idle" });
              }}
            />
          </div>
        )}
      </Show>
    </div>
  );
}
