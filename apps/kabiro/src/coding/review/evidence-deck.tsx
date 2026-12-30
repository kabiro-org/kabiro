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
  "inline-flex min-h-6 cursor-pointer items-center rounded-xs border-0 bg-transparent px-2 text-xs font-medium text-ink-muted hover:text-ink aria-pressed:bg-[color-mix(in_srgb,var(--color-ink)_9%,transparent)] aria-pressed:text-ink";

const isTypingTarget = (target: EventTarget | null) => {
  const el = target as HTMLElement | null;
  if (!el) return false;
  return (
    /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) ||
    el.isContentEditable ||
    Boolean(el.closest("[role='dialog'], [role='menu']"))
  );
};

export function EvidenceScenarioFilmstrip(props: {
  changeID: string;
  scenarios: readonly Scenario[];
  selectedScenario: string;
  onSelectScenario(scenario: Scenario): void;
}) {
  let stripEl: HTMLDivElement | undefined;
  createChangeEffect(
    () => props.selectedScenario,
    (id) => {
      if (!id || !stripEl) return;
      stripEl
        .querySelector<HTMLElement>(`[data-scenario-id="${CSS.escape(id)}"]`)
        ?.scrollIntoView({ inline: "nearest", block: "nearest" });
    },
    { defer: true },
  );
  return (
    <Show when={props.scenarios.length > 0}>
      <div
        ref={stripEl}
        class="review-filmstrip flex w-full min-w-0 flex-nowrap items-stretch gap-2 overflow-x-auto py-0.5"
        role="listbox"
        aria-label={t("workspace.evidenceFilmstripAria")}
      >
        <For each={props.scenarios} keyed={(s) => s.id}>
          {(sc, idx) => {
            const mark = () => MARKS[sc().status ?? "unfinished"].split(" ");
            const thumbID = () => sc().afterMediaId ?? sc().beforeMediaId;
            const selected = () => props.selectedScenario === sc().id;
            return (
              <button
                type="button"
                role="option"
                aria-selected={selected() ? "true" : "false"}
                data-scenario-id={sc().id}
                class={[
                  "group/card flex w-44 flex-none cursor-pointer flex-col gap-1.5 rounded-sm border p-2 text-left transition-colors",
                  selected()
                    ? "border-river-deep bg-[color-mix(in_srgb,var(--color-river-deep)_8%,transparent)] text-ink"
                    : "border-line-subtle bg-subpane text-ink-muted hover:border-line-default hover:text-ink",
                ]}
                onClick={() => props.onSelectScenario(sc())}
              >
                <div class="flex items-center gap-1.5 text-xs">
                  <span class="font-mono text-[10.5px] tabular-nums text-ink-faint">
                    {idx() + 1}
                  </span>
                  <span class={`text-xs font-semibold ${mark()[1]}`} aria-hidden="true">
                    {mark()[0]}
                  </span>
                  <span class="min-w-0 flex-1 truncate font-medium">{sc().title}</span>
                </div>
                <Show when={thumbID()}>
                  {(mediaID) => (
                    <div class="h-14 w-full overflow-hidden rounded-xs border border-line-subtle/70 bg-chrome">
                      <img
                        src={reviewMediaURL(props.changeID, mediaID(), true)}
                        alt=""
                        loading="lazy"
                        decoding="async"
                        class="block h-full w-full object-cover object-top"
                      />
                    </div>
                  )}
                </Show>
              </button>
            );
          }}
        </For>
      </div>
    </Show>
  );
}

