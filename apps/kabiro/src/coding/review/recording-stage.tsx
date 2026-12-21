import { createMemo, createSignal, For, onSettled, Show } from "solid-js";
import type { ReviewFeedback, VisualReview } from "#domain/review";
import { type TranslationKey, t } from "../../app/i18n/client";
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
  readPlaybackSpeed,
  resolveInitialPlayheadSeconds,
  reviewMediaURL,
  reviewTime,
  shouldPreservePausedScenario,
  timedScenarios,
  writePlaybackSpeed,
} from "./panel-state";

const TRANSPORT_BTN = "bare-icon size-8 flex-none pointer-coarse:size-[var(--touch-target)]";
const TRANSPORT_PILL =
  "inline-flex items-center justify-center h-6 px-2 rounded-xs border-0 bg-transparent text-ink-muted font-sans text-xs font-medium leading-none whitespace-nowrap cursor-pointer transition-colors hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] hover:text-ink aria-pressed:bg-[color-mix(in_srgb,var(--color-ink)_9%,transparent)] aria-pressed:text-ink disabled:opacity-40 disabled:cursor-default pointer-coarse:min-h-[var(--touch-target)]";
const SCENARIO_META: Record<
  "passed" | "failed" | "unverified" | "unfinished",
  readonly [TranslationKey, string, string]
> = {
  passed: ["workspace.recordingScenarioStatusPassed", "✓", "text-success"],
  failed: ["common.chatActivityFailed", "✕", "text-danger"],
  unverified: ["workspace.recordingCheckManually", "○", "text-warning"],
  unfinished: [
    "workspace.recordingScenarioStatusInProgress",
    "●",
    "text-river-deep animate-pulse text-[9px]",
  ],
};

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
    const first = raw.split(/(?<=[.!?])\s+/)[0] ?? raw;
    return raw
      ? first.length > 140
        ? `${first.slice(0, 137).trimEnd()}…`
        : first
      : s.status === "unverified"
        ? t("workspace.recordingCheckFlowManually")
        : undefined;
  };
  return (
    <Show when={props.view.scenarios.length > 0}>
      <div class="review-chapter-strip-wrap mt-0.5 flex min-w-0 flex-col gap-1.5">
        <fieldset
          class="review-chapter-strip m-0 flex w-full min-w-0 max-w-full flex-nowrap items-center gap-1.5 overflow-x-auto border-0 px-0 py-0.5 [scrollbar-width:thin]"
          aria-label={t("workspace.recordingChaptersAria")}
        >
          <legend class="sr-only">{t("workspace.recordingChaptersAria")}</legend>
          <For each={props.view.scenarios} keyed={(s) => s.id}>
            {(sc) => {
              const status = () => sc().status ?? "unfinished";
              const meta = () => SCENARIO_META[status()];
              return (
                <button
                  type="button"
                  data-scenario-id={sc().id}
                  class={`review-chapter-pill is-${status()} inline-flex min-h-[1.7rem] flex-none cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-xs border-0 bg-[color-mix(in_srgb,var(--color-ink)_4%,transparent)] px-2.5 py-0 font-sans text-xs font-medium leading-none text-ink-muted shadow-none transition-colors hover:bg-[color-mix(in_srgb,var(--color-ink)_8%,transparent)] hover:text-ink aria-pressed:bg-[color-mix(in_srgb,var(--color-ink)_10%,transparent)] aria-pressed:text-ink`}
                  aria-pressed={props.selectedScenario === sc().id ? "true" : "false"}
                  title={`${t(meta()[0])} · ${sc().title}`}
                  onClick={() => props.onSelectScenario(sc())}
                >
                  <span
                    class={`review-chapter-mark is-${status()} ${meta()[2]}`}
                    aria-hidden="true"
                  >
                    {meta()[1]}
                  </span>
                  <span class="review-chapter-title max-w-[18rem] overflow-hidden text-ellipsis">
                    {sc().title}
                  </span>
                  {sc().observationKind !== "source" &&
                    props.view.recording?.state === "complete" &&
                    sc().hasRecordingPosition !== false && (
                      <span class="review-chapter-time tabular-nums text-ink-soft">
                        {reviewTime(sc().startedMs / 1000, true)}
                      </span>
                    )}
                  {status() === "unverified" && (
                    <span class="review-chapter-tag text-xs text-warning">
                      {t("workspace.recordingCheckManually")}
                    </span>
                  )}
                </button>
              );
            }}
          </For>
        </fieldset>
        <Show when={note()}>
          {(n) => (
            <p
              class={`review-chapter-note is-${active()?.status ?? "unverified"} m-0 rounded-sm bg-subpane px-2.5 py-1.5 font-sans text-xs leading-[1.4] text-ink-muted`}
              role="note"
            >
              <strong
                class={
                  active()?.status === "failed"
                    ? "text-danger"
                    : active()?.status === "unverified"
                      ? "text-warning"
                      : undefined
                }
              >
                {t(
                  active()?.status === "failed"
                    ? "workspace.recordingFailedPrefix"
                    : "workspace.recordingCheckManuallyPrefix",
                )}
              </strong>{" "}
              {n()}
            </p>
          )}
        </Show>
      </div>
    </Show>
  );
}

