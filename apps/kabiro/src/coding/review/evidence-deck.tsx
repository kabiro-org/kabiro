import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, For, onSettled, Show } from "solid-js";
import type { ReviewFeedback, VisualReview } from "#domain/review";
import { t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Icon } from "../../app/ui/icon";
import { bindSurfaceLayer } from "../../app/ui/popover";
import { createChangeEffect } from "../../shared/change-effect";
import { ReviewComposer } from "./feedback-item";
import {
  calculatePopoverPosition,
  type PanelReviewCapture,
  reviewMediaURL,
  stepScenarioId,
} from "./panel-state";

type Scenario = VisualReview["scenarios"][number];
export type EvidenceStageMode = "before" | "after";
type PinState =
  | { kind: "idle" }
  | { kind: "pinning"; mediaId: string; phase: "before" | "after"; scenario: Scenario }
  | { kind: "composing"; capture: PanelReviewCapture; position: { x: number; y: number } };

const STAGE_ACTION_BTN =
  "inline-flex h-6 min-h-0 cursor-pointer items-center gap-1 rounded-xs border-0 bg-transparent px-2 text-xs font-medium text-ink-muted transition-colors hover:bg-row-hover hover:text-ink aria-pressed:bg-[color-mix(in_srgb,var(--color-ink)_9%,transparent)] aria-pressed:text-ink disabled:opacity-40 [&>svg]:size-3";

const GALLERY_ARROW =
  "absolute top-1/2 z-[3] grid size-8 -translate-y-1/2 cursor-pointer place-items-center rounded-full border border-line-default bg-chrome/90 text-sm font-medium text-ink shadow-float backdrop-blur-sm transition-[opacity,transform,background-color] duration-150 opacity-75 hover:opacity-100 hover:bg-chrome focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-focus";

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
        ?.scrollIntoView({ inline: "nearest", block: "nearest", behavior: "smooth" });
    },
    { defer: true },
  );

  return (
    <Show when={props.scenarios.length > 1}>
      <div
        ref={stripEl}
        class="review-filmstrip flex min-w-0 max-w-full snap-x snap-mandatory flex-nowrap items-stretch gap-2 overflow-x-auto scroll-px-1 py-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        role="listbox"
        aria-label={t("workspace.evidenceFilmstripAria")}
      >
        <For each={props.scenarios} keyed={(s) => s.id}>
          {(sc) => {
            const alertDot = () =>
              sc().status === "failed"
                ? "bg-danger"
                : sc().status === "unverified"
                  ? "bg-warning"
                  : sc().status === null
                    ? "bg-river-deep animate-pulse"
                    : undefined;
            const thumbID = () => sc().afterMediaId ?? sc().beforeMediaId;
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
                    ? "border-river-deep bg-chrome text-ink shadow-xs ring-1 ring-river-deep/25"
                    : "border-line-subtle bg-subpane/60 text-ink-muted hover:border-line-default hover:bg-subpane hover:text-ink",
                ]}
                onClick={() => props.onSelectScenario(sc())}
              >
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
                <div class="flex min-w-0 flex-1 items-center gap-1.5">
                  <Show when={alertDot()}>
                    {(dot) => (
                      <span class={`size-1.5 flex-none rounded-full ${dot()}`} aria-hidden="true" />
                    )}
                  </Show>
                  <span class="min-w-0 truncate text-xs font-medium">{sc().title}</span>
                </div>
              </button>
            );
          }}
        </For>
      </div>
    </Show>
  );
}

type NormalizedBox = { left: number; top: number; width: number; height: number };
const FULL_BOX: NormalizedBox = { left: 0, top: 0, width: 1, height: 1 };