export function EvidenceDeckStage(props: {
  changeID: string;
  view: VisualReview;
  selectedScenario: string;
  phase: "before" | "after";
  readOnly: boolean;
  busy: boolean;
  active: boolean;
  stageShell?: () => HTMLDivElement | undefined;
  onSelectScenario(id: string): void;
  onSelectPhase(phase: "before" | "after"): void;
  onSubmitFeedback(body: string, capture: PanelReviewCapture): Promise<boolean>;
  onFocusFeedback(item: ReviewFeedback): void;
  onRequestComment?: (() => void) | undefined;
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
  const effectivePhase = createMemo<"before" | "after">(() => {
    const sc = activeScenario();
    if (!sc) return "after";
    if (props.phase === "before" && sc.beforeMediaId) return "before";
    return sc.afterMediaId ? "after" : "before";
  });
  const activeMediaID = createMemo(() => {
    const sc = activeScenario();
    if (!sc || sc.observationKind === "source") return null;
    return effectivePhase() === "before"
      ? (sc.beforeMediaId ?? sc.afterMediaId ?? null)
      : (sc.afterMediaId ?? sc.beforeMediaId ?? null);
  });

  createChangeEffect(
    () => `${props.changeID}:${activeScenario()?.id ?? ""}:${effectivePhase()}`,
    () => {
      setPin({ kind: "idle" });
      setPinBody("");
    },
    { defer: true },
  );

  // Quietly warm browser cache for adjacent scenarios and the alternate Before/After phase
  // so ArrowLeft/ArrowRight and Before/After toggles switch instantaneously.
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
    if (!mediaID || pin().kind === "pinning") return [];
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
    setPin((cur) =>
      cur.kind === "pinning"
        ? { kind: "idle" }
        : { kind: "pinning", mediaId, phase: effectivePhase(), scenario: sc },
    );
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
      const next = stepScenarioId(
        props.view.scenarios,
        activeScenario()?.id ?? "",
        e.key === "ArrowLeft" ? -1 : 1,
      );
      if (next) props.onSelectScenario(next);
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
            <div class="flex min-w-0 flex-col gap-3 rounded-md border border-line-subtle bg-subpane/60 p-3.5">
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
                <div class="flex flex-none items-center gap-1.5">
                  <Show when={hasBeforeAfter()}>
                    <ToggleGroup
                      class="inline-flex items-center gap-0.5 rounded-xs border border-line-subtle bg-chrome p-0.5"
                      deselectable={false}
                      value={[effectivePhase()]}
                      onValueChange={(v) => {
                        if (v[0] === "before" || v[0] === "after") props.onSelectPhase(v[0]);
                      }}
                    >
                      <Toggle value="before" class={PHASE_TAB}>
                        {t("workspace.evidencePhaseBefore")}
                      </Toggle>
                      <Toggle value="after" class={PHASE_TAB}>
                        {t("workspace.evidencePhaseAfter")}
                      </Toggle>
                    </ToggleGroup>
                  </Show>
                  <Show when={!props.readOnly && activeMediaID()}>
                    <button
                      type="button"
                      class="review-comment-fab inline-flex h-6 cursor-pointer items-center gap-1 rounded-xs border-0 bg-transparent px-2 text-xs font-medium text-ink hover:bg-row-hover aria-pressed:bg-ink aria-pressed:text-ink-inverse disabled:opacity-40 [&>svg]:size-3"
                      disabled={props.busy}
                      aria-pressed={pin().kind === "pinning" ? "true" : "false"}
                      onClick={startPinning}
                    >
                      <Icon name="comment" />
                      {t(pin().kind === "pinning" ? "common.cancel" : "workspace.recordingComment")}
                    </button>
                  </Show>
                </div>
              </div>

              <div class="grid gap-3 rounded-sm border border-line-subtle/75 bg-chrome/60 px-3 py-2.5 text-xs sm:grid-cols-2">
                <div class="grid gap-0.5">
                  <span class="font-mono text-[10.5px] font-semibold uppercase tracking-[0.04em] text-ink-faint">
                    {t("workspace.evidenceExpected")}
                  </span>
                  <p class="m-0 leading-relaxed text-ink">{sc().expected || "—"}</p>
                </div>
                <div class="grid gap-0.5">
                  <span class="font-mono text-[10.5px] font-semibold uppercase tracking-[0.04em] text-ink-faint">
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

              <Show when={activeMediaID()}>
                {(mediaID) => (
                  <div class="evidence-screenshot-frame relative flex aspect-video max-h-[28rem] w-full items-center justify-center overflow-hidden rounded-sm border border-line-subtle bg-chrome">
                    <img
                      src={reviewMediaURL(props.changeID, mediaID())}
                      alt={`${sc().title} (${effectivePhase()})`}
                      decoding="async"
                      class="block h-full w-full object-contain"
                      draggable={false}
                    />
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

      <EvidenceScenarioFilmstrip
        changeID={props.changeID}
        scenarios={props.view.scenarios}
        selectedScenario={activeScenario()?.id ?? ""}
        onSelectScenario={(sc) => props.onSelectScenario(sc.id)}
      />
    </div>
  );
}
