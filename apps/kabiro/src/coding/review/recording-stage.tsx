import { createMemo, createSignal, For, onCleanup, onSettled, Show } from "solid-js";
import type { ReviewFeedback, VisualReview } from "#domain/review";
import { t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Icon } from "../../app/ui/icon";
import { createChangeEffect } from "../../shared/change-effect";
import { ReviewComposer } from "./feedback-item";
import {
  evaluateFocusCamera,
  focusTransformStyle,
  hasFocusCues,
  prepareFocusCues,
  projectFocusPoint,
  unprojectFocusPoint,
} from "./focus-camera";
import {
  calculatePopoverPosition,
  createObjectURL,
  nextPlaybackSpeed,
  type PanelReviewCapture,
  type ReviewPlaybackSpeed,
  resolveInitialPlayheadSeconds,
  reviewMediaURL,
  reviewTime,
  shouldPreservePausedScenario,
  timedScenarios,
} from "./panel-state";

type PinState =
  | { kind: "idle" }
  | { kind: "pinning"; capture: PanelReviewCapture }
  | { kind: "composing"; capture: PanelReviewCapture; position: { x: number; y: number } };

type TimelinePin = {
  readonly item: ReviewFeedback;
  readonly index: number;
  readonly seconds: number;
};

const PILL =
  "inline-flex min-h-0 items-center justify-center h-6 px-2 rounded-xs border-0 bg-transparent text-ink-muted text-xs font-medium whitespace-nowrap cursor-pointer hover:bg-row-hover hover:text-ink disabled:opacity-40 [&>svg]:size-3";
const MARKS = {
  passed: "✓ text-success",
  failed: "✕ text-danger",
  unverified: "○ text-warning",
  unfinished: "● text-river-deep",
} as const;

export function RecordingScenarioSummary(props: {
  view: VisualReview;
  selectedScenario: string;
  onSelectScenario(scenario: VisualReview["scenarios"][number]): void;
}) {
  const active = () => props.view.scenarios.find((s) => s.id === props.selectedScenario);
  const note = () => {
    const s = active();
    if (!s || s.status === "passed") return undefined;
    const raw = (s.observed || s.expected || "").replace(/\s+/g, " ").trim();
    return raw
      ? raw.slice(0, 140)
      : s.status === "unverified"
        ? t("workspace.recordingCheckFlowManually")
        : undefined;
  };
  return (
    <Show when={props.view.scenarios.length > 0}>
      <div class="mt-0.5 flex min-w-0 flex-col gap-1.5">
        <div class="review-chapter-strip flex w-full min-w-0 flex-nowrap items-center gap-1.5 overflow-x-auto py-0.5">
          <For each={props.view.scenarios} keyed={(s) => s.id}>
            {(sc) => {
              const mark = () => MARKS[sc().status ?? "unfinished"].split(" ");
              return (
                <button
                  type="button"
                  data-scenario-id={sc().id}
                  class="inline-flex min-h-[1.7rem] flex-none cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-xs border-0 bg-[color-mix(in_srgb,var(--color-ink)_4%,transparent)] px-2.5 text-xs font-medium text-ink-muted hover:text-ink aria-pressed:bg-[color-mix(in_srgb,var(--color-ink)_10%,transparent)] aria-pressed:text-ink"
                  aria-pressed={props.selectedScenario === sc().id ? "true" : "false"}
                  onClick={() => props.onSelectScenario(sc())}
                >
                  <span class={mark()[1]} aria-hidden="true">
                    {mark()[0]}
                  </span>
                  <span class="max-w-[18rem] truncate">{sc().title}</span>
                  {sc().observationKind !== "source" &&
                    props.view.recording?.state === "complete" &&
                    sc().hasRecordingPosition !== false && (
                      <span class="tabular-nums text-ink-soft">
                        {reviewTime(sc().startedMs / 1000, true)}
                      </span>
                    )}
                </button>
              );
            }}
          </For>
        </div>
        {note() && (
          <p class="m-0 rounded-sm bg-subpane px-2.5 py-1.5 text-xs text-ink-muted" role="note">
            <strong class={active()?.status === "failed" ? "text-danger" : "text-warning"}>
              {t(
                active()?.status === "failed"
                  ? "workspace.recordingFailedPrefix"
                  : "workspace.recordingCheckManuallyPrefix",
              )}
            </strong>{" "}
            {note()}
          </p>
        )}
      </div>
    </Show>
  );
}