async function captureFrame(
  video: HTMLVideoElement | undefined,
  recording: NonNullable<VisualReview["recording"]> | undefined,
  currentId: () => string | undefined,
  onError: (msg: string) => void,
): Promise<PanelReviewCapture | undefined> {
  if (document.fullscreenElement) await document.exitFullscreen().catch(() => undefined);
  if (!video || !recording) return undefined;
  video.pause();
  const source = video.currentSrc;
  if (!video.videoWidth || !video.videoHeight)
    return void onError(t("workspace.recordingWaitForVideo"));
  const canvas = document.createElement("canvas");
  const scale = Math.min(1, 1600 / Math.max(video.videoWidth, video.videoHeight));
  [canvas.width, canvas.height] = [
    Math.max(1, Math.round(video.videoWidth * scale)),
    Math.max(1, Math.round(video.videoHeight * scale)),
  ];
  if (currentId() !== recording.id || video.currentSrc !== source)
    return void onError(t("workspace.recordingChanged"));
  canvas.getContext("2d")?.drawImage(video, 0, 0, canvas.width, canvas.height);
  const timestampMs = Math.round(video.currentTime * 1000);
  const frame = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/jpeg", 0.8));
  if (!frame) return void onError(t("workspace.recordingFrameNotLoaded"));
  return {
    id: crypto.randomUUID(),
    frame,
    context: { source: "recording", recordingId: recording.id, timestampMs },
    timestampMs,
    page: `QA ${recording.commitSha.slice(0, 8)}`,
  };
}