function containedImageBox(
  frameW: number,
  frameH: number,
  naturalW: number,
  naturalH: number,
): NormalizedBox {
  if (frameW <= 0 || frameH <= 0 || naturalW <= 0 || naturalH <= 0) return FULL_BOX;
  const frameRatio = frameW / frameH;
  const imageRatio = naturalW / naturalH;
  if (Math.abs(frameRatio - imageRatio) < 0.005) return FULL_BOX;
  if (imageRatio > frameRatio) {
    const height = frameRatio / imageRatio;
    return { left: 0, top: (1 - height) / 2, width: 1, height };
  }
  const width = imageRatio / frameRatio;
  return { left: (1 - width) / 2, top: 0, width, height: 1 };
}

function FloatingPinSurface(props: {
  position: { x: number; y: number };
  onDismiss: () => void;
  children: JSX.Element;
}) {
  let host: HTMLDivElement | undefined;
  onSettled(() => {
    if (!host) return;
    return bindSurfaceLayer(host, {
      onDismiss: props.onDismiss,
      closeOnFocusOut: false,
      autoFocus: false,
    });
  });
  return (
    <div
      ref={host}
      class="review-composer-placement is-floating absolute z-30 w-[23rem] max-w-[calc(100%-var(--space-6))] max-[780px]:static max-[780px]:w-full"
      style={{ left: `${props.position.x}px`, top: `${props.position.y}px` }}
    >
      {props.children}
    </div>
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
  const effectivePhase = createMemo<EvidenceStageMode>(() => {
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

  const [imageSize, setImageSize] = createSignal<{ w: number; h: number }>({ w: 0, h: 0 });
  const imageBox = createMemo(() => containedImageBox(16, 9, imageSize().w, imageSize().h));

  createChangeEffect(
    () => `${props.changeID}:${activeScenario()?.id ?? ""}:${effectivePhase()}`,
    () => {
      setPin({ kind: "idle" });
      setPinBody("");
      setImageSize({ w: 0, h: 0 });
    },
    { defer: true },
  );

  // Quietly warm browser cache for adjacent scenarios and the alternate Before/After shot
  // so gallery arrows, ArrowLeft/ArrowRight, and Show before switch instantaneously.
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
    } else if ((e.key === "b" || e.key === "B") && hasBeforeAfter()) {
      e.preventDefault();
      props.onSelectPhase(effectivePhase() === "before" ? "after" : "before");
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
    <div class="evidence-deck flex min-w-0 flex-col gap-2.5">
      <Show when={activeScenario()}>
        {(sc) => {
          const alertLabel = () =>
            sc().status === "failed"
              ? t("workspace.evidenceStatusFailed")
              : sc().status === "unverified"
                ? t("workspace.evidenceStatusUnverified")
                : sc().status === null
                  ? t("workspace.evidenceStatusRunning")
                  : undefined;
          return (
            <div class="flex min-w-0 flex-col gap-2">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <div class="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                  <span class="min-w-0 truncate text-xs font-medium text-ink-muted">
                    {sc().title}
                  </span>
                  <Show when={alertLabel()}>
                    {(label) => (
                      <span
                        class={`rounded-pill px-2 py-0.5 text-[11px] font-medium ${sc().status === "failed" ? "bg-danger-surface text-danger" : "bg-warning-soft text-warning"}`}
                      >
                        {label()}
                      </span>
                    )}
                  </Show>
                </div>
                <div class="flex flex-none items-center gap-1.5">
                  <Show when={hasBeforeAfter()}>
                    <button
                      type="button"
                      class={STAGE_ACTION_BTN}
                      aria-pressed={effectivePhase() === "before" ? "true" : "false"}
                      onClick={() =>
                        props.onSelectPhase(effectivePhase() === "before" ? "after" : "before")
                      }
                    >
                      {t(
                        effectivePhase() === "before"
                          ? "workspace.evidenceShowAfter"
                          : "workspace.evidenceShowBefore",
                      )}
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
                  <Show when={!props.readOnly && activeMediaID()}>
                    <Button
                      variant={pin().kind === "pinning" ? "primary" : "quiet"}
                      size="xs"
                      class="review-comment-fab h-7 min-h-7 px-2.5 text-xs"
                      disabled={props.busy}
                      aria-pressed={pin().kind === "pinning" ? "true" : "false"}
                      onClick={startPinning}
                    >
                      <Icon name="comment" />
                      <span>
                        {t(
                          pin().kind === "pinning" ? "common.cancel" : "workspace.recordingComment",
                        )}
                      </span>
                      <Show when={pin().kind !== "pinning"}>
                        <kbd class="rounded-[3px] border border-current/25 px-1 font-mono text-[10px] leading-none opacity-65">
                          C
                        </kbd>
                      </Show>
                    </Button>
                  </Show>
                </div>
              </div>

              <Show when={activeMediaID()}>
                {(mediaID) => (
                  <div class="evidence-screenshot-frame group/stage relative aspect-video w-full overflow-hidden rounded-md border border-line-subtle bg-chrome">
                    <img
                      src={reviewMediaURL(props.changeID, mediaID())}
                      alt={`${sc().title} (${effectivePhase()})`}
                      decoding="async"
                      class="block h-full w-full object-contain"
                      draggable={false}
                      onLoad={(e) =>
                        setImageSize({
                          w: e.currentTarget.naturalWidth,
                          h: e.currentTarget.naturalHeight,
                        })
                      }
                    />
                    <Show when={props.view.scenarios.length > 1 && pin().kind === "idle"}>
                      <button
                        type="button"
                        class={`${GALLERY_ARROW} start-2.5`}
                        aria-label={t("workspace.evidencePrevAria")}
                        onClick={() => stepScenario(-1)}
                      >
                        ‹
                      </button>
                      <button
                        type="button"
                        class={`${GALLERY_ARROW} end-2.5`}
                        aria-label={t("workspace.evidenceNextAria")}
                        onClick={() => stepScenario(1)}
                      >
                        ›
                      </button>
                    </Show>
                    <div
                      class="pointer-events-none absolute"
                      style={{
                        left: `${imageBox().left * 100}%`,
                        top: `${imageBox().top * 100}%`,
                        width: `${imageBox().width * 100}%`,
                        height: `${imageBox().height * 100}%`,
                      }}
                    >
                      <For each={visiblePins()} keyed={(e) => e.item.id}>
                        {(e) => (
                          <button
                            type="button"
                            class="pointer-events-auto absolute z-[2] grid size-7 min-h-0 -translate-x-1/2 -translate-y-1/2 cursor-pointer place-items-center rounded-[50%_50%_50%_3px] border-2 border-ink-inverse bg-river-deep text-xs font-medium text-ink-inverse"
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
                            class="pointer-events-auto absolute inset-0 z-[2] w-full cursor-crosshair border-0 bg-transparent"
                            aria-label={t("workspace.evidenceChoosePointAria")}
                            onClick={(e) => {
                              const r = e.currentTarget.getBoundingClientRect();
                              const norm = (c: number, start: number, sz: number) =>
                                e.detail === 0
                                  ? 0.5
                                  : Math.max(0, Math.min(0.999, (c - start) / sz));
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
                  </div>
                )}
              </Show>

              <EvidenceScenarioFilmstrip
                changeID={props.changeID}
                scenarios={props.view.scenarios}
                selectedScenario={activeScenario()?.id ?? ""}
                onSelectScenario={(s) => props.onSelectScenario(s.id)}
              />

              <Show
                when={sc().status === "failed" || sc().status === "unverified"}
                fallback={
                  <Show when={sc().observed || sc().expected}>
                    <p class="m-0 pt-0.5 text-xs leading-relaxed text-ink-muted">
                      {sc().observed || sc().expected}
                    </p>
                  </Show>
                }
              >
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
                      {sc().observed || t("workspace.recordingCheckFlowManually")}
                    </p>
                  </div>
                </div>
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
          <FloatingPinSurface
            position={st().position}
            onDismiss={() => {
              if (props.busy) return;
              setPinBody("");
              setPin({ kind: "idle" });
            }}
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
          </FloatingPinSurface>
        )}
      </Show>
    </div>
  );
}