function RecordingTimeline(props: {
  playhead: number;
  duration: number;
  disabled: boolean;
  chapters: readonly VisualReview["scenarios"][number][];
  pins: readonly TimelinePin[];
  onSeek(seconds: number): void;
  onFocusPin(pin: TimelinePin): void;
}) {
  const [hoverFrac, setHoverFrac] = createSignal<number | undefined>();
  const [scrubbing, setScrubbing] = createSignal(false);
  let railEl: HTMLDivElement | undefined;

  const pctFor = (sec: number) =>
    props.duration > 0 ? Math.max(0, Math.min(100, (sec / props.duration) * 100)) : 0;
  const fracFromClientX = (clientX: number) => {
    const rect = railEl?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return 0;
    return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  };
  const seekClientX = (clientX: number) => {
    if (props.disabled || props.duration <= 0) return;
    const f = fracFromClientX(clientX);
    setHoverFrac(f);
    props.onSeek(f * props.duration);
  };

  return (
    <div
      ref={railEl}
      role="slider"
      tabindex={props.disabled ? -1 : 0}
      aria-label={t("workspace.playerScrubAria")}
      aria-valuemin={0}
      aria-valuemax={Math.round(props.duration * 10) / 10}
      aria-valuenow={Math.round(props.playhead * 10) / 10}
      aria-valuetext={`${reviewTime(props.playhead)} / ${reviewTime(props.duration)}`}
      aria-disabled={props.disabled ? "true" : undefined}
      class={[
        "group/rail relative flex h-6 min-w-0 flex-1 select-none items-center rounded-xs outline-none focus-visible:ring-2 focus-visible:ring-focus",
        props.disabled ? "opacity-40" : "cursor-pointer",
      ]}
      onPointerDown={(e) => {
        if (props.disabled || props.duration <= 0 || e.button !== 0) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        setScrubbing(true);
        seekClientX(e.clientX);
      }}
      onPointerMove={(e) => {
        if (props.disabled || props.duration <= 0) return;
        if (scrubbing()) seekClientX(e.clientX);
        else setHoverFrac(fracFromClientX(e.clientX));
      }}
      onPointerUp={(e) => {
        if (!scrubbing()) return;
        setScrubbing(false);
        if (e.currentTarget.hasPointerCapture(e.pointerId))
          e.currentTarget.releasePointerCapture(e.pointerId);
      }}
      onPointerCancel={() => setScrubbing(false)}
      onPointerLeave={() => {
        if (!scrubbing()) setHoverFrac(undefined);
      }}
      onKeyDown={(e) => {
        if (props.disabled || props.duration <= 0) return;
        const step = e.shiftKey ? 1 : 5;
        if (e.key === "ArrowLeft") {
          e.preventDefault();
          props.onSeek(props.playhead - step);
        } else if (e.key === "ArrowRight") {
          e.preventDefault();
          props.onSeek(props.playhead + step);
        } else if (e.key === "Home") {
          e.preventDefault();
          props.onSeek(0);
        } else if (e.key === "End") {
          e.preventDefault();
          props.onSeek(props.duration);
        }
      }}
    >
      <div class="relative h-1 w-full rounded-full bg-[color-mix(in_srgb,var(--color-ink)_13%,transparent)] transition-[height] duration-[var(--duration-fast)] ease-standard group-hover/rail:h-1.5">
        <div
          class="absolute inset-y-0 left-0 rounded-full bg-river-deep"
          style={{ width: `${pctFor(props.playhead).toFixed(2)}%` }}
        />
        <Show when={props.duration > 0}>
          <For each={props.chapters} keyed={(s) => s.id}>
            {(sc) => (
              <span
                aria-hidden="true"
                class="pointer-events-none absolute top-1/2 h-2.5 w-0.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-ink-faint/70"
                style={{ left: `${pctFor(sc().startedMs / 1000).toFixed(2)}%` }}
              />
            )}
          </For>
          <For each={props.pins} keyed={(p) => p.item.id}>
            {(pin) => (
              <button
                type="button"
                class="absolute top-1/2 z-[2] size-2.5 min-h-0 -translate-x-1/2 -translate-y-1/2 cursor-pointer rounded-full border border-ink-inverse bg-river-deep p-0 transition-transform duration-[var(--duration-fast)] hover:scale-125"
                aria-label={t("workspace.recordingOpenFeedbackAria", { index: pin().index + 1 })}
                style={{ left: `${pctFor(pin().seconds).toFixed(2)}%` }}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  props.onFocusPin(pin());
                }}
              />
            )}
          </For>
        </Show>
        <span
          aria-hidden="true"
          class={[
            "pointer-events-none absolute top-1/2 size-3 -translate-x-1/2 -translate-y-1/2 rounded-full bg-river-deep shadow-xs ring-2 ring-ink-inverse transition-opacity duration-[var(--duration-fast)]",
            scrubbing()
              ? "opacity-100"
              : "opacity-0 group-hover/rail:opacity-100 group-focus-visible/rail:opacity-100",
          ]}
          style={{ left: `${pctFor(props.playhead).toFixed(2)}%` }}
        />
      </div>
      <Show when={props.duration > 0 ? hoverFrac() : undefined}>
        {(frac) => (
          <span
            aria-hidden="true"
            class="pointer-events-none absolute -top-6 z-[3] -translate-x-1/2 rounded-xs border border-line-subtle bg-popover px-1.5 py-0.5 font-mono text-[10px] leading-none tabular-nums text-ink shadow-xs"
            style={{ left: `${Math.max(5, Math.min(95, frac() * 100)).toFixed(2)}%` }}
          >
            {reviewTime(frac() * props.duration)}
          </span>
        )}
      </Show>
    </div>
  );
}