export function RecordingStage(props: {
  changeID: string;
  view: VisualReview;
  readOnly: boolean;
  busy: boolean;
  active: boolean;
  seekRequest?: { seconds: number; scroll?: boolean; nonce: number } | undefined;
  stageShell?: () => HTMLDivElement | undefined;
  onSubmitFeedback(body: string, capture: PanelReviewCapture): Promise<boolean>;
  onFocusFeedback(item: ReviewFeedback): void;
  onError(message: string): void;
  onToggleFullscreen(): void;
}) {
  const recId = createMemo(() => props.view.recording?.id);
  const resetOnRec =
    <T,>(val: T) =>
    () => {
      recId();
      return val;
    };
  const [media, setMedia] = createSignal<{
    kind: "loading" | "ready" | "failed";
    paused: boolean;
    playhead: number;
    duration: number;
    ratio: number;
  }>((p) => {
    recId();
    return {
      kind: "loading",
      paused: true,
      playhead: p?.playhead ?? 0,
      duration: 0,
      ratio: p?.ratio ?? 16 / 9,
    };
  });
  const [speed, setSpeed] = createSignal<ReviewPlaybackSpeed>(readPlaybackSpeed());
  const [focusMode, setFocusMode] = createSignal(true);
  const [reducedMotion, setReducedMotion] = createSignal(
    Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches),
  );
  const [cameraTimeMs, setCameraTimeMs] = createSignal(resetOnRec(0));
  const [selectedScenario, setSelectedScenario] = createSignal(resetOnRec(""));
  const [marking, setMarking] = createSignal<PanelReviewCapture | undefined>(resetOnRec(undefined));
  const [composing, setComposing] = createSignal<
    { capture: PanelReviewCapture; position: { x: number; y: number } } | undefined
  >(resetOnRec(undefined));
  const [pinBody, setPinBody] = createSignal("");
  const [videoEl, setVideoEl] = createSignal<HTMLVideoElement | undefined>(undefined);
  let video: HTMLVideoElement | undefined;
  let commentButton: HTMLButtonElement | undefined;

  const frameURL = createObjectURL(() => composing()?.capture.frame ?? marking()?.frame);
  const videoSrc = createMemo(() =>
    recId() ? reviewMediaURL(props.changeID, recId() as string) : "",
  );
  // Assign <video>.src only after Solid mounts the cloned template node into the live document;
  // setting src on an unattached <template> clone fails Chromium's URL safety check.
  createChangeEffect(
    () => [videoEl(), videoSrc()] as const,
    ([el, src]) => {
      if (!el?.isConnected) return;
      if (src) {
        if (el.getAttribute("src") !== src) {
          el.src = src;
          el.load();
        }
      } else if (el.hasAttribute("src")) {
        el.removeAttribute("src");
        el.load();
      }
    },
  );

  const timed = createMemo(() => timedScenarios(props.view.scenarios));
  const scenarioIdAt = (sec: number) =>
    timed().findLast((i) => i.startedMs <= sec * 1000)?.id ?? "";
  const focusAvailable = createMemo(() => hasFocusCues(props.view.cues));
  const preparedCues = createMemo(() => prepareFocusCues(props.view.cues));
  const camera = createMemo(() =>
    evaluateFocusCamera(
      preparedCues(),
      cameraTimeMs(),
      focusAvailable() && focusMode(),
      reducedMotion(),
      true,
    ),
  );
  const recFeedback = createMemo(() =>
    props.view.feedback.flatMap((item, index) => {
      const a = item.annotation;
      return a?.source === "recording" && a.recordingId === recId()
        ? [{ item, index, sec: a.timestampMs / 1000, region: a.region }]
        : [];
    }),
  );

  createChangeEffect(
    () => !media().paused && focusAvailable() && focusMode() && !reducedMotion(),
    (running) => {
      if (!running) return;
      let frame = 0;
      const tick = () => {
        if (video) setCameraTimeMs(video.currentTime * 1000);
        frame = requestAnimationFrame(tick);
      };
      frame = requestAnimationFrame(tick);
      return () => cancelAnimationFrame(frame);
    },
  );
  createChangeEffect(
    () => props.active,
    (active) => void (!active && video?.pause()),
  );
  onSettled(() => {
    const mq = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    const onMotion = () => setReducedMotion(Boolean(mq?.matches));
    const onHide = () => document.visibilityState === "hidden" && video?.pause();
    mq?.addEventListener?.("change", onMotion);
    document.addEventListener("visibilitychange", onHide);
    return () => {
      mq?.removeEventListener?.("change", onMotion);
      document.removeEventListener("visibilitychange", onHide);
      video?.pause();
    };
  });

  const metrics = () => ({
    ratio: video?.videoHeight ? video.videoWidth / video.videoHeight : undefined,
    duration:
      video && Number.isFinite(video.duration)
        ? video.duration
        : (props.view.recording?.durationMs ?? 0) / 1000,
  });
  const setPaused = (paused: boolean) =>
    setMedia((p) => (p.kind === "ready" ? { ...p, paused } : p));
  const syncPlayhead = () => {
    if (!video) return;
    const cur = video.currentTime ?? 0;
    setMedia((p) => ({ ...p, playhead: cur }));
    setCameraTimeMs(cur * 1000);
    const sel = props.view.scenarios.find((s) => s.id === selectedScenario());
    if (!video.paused || !shouldPreservePausedScenario(sel, cur))
      setSelectedScenario(scenarioIdAt(cur));
  };
  const seek = (seconds: number, scenarioID?: string) => {
    if (!video) return;
    const target = Math.max(0, Math.min(media().duration, seconds));
    video.currentTime = target;
    setMedia((p) => ({ ...p, playhead: target }));
    setCameraTimeMs(target * 1000);
    setSelectedScenario(scenarioID ?? scenarioIdAt(target));
  };
  createChangeEffect(
    () => props.seekRequest,
    (req) => {
      if (!req) return;
      video?.pause();
      seek(req.seconds);
      if (req.scroll) video?.scrollIntoView({ block: "nearest" });
    },
  );

  const togglePlayback = () => {
    if (!video || !media().duration || media().kind === "failed") return;
    if (!video.paused) return void video.pause();
    setSelectedScenario(scenarioIdAt(video.currentTime));
    if (video.ended) seek(0);
    video.playbackRate = speed();
    void video.play().catch(() => props.onError(t("workspace.recordingPlaybackFailed")));
  };
  const handleVideoKeyDown = (e: KeyboardEvent) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const k = e.key.toLowerCase();
    if (e.key === " " || k === "k") {
      e.preventDefault();
      togglePlayback();
    } else if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      e.preventDefault();
      seek(media().playhead + (e.key === "ArrowRight" ? 5 : -5));
    } else if (k === "f") {
      e.preventDefault();
      props.onToggleFullscreen();
    }
  };
  const cancelMarkingOnEscape = (e: KeyboardEvent) => {
    if (e.key !== "Escape" || !marking()) return;
    e.preventDefault();
    e.stopPropagation();
    setMarking(undefined);
    commentButton?.focus();
  };

  const ready = () => media().duration > 0 && media().kind !== "failed";
  const precise = () => media().duration > 0 && media().duration < 10;
  const pos = (sec: number) =>
    `${Math.min(99, Math.max(1, (sec / (media().duration || 1)) * 100))}%`;
  const jump = (dir: -1 | 1) => {
    const ms = media().playhead * 1000;
    const ch =
      dir === 1
        ? timed().find((i) => i.startedMs > ms + 50)
        : timed().findLast((i) => i.startedMs < ms - 50);
    if (ch) seek(ch.startedMs / 1000, ch.id);
    else if (dir === -1) seek(0);
  };
  const hasNextChapter = () =>
    Boolean(timed().at(-1) && (timed().at(-1)?.startedMs ?? 0) > media().playhead * 1000 + 50);

  return (
    <div class="review-recording @container/review-recording min-w-0 group-[.is-fullscreen]/stage:flex group-[.is-fullscreen]/stage:min-h-0 group-[.is-fullscreen]/stage:flex-auto group-[.is-fullscreen]/stage:flex-col">
      <div
        class="review-player group/player min-w-0 group-[.is-fullscreen]/stage:flex group-[.is-fullscreen]/stage:min-h-0 group-[.is-fullscreen]/stage:flex-auto group-[.is-fullscreen]/stage:flex-col"
        style={{ "--review-video-ratio": String(media().ratio) }}
      >
        <div
          class={`review-recording-surface relative overflow-hidden rounded-md border border-line-subtle bg-[color-mix(in_srgb,var(--color-ink)_3%,transparent)] group-[.is-fullscreen]/stage:mx-auto group-[.is-fullscreen]/stage:w-[min(100%,calc((100dvh-15.5rem)*var(--review-video-ratio,1.77778)))] ${marking() ? "is-marking" : ""}`}
        >
          <div
            class="review-camera-viewport relative w-full will-change-transform"
            data-camera-mode={focusAvailable() && focusMode() ? "focus" : "full"}
            data-camera-scale={camera().pose.scale.toFixed(3)}
            style={{ "transform-origin": "0 0", transform: focusTransformStyle(camera().pose) }}
          >
            <video
              ref={(el) => {
                video = el;
                setVideoEl(el);
              }}
              class="block h-auto w-full rounded-sm bg-transparent"
              preload="metadata"
              playsinline
              muted
              aria-label={t("workspace.recordingTitle")}
              tabindex="0"
              onClick={togglePlayback}
              onKeyDown={handleVideoKeyDown}
              onPlay={() => {
                if (video) video.playbackRate = speed();
                setPaused(false);
              }}
              onPause={() => setPaused(true)}
              onEnded={() => setPaused(true)}
              onLoadedMetadata={() => {
                const m = metrics();
                setMedia((p) => ({ ...p, duration: m.duration, ratio: m.ratio ?? p.ratio }));
              }}
              onLoadedData={() => {
                const m = metrics();
                if (video) {
                  video.playbackRate = speed();
                  if (video.currentTime === 0) {
                    const initial = resolveInitialPlayheadSeconds(props.view.scenarios);
                    if (initial > 0 && initial < m.duration) video.currentTime = initial;
                  }
                }
                const init = video?.currentTime ?? 0;
                setCameraTimeMs(init * 1000);
                if (!selectedScenario()) setSelectedScenario(scenarioIdAt(init));
                setMedia((p) => ({
                  kind: "ready",
                  paused: p.kind === "ready" ? p.paused : true,
                  playhead: init,
                  duration: m.duration,
                  ratio: m.ratio ?? p.ratio,
                }));
              }}
              onSeeked={syncPlayhead}
              onError={() => setMedia((p) => ({ ...p, kind: "failed", paused: true }))}
              onTimeUpdate={syncPlayhead}
            >
              <track kind="captions" />
              {t("workspace.recordingUnsupported")}
            </video>
          </div>
          <Show when={camera().ripple}>
            {(ripple) => {
              const pt = () => projectFocusPoint(camera().pose, ripple().x, ripple().y);
              return (
                <span
                  class="review-camera-ripple pointer-events-none absolute z-[1] size-9 rounded-pill border-2 border-river-deep bg-[color-mix(in_srgb,var(--color-river-deep)_18%,transparent)]"
                  aria-hidden="true"
                  style={{
                    left: `${pt().x * 100}%`,
                    top: `${pt().y * 100}%`,
                    opacity: String(Math.max(0, 1 - ripple().progress)),
                    transform: `translate(-50%, -50%) scale(${(0.55 + ripple().progress * 1.15).toFixed(3)})`,
                  }}
                />
              );
            }}
          </Show>
          <Show when={!marking()}>
            <For each={recFeedback()} keyed={(e) => e.item.id}>
              {(entry) => (
                <Show
                  when={
                    entry().region && Math.abs(entry().sec - media().playhead) <= 0.35
                      ? entry().region
                      : undefined
                  }
                >
                  {(r) => {
                    const pt = () => projectFocusPoint(camera().pose, r().x, r().y);
                    const lbl = () =>
                      t("workspace.recordingOpenFeedbackAria", { index: entry().index + 1 });
                    return (
                      <button
                        type="button"
                        class="review-video-pin absolute z-[2] grid aspect-square min-h-8 min-w-8 -translate-x-1/2 -translate-y-1/2 place-items-center rounded-[50%_50%_50%_3px] border-2 border-ink-inverse bg-river-deep p-1 font-sans text-xs font-medium leading-none tabular-nums text-ink-inverse shadow-none"
                        aria-label={lbl()}
                        data-tip={lbl()}
                        style={{ left: `${pt().x * 100}%`, top: `${pt().y * 100}%` }}
                        onClick={() => props.onFocusFeedback(entry().item)}
                      >
                        {entry().index + 1}
                      </button>
                    );
                  }}
                </Show>
              )}
            </For>
          </Show>
          <Show when={marking()}>
            {(cap) => (
              <button
                type="button"
                class="review-video-selection absolute inset-0 z-[2] w-full cursor-crosshair rounded-none border-0 bg-transparent shadow-none"
                aria-label={t("workspace.recordingChoosePointAria")}
                onKeyDown={cancelMarkingOnEscape}
                onClick={(event) => {
                  const rect = event.currentTarget.getBoundingClientRect();
                  const clamp = (c: number, start: number, size: number) =>
                    event.detail === 0 ? 0.5 : Math.max(0, Math.min(0.999, (c - start) / size));
                  const [sx, sy] = [
                    clamp(event.clientX, rect.x, rect.width),
                    clamp(event.clientY, rect.y, rect.height),
                  ];
                  const pt = unprojectFocusPoint(camera().pose, sx, sy);
                  const current = cap();
                  setMarking(undefined);
                  setComposing({
                    capture: {
                      ...current,
                      region: { x: pt.x, y: pt.y, width: 0.001, height: 0.001 },
                    },
                    position: calculatePopoverPosition(
                      props.stageShell?.()?.getBoundingClientRect(),
                      rect,
                      sx,
                      sy,
                    ),
                  });
                }}
              >
                <span class="absolute start-3 top-3 max-w-[calc(100%-var(--space-6))] rounded-sm border border-line-subtle bg-popover px-3 py-1.5 text-xs font-medium text-ink shadow-float">
                  {t("workspace.recordingClickToPin")}
                </span>
              </button>
            )}
          </Show>
        </div>

        <div class="review-stage-footer grid grid-cols-[minmax(0,1fr)] gap-2 pt-2 min-w-0">
          <fieldset class="review-player-controls m-0 w-full min-w-0 border-0 px-0 pt-0.5 pb-0">
            <legend class="sr-only">{t("workspace.playerControlsLegend")}</legend>
            <div class="review-transport flex min-w-0 items-center gap-1 @max-[34rem]/review-recording:flex-wrap @max-[34rem]/review-recording:gap-x-1 @max-[34rem]/review-recording:gap-y-1">
              <button
                type="button"
                class={`${TRANSPORT_BTN} review-play`}
                aria-label={t(
                  media().paused ? "workspace.playerPlayAria" : "workspace.playerPauseAria",
                )}
                title={t(media().paused ? "workspace.playerPlay" : "common.pause")}
                disabled={!ready()}
                onClick={togglePlayback}
              >
                <Icon name={media().paused ? "play" : "pause"} />
              </button>
              <Show when={timed().length > 0}>
                <button
                  type="button"
                  class={TRANSPORT_BTN}
                  aria-label={t("workspace.playerPrevScenario")}
                  disabled={!ready() || media().playhead <= 0}
                  onClick={() => jump(-1)}
                >
                  <Icon name="skip-back" />
                </button>
                <button
                  type="button"
                  class={TRANSPORT_BTN}
                  aria-label={t("workspace.playerNextScenario")}
                  disabled={!ready() || !hasNextChapter()}
                  onClick={() => jump(1)}
                >
                  <Icon name="skip-forward" />
                </button>
              </Show>
              <div class="review-timeline relative mx-2 h-10 min-w-12 flex-1 @max-[34rem]/review-recording:-order-1 @max-[34rem]/review-recording:mx-2 @max-[34rem]/review-recording:basis-full">
                <div
                  class="review-timeline-track pointer-events-none absolute inset-x-0 top-2 h-1 rounded-pill bg-[color-mix(in_srgb,var(--color-ink)_14%,transparent)]"
                  aria-hidden="true"
                >
                  <span
                    class="block h-full rounded-[inherit] bg-ink"
                    style={{
                      width: `${media().duration > 0 ? Math.min(100, (media().playhead / media().duration) * 100) : 0}%`,
                    }}
                  />
                  <For each={timed()} keyed={(s) => s.id}>
                    {(s) => (
                      <i
                        class="absolute -top-0.5 h-2 w-[2px] bg-paper outline-1 outline-line-default"
                        style={{ left: pos(s().startedMs / 1000) }}
                      />
                    )}
                  </For>
                </div>
                <input
                  type="range"
                  class="absolute inset-x-0 top-0 m-0 h-5 w-full cursor-pointer appearance-none border-0 bg-transparent p-0 accent-ink pointer-coarse:-top-3 pointer-coarse:h-11 [&::-moz-range-thumb]:size-2.5 [&::-moz-range-thumb]:rounded-pill [&::-moz-range-thumb]:border-0 [&::-moz-range-thumb]:bg-ink [&::-moz-range-track]:h-1 [&::-moz-range-track]:bg-transparent [&::-webkit-slider-runnable-track]:h-1 [&::-webkit-slider-runnable-track]:bg-transparent [&::-webkit-slider-thumb]:-mt-[3px] [&::-webkit-slider-thumb]:size-2.5 [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-pill [&::-webkit-slider-thumb]:border-0 [&::-webkit-slider-thumb]:bg-ink"
                  min="0"
                  max={media().duration || 1}
                  step="0.1"
                  value={Math.min(media().playhead, media().duration)}
                  aria-label={t("workspace.playerTimelineAria")}
                  aria-valuetext={t("workspace.playerTimelineValue", {
                    current: reviewTime(media().playhead, true),
                    total: reviewTime(media().duration),
                  })}
                  disabled={!ready()}
                  onInput={(e) => seek(Number(e.currentTarget.value))}
                />
                <div class="review-timeline-feedback pointer-events-none absolute inset-x-0 top-4 h-5">
                  <For each={recFeedback()} keyed={(e) => e.item.id}>
                    {(entry) => {
                      const isThread = () =>
                        entry().item.kind === "thread" && entry().item.state !== "resolved";
                      return (
                        <button
                          type="button"
                          class={`review-timeline-marker ${isThread() ? "is-thread" : ""} pointer-events-auto absolute grid size-6 min-h-6 -translate-x-1/2 cursor-pointer place-items-center border-0 bg-transparent p-0 shadow-none`}
                          style={{ left: pos(entry().sec) }}
                          aria-label={t("workspace.playerFeedbackMarkerAria", {
                            index: entry().index + 1,
                            time: reviewTime(entry().sec, true),
                          })}
                          title={t("workspace.playerFeedbackMarkerTitle", {
                            time: reviewTime(entry().sec, true),
                            body: entry().item.messages[0]?.body ?? t("common.feedback"),
                          })}
                          disabled={!ready()}
                          onClick={() => props.onFocusFeedback(entry().item)}
                        >
                          <span
                            class={
                              isThread()
                                ? "size-1.5 rotate-45 rounded-[1px] bg-warning"
                                : "size-1.5 rounded-pill bg-river-deep"
                            }
                          />
                        </button>
                      );
                    }}
                  </For>
                </div>
              </div>
              <span
                class="review-clock ms-1 whitespace-nowrap text-xs tabular-nums @max-[34rem]/review-recording:ms-2 [&>span]:text-ink-muted"
                aria-live="off"
              >
                {reviewTime(media().playhead, precise())}{" "}
                <span>/ {reviewTime(media().duration, precise())}</span>
              </span>
              <Show when={focusAvailable()}>
                <button
                  type="button"
                  class={`review-focus-toggle ms-0.5 ${TRANSPORT_PILL}`}
                  aria-label={t("workspace.playerFocusToggleAria")}
                  aria-pressed={focusMode() ? "true" : "false"}
                  title={t("workspace.playerFocusToggleAria")}
                  disabled={!ready()}
                  onClick={() => setFocusMode((v) => !v)}
                >
                  {t(focusMode() ? "workspace.playerFocusMode" : "workspace.playerFullMode")}
                </button>
              </Show>
              <button
                type="button"
                class={`review-speed-toggle ms-0.5 tabular-nums ${TRANSPORT_PILL}`}
                aria-label={t("workspace.playerSpeedAria", { speed: speed() })}
                title={t("workspace.playerSpeedAria", { speed: speed() })}
                disabled={!ready()}
                onClick={() => {
                  const next = nextPlaybackSpeed(speed());
                  setSpeed(next);
                  writePlaybackSpeed(next);
                  if (video) video.playbackRate = next;
                }}
              >
                {speed()}×
              </button>
              <Show when={!props.readOnly}>
                <button
                  ref={commentButton}
                  type="button"
                  class={`review-comment-fab ms-1 gap-1 ${TRANSPORT_PILL} text-ink aria-pressed:bg-ink aria-pressed:text-ink-inverse [&>svg]:size-3`}
                  disabled={media().kind !== "ready" || props.busy}
                  aria-pressed={marking() ? "true" : "false"}
                  onKeyDown={cancelMarkingOnEscape}
                  onClick={async () => {
                    if (marking()) return setMarking(undefined);
                    setComposing(undefined);
                    const cap = await captureFrame(
                      video,
                      props.view.recording ?? undefined,
                      recId,
                      props.onError,
                    );
                    if (cap) setMarking(cap);
                  }}
                >
                  <Icon name="comment" />
                  <span>{t(marking() ? "common.cancel" : "workspace.recordingComment")}</span>
                </button>
              </Show>
            </div>
          </fieldset>
          <Show when={composing()}>
            {(st) => (
              <div
                class="review-composer-placement is-floating absolute left-[var(--review-composer-x)] top-[var(--review-composer-y)] z-30 w-80 max-w-[calc(100%-var(--space-6))] max-[780px]:static max-[780px]:mt-4 max-[780px]:w-full max-[780px]:max-w-full"
                style={{
                  "--review-composer-x": `${st().position.x}px`,
                  "--review-composer-y": `${st().position.y}px`,
                }}
              >
                <ReviewComposer
                  variant="popover"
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
                    if (!text || props.busy) return;
                    if (await props.onSubmitFeedback(text, st().capture)) {
                      setPinBody("");
                      setComposing(undefined);
                    }
                  }}
                  onDismiss={() => setComposing(undefined)}
                  onCancel={() => {
                    setPinBody("");
                    setComposing(undefined);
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
      </div>
      <Show when={media().kind === "failed"}>
        <p role="alert" class="review-error text-danger">
          {t("workspace.recordingVideoFailed")}{" "}
          <Button
            variant="quiet"
            size="md"
            onClick={() => {
              setMedia((p) => ({ ...p, kind: "loading", duration: 0 }));
              video?.load();
            }}
          >
            {t("workspace.recordingRetryVideo")}
          </Button>
        </p>
      </Show>
    </div>
  );
}