async function captureFrame(
  video: HTMLVideoElement | undefined,
  rec: NonNullable<VisualReview["recording"]> | undefined,
  onError: (msg: string) => void,
): Promise<PanelReviewCapture | undefined> {
  if (!video || !rec) return undefined;
  video.pause();
  if (video.seeking || !video.videoWidth || !video.videoHeight)
    return void onError(t("workspace.recordingWaitForVideo"));
  const canvas = document.createElement("canvas");
  const scale = Math.min(1, 1600 / Math.max(video.videoWidth, video.videoHeight));
  [canvas.width, canvas.height] = [
    Math.max(1, Math.round(video.videoWidth * scale)),
    Math.max(1, Math.round(video.videoHeight * scale)),
  ];
  canvas.getContext("2d")?.drawImage(video, 0, 0, canvas.width, canvas.height);
  const timestampMs = Math.round(video.currentTime * 1000);
  const frame = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/jpeg", 0.8));
  if (!frame) return void onError(t("workspace.recordingFrameNotLoaded"));
  return {
    id: crypto.randomUUID(),
    frame,
    context: { source: "recording", recordingId: rec.id, timestampMs },
    timestampMs,
    page: `QA ${rec.commitSha.slice(0, 8)}`,
  };
}

export function RecordingStage(props: {
  changeID: string;
  view: VisualReview;
  readOnly: boolean;
  busy: boolean;
  active: boolean;
  onRegisterSeek?(seek: ((seconds: number, scroll?: boolean) => void) | undefined): void;
  stageShell?: () => HTMLDivElement | undefined;
  onSubmitFeedback(body: string, capture: PanelReviewCapture): Promise<boolean>;
  onFocusFeedback(item: ReviewFeedback): void;
  onError(message: string): void;
}) {
  const recId = createMemo(() => props.view.recording?.id);
  const [status, setStatus] = createSignal<"loading" | "ready" | "failed">("loading");
  const [playing, setPlaying] = createSignal(false);
  const [playhead, setPlayhead] = createSignal(0);
  const [mediaDuration, setMediaDuration] = createSignal(0);
  const [speed, setSpeed] = createSignal<ReviewPlaybackSpeed>(1);
  const [focusOn, setFocusOn] = createSignal(true);
  const [reducedMotion, setReducedMotion] = createSignal(false);
  const [selectedScenario, setSelectedScenario] = createSignal("");
  const [pin, setPin] = createSignal<PinState>({ kind: "idle" });
  const [pinBody, setPinBody] = createSignal("");
  const [videoEl, setVideoEl] = createSignal<HTMLVideoElement | undefined>();
  let video: HTMLVideoElement | undefined;
  let stageEl: HTMLDivElement | undefined;

  onSettled(() => {
    const mq = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    if (!mq) return;
    setReducedMotion(mq.matches);
    const onChange = (e: MediaQueryListEvent) => setReducedMotion(e.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  });

  createChangeEffect(
    recId,
    () => {
      setStatus("loading");
      setPlaying(false);
      setPlayhead(0);
      setMediaDuration(0);
      setSelectedScenario("");
      setPin({ kind: "idle" });
      setPinBody("");
    },
    { defer: true },
  );
  const frameURL = createObjectURL(() =>
    pin().kind === "idle"
      ? undefined
      : (pin() as Extract<PinState, { capture: PanelReviewCapture }>).capture.frame,
  );
  createChangeEffect(
    () => [videoEl(), recId() ? reviewMediaURL(props.changeID, recId() as string) : ""] as const,
    ([el, src]) => {
      if (!el?.isConnected) return;
      if (src && el.getAttribute("src") !== src) {
        el.src = src;
        el.load();
      } else if (!src && el.hasAttribute("src")) {
        el.removeAttribute("src");
        el.load();
      }
    },
  );

  const sortedCues = createMemo(() => prepareFocusCues(props.view.cues));
  const canFocus = createMemo(() => hasFocusCues(sortedCues()));
  const camera = createMemo(() =>
    evaluateFocusCamera(sortedCues(), playhead() * 1000, focusOn() && canFocus(), reducedMotion()),
  );
  const durationSec = createMemo(() => {
    const md = mediaDuration();
    if (md > 0 && Number.isFinite(md)) return md;
    return Math.max(0, (props.view.recording?.durationMs ?? 0) / 1000);
  });

  const timed = createMemo(() => timedScenarios(props.view.scenarios));
  const timelinePins = createMemo<TimelinePin[]>(() =>
    props.view.feedback.flatMap((item, index) => {
      const a = item.annotation;
      return a?.source === "recording" && a.recordingId === recId()
        ? [{ item, index, seconds: a.timestampMs / 1000 }]
        : [];
    }),
  );
  const scenarioIdAt = (sec: number) =>
    timed().findLast((i) => i.startedMs <= sec * 1000)?.id ?? "";
  const visiblePins = createMemo(() => {
    if (pin().kind === "pinning") return [];
    const pose = camera().pose;
    return props.view.feedback.flatMap((item, index) => {
      const a = item.annotation;
      if (
        a?.source !== "recording" ||
        a.recordingId !== recId() ||
        !a.region ||
        Math.abs(a.timestampMs / 1000 - playhead()) > 0.35
      )
        return [];
      const pt = projectFocusPoint(pose, a.region.x, a.region.y);
      return [{ item, index, x: pt.x, y: pt.y }];
    });
  });

  const syncPlayhead = () => {
    if (!video) return;
    const cur = video.currentTime ?? 0;
    setPlayhead(cur);
    const sel = props.view.scenarios.find((s) => s.id === selectedScenario());
    if (!video.paused || !shouldPreservePausedScenario(sel, cur))
      setSelectedScenario(scenarioIdAt(cur));
  };

  createChangeEffect(
    () => playing() && props.active && status() === "ready",
    (running) => {
      if (!running) return;
      let rafId = 0;
      const tick = () => {
        if (!video || video.paused || video.ended) return;
        syncPlayhead();
        rafId = requestAnimationFrame(tick);
      };
      rafId = requestAnimationFrame(tick);
      return () => cancelAnimationFrame(rafId);
    },
  );

  const seek = (seconds: number, scenarioID?: string) => {
    if (!video) return;
    if (pin().kind === "pinning") setPin({ kind: "idle" });
    const max = durationSec();
    const clamped = Math.max(0, max > 0 ? Math.min(max, seconds) : seconds);
    video.currentTime = clamped;
    setPlayhead(clamped);
    setSelectedScenario(scenarioID ?? scenarioIdAt(clamped));
  };
  const togglePlay = () => {
    if (!video || status() !== "ready" || pin().kind === "pinning") return;
    if (video.paused || video.ended) {
      if (video.ended) video.currentTime = 0;
      void video.play().catch(() => {});
    } else {
      video.pause();
    }
  };
  const handleStageKeyDown = (e: KeyboardEvent) => {
    if (status() !== "ready" || pin().kind !== "idle" || e.metaKey || e.ctrlKey || e.altKey) return;
    const target = e.target as HTMLElement | null;
    if (
      target &&
      (/^(INPUT|TEXTAREA|SELECT|BUTTON)$/.test(target.tagName) ||
        target.isContentEditable ||
        target.getAttribute("role") === "slider")
    )
      return;
    if (e.key === " " || e.key === "k") {
      e.preventDefault();
      togglePlay();
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      seek(playhead() - (e.shiftKey ? 1 : 5));
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      seek(playhead() + (e.shiftKey ? 1 : 5));
    } else if ((e.key === "f" || e.key === "F") && canFocus()) {
      e.preventDefault();
      setFocusOn((v) => !v);
    }
  };

  onSettled(() => {
    const el = stageEl;
    if (!el) return;
    el.addEventListener("keydown", handleStageKeyDown);
    return () => el.removeEventListener("keydown", handleStageKeyDown);
  });

  props.onRegisterSeek?.((seconds, scroll) => {
    video?.pause();
    seek(seconds);
    if (scroll) video?.scrollIntoView({ block: "nearest" });
  });
  createChangeEffect(
    () => props.active,
    (active) => {
      if (!active) {
        video?.pause();
        setPlaying(false);
      }
    },
  );
  onCleanup(() => {
    video?.pause();
    props.onRegisterSeek?.(undefined);
  });

  return (
    <div ref={stageEl} class="review-recording min-w-0 outline-none" tabindex="-1">
      <div class="group/stage relative overflow-hidden rounded-md border border-line-subtle bg-[color-mix(in_srgb,var(--color-ink)_3%,transparent)]">
        <div
          class="relative origin-top-left will-change-transform"
          data-focus-zoom={camera().pose.scale > 1.0005 ? "active" : "idle"}
          style={{ transform: focusTransformStyle(camera().pose) }}
        >
          <video
            ref={(el) => {
              video = el;
              setVideoEl(el);
            }}
            class="block h-auto w-full cursor-pointer rounded-sm"
            preload="metadata"
            playsinline
            muted
            aria-label={t("workspace.recordingTitle")}
            onClick={() => {
              if (pin().kind === "idle") togglePlay();
            }}
            onPlay={() => {
              if (video) video.playbackRate = speed();
              setPlaying(true);
            }}
            onPause={() => {
              setPlaying(false);
              syncPlayhead();
            }}
            onEnded={() => {
              setPlaying(false);
              syncPlayhead();
            }}
            onLoadedData={() => {
              if (video) {
                video.playbackRate = speed();
                if (Number.isFinite(video.duration) && video.duration > 0)
                  setMediaDuration(video.duration);
                const init =
                  video.currentTime === 0 ? resolveInitialPlayheadSeconds(props.view.scenarios) : 0;
                if (init > 0 && (!Number.isFinite(video.duration) || init < video.duration))
                  video.currentTime = init;
              }
              setPlayhead(video?.currentTime ?? 0);
              if (!selectedScenario()) setSelectedScenario(scenarioIdAt(video?.currentTime ?? 0));
              setStatus("ready");
            }}
            onDurationChange={() => {
              if (video && Number.isFinite(video.duration) && video.duration > 0)
                setMediaDuration(video.duration);
            }}
            onSeeked={syncPlayhead}
            onTimeUpdate={syncPlayhead}
            onError={() => {
              setPlaying(false);
              setStatus("failed");
            }}
          >
            <track kind="captions" />
            {t("workspace.recordingUnsupported")}
          </video>
          <Show when={camera().ripple}>
            {(rp) => (
              <span
                aria-hidden="true"
                class="pointer-events-none absolute z-[1] size-7 rounded-full border-2 border-river-deep bg-river-deep/15"
                style={{
                  left: `${rp().x * 100}%`,
                  top: `${rp().y * 100}%`,
                  transform: `translate(-50%, -50%) scale(${(0.55 + rp().progress * 1.15).toFixed(3)})`,
                  opacity: String((1 - rp().progress).toFixed(3)),
                }}
              />
            )}
          </Show>
        </div>
        <Show when={!playing() && status() === "ready" && pin().kind === "idle"}>
          <span
            aria-hidden="true"
            class="pointer-events-none absolute top-1/2 left-1/2 z-[1] grid size-11 -translate-x-1/2 -translate-y-1/2 place-items-center rounded-full border border-glass-border-strong bg-chrome/90 text-ink opacity-0 shadow-float transition-opacity duration-[var(--duration-fast)] ease-standard group-hover/stage:opacity-100 [&_svg]:size-4"
          >
            <Icon name="play" />
          </span>
        </Show>
        <For each={visiblePins()} keyed={(e) => e.item.id}>
          {(e) => (
            <button
              type="button"
              class="absolute z-[2] grid size-8 -translate-x-1/2 -translate-y-1/2 place-items-center rounded-[50%_50%_50%_3px] border-2 border-ink-inverse bg-river-deep text-xs font-medium text-ink-inverse"
              aria-label={t("workspace.recordingOpenFeedbackAria", { index: e().index + 1 })}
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
              ? (pin() as Extract<PinState, { kind: "pinning" }>).capture
              : undefined
          }
        >
          {(cap) => (
            <button
              type="button"
              class="absolute inset-0 z-[2] w-full cursor-crosshair border-0 bg-transparent"
              aria-label={t("workspace.recordingChoosePointAria")}
              onKeyDown={(e) => e.key === "Escape" && setPin({ kind: "idle" })}
              onClick={(e) => {
                const r = e.currentTarget.getBoundingClientRect();
                const norm = (c: number, s: number, sz: number) =>
                  e.detail === 0 ? 0.5 : Math.max(0, Math.min(0.999, (c - s) / sz));
                const [sx, sy] = [norm(e.clientX, r.x, r.width), norm(e.clientY, r.y, r.height)];
                const { x, y } = unprojectFocusPoint(camera().pose, sx, sy);
                setPin({
                  kind: "composing",
                  capture: { ...cap(), region: { x, y, width: 0.001, height: 0.001 } },
                  position: calculatePopoverPosition(
                    props.stageShell?.()?.getBoundingClientRect(),
                    r,
                    sx,
                    sy,
                  ),
                });
              }}
            >
              <span class="absolute start-3 top-3 rounded-sm border border-line-subtle bg-popover px-3 py-1.5 text-xs font-medium text-ink shadow-float">
                {t("workspace.recordingClickToPin")}
              </span>
            </button>
          )}
        </Show>
      </div>
      <div class="grid min-w-0 gap-2 pt-2">
        <div class="review-transport flex min-w-0 items-center gap-2">
          <button
            type="button"
            class={`w-6 flex-none px-0 text-ink ${PILL}`}
            aria-label={t(playing() ? "workspace.playerPauseAria" : "workspace.playerPlayAria")}
            disabled={status() !== "ready" || pin().kind === "pinning"}
            onClick={togglePlay}
          >
            <Icon name={playing() ? "pause" : "play"} />
          </button>
          <span class="flex-none font-mono text-[11px] tabular-nums text-ink-muted">
            {reviewTime(playhead())}
            <Show when={durationSec() > 0}>
              <span class="text-ink-faint"> / {reviewTime(durationSec())}</span>
            </Show>
          </span>
          <RecordingTimeline
            playhead={playhead()}
            duration={durationSec()}
            disabled={status() !== "ready" || durationSec() <= 0 || pin().kind === "pinning"}
            chapters={timed()}
            pins={timelinePins()}
            onSeek={(sec) => seek(sec)}
            onFocusPin={(p) => {
              video?.pause();
              seek(p.seconds);
              props.onFocusFeedback(p.item);
            }}
          />
          <div class="flex flex-none items-center gap-1">
            <Show when={canFocus()}>
              <button
                type="button"
                class={`${PILL} aria-pressed:bg-[color-mix(in_srgb,var(--color-ink)_8%,transparent)] aria-pressed:text-ink`}
                aria-label={t("workspace.playerFocusZoomAria")}
                aria-pressed={focusOn() ? "true" : "false"}
                disabled={status() !== "ready" || pin().kind === "pinning"}
                onClick={() => setFocusOn((v) => !v)}
              >
                {t("workspace.playerFocusZoom")}
              </button>
            </Show>
            <button
              type="button"
              class={`tabular-nums ${PILL}`}
              aria-label={t("workspace.playerSpeedAria", { speed: speed() })}
              disabled={status() !== "ready" || pin().kind === "pinning"}
              onClick={() => {
                const next = nextPlaybackSpeed(speed());
                setSpeed(next);
                if (video) video.playbackRate = next;
              }}
            >
              {speed()}×
            </button>
            {!props.readOnly && (
              <button
                type="button"
                class={`review-comment-fab gap-1 ${PILL} text-ink aria-pressed:bg-ink aria-pressed:text-ink-inverse`}
                disabled={status() !== "ready" || props.busy}
                aria-pressed={pin().kind === "pinning" ? "true" : "false"}
                onClick={async () => {
                  if (pin().kind === "pinning") return setPin({ kind: "idle" });
                  const cap = await captureFrame(
                    video,
                    props.view.recording ?? undefined,
                    props.onError,
                  );
                  if (cap) setPin({ kind: "pinning", capture: cap });
                }}
              >
                <Icon name="comment" />
                {t(pin().kind === "pinning" ? "common.cancel" : "workspace.recordingComment")}
              </button>
            )}
          </div>
        </div>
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
                source={t("workspace.feedbackVideoTime", {
                  time: reviewTime((st().capture.timestampMs ?? 0) / 1000, true),
                })}
                image={st().capture.frame ? frameURL() || undefined : undefined}
                onBody={setPinBody}
                active={props.active}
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
        <RecordingScenarioSummary
          view={props.view}
          selectedScenario={selectedScenario()}
          onSelectScenario={(sc) => {
            const untimed = sc.observationKind === "source" || sc.hasRecordingPosition === false;
            if (untimed) video?.pause();
            setSelectedScenario(sc.id);
            if (video && !untimed) seek(sc.startedMs / 1000, sc.id);
          }}
        />
      </div>
      {status() === "failed" && (
        <p role="alert" class="text-danger">
          {t("workspace.recordingVideoFailed")}{" "}
          <Button
            variant="quiet"
            size="md"
            onClick={() => {
              setStatus("loading");
              video?.load();
            }}
          >
            {t("workspace.recordingRetryVideo")}
          </Button>
        </p>
      )}
    </div>
  );
}
