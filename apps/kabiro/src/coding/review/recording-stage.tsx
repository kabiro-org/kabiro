import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, For, onSettled, Show } from "solid-js";
import type { ReviewFeedback, VisualReview } from "#domain/review";
import { t } from "../../app/i18n/client";
import {
  evaluateFocusCamera,
  focusTransformStyle,
  hasFocusCues,
  projectFocusPoint,
  unprojectFocusPoint,
} from "./focus-camera";
import {
  nextPlaybackSpeed,
  type PanelReviewCapture,
  type RecordingMediaState,
  type ReviewPlaybackSpeed,
  readPlaybackSpeed,
  resolveInitialPlayheadSeconds,
  resolveRecordingNotice,
  scenarioAt,
  shouldPreservePausedScenario,
  writePlaybackSpeed,
} from "./panel-state";
import {
  handlePlayerKeyDown,
  RecordingScenarioSummary,
  type RecordingStageHandle,
  ReviewPlayerControls,
} from "./player-controls";

const readVideoMetrics = (
  video: HTMLVideoElement | undefined,
  recording: VisualReview["recording"] | undefined,
) => ({
  ratio: video?.videoHeight ? video.videoWidth / video.videoHeight : undefined,
  duration:
    video && Number.isFinite(video.duration) ? video.duration : (recording?.durationMs ?? 0) / 1000,
});

async function captureRecordingFrame(
  video: HTMLVideoElement | undefined,
  recording: VisualReview["recording"] | undefined,
  currentRecordingID: () => string | undefined,
  hasDraftBody: boolean,
  actions: {
    onOpenComposer(): void;
    onCapturedFrame(c: PanelReviewCapture): void;
    onError(msg: string): void;
  },
) {
  if (document.fullscreenElement) await document.exitFullscreen().catch(() => undefined);
  if (hasDraftBody) return actions.onOpenComposer();
  if (!video || recording?.state !== "complete") return;
  video.pause();
  const source = video.currentSrc;
  if (video.seeking) {
    const ready = await new Promise<boolean>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        video.removeEventListener("seeked", done);
        resolve(false);
      }, 5_000);
      video.addEventListener("seeked", done, { once: true });
    });
    if (!ready) return actions.onError(t("workspace.recordingFrameNotLoaded"));
  }
  if (!video.videoWidth || !video.videoHeight)
    return actions.onError(t("workspace.recordingWaitForVideo"));
  const canvas = document.createElement("canvas");
  const scale = Math.min(1, 1600 / Math.max(video.videoWidth, video.videoHeight));
  [canvas.width, canvas.height] = [
    Math.max(1, Math.round(video.videoWidth * scale)),
    Math.max(1, Math.round(video.videoHeight * scale)),
  ];
  if (currentRecordingID() !== recording.id || video.currentSrc !== source)
    return actions.onError(t("workspace.recordingChanged"));
  canvas.getContext("2d")?.drawImage(video, 0, 0, canvas.width, canvas.height);
  const timestampMs = Math.round(video.currentTime * 1000);
  const frame = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/jpeg", 0.8));
  if (!frame) return actions.onError(t("workspace.recordingFrameNotLoaded"));
  actions.onCapturedFrame({
    id: crypto.randomUUID(),
    frame,
    context: { source: "recording", recordingId: recording.id, timestampMs },
    timestampMs,
    page: `QA ${recording.commitSha.slice(0, 8)}`,
  });
}

export function RecordingStage(props: {
  view: VisualReview;
  mediaURL(id: string): string;
  state: {
    readOnly: boolean;
    locked: boolean;
    hasDraftBody: boolean;
    markingVideo: boolean;
    selectedScenario: string;
    showRecordingComposer: boolean;
  };
  composer?: (() => JSX.Element) | undefined;
  actions: {
    onCancelMarking(): void;
    onSelectedScenario(id: string): void;
    onOpenComposer(): void;
    onCapturedFrame(capture: PanelReviewCapture): void;
    onSelectFramePoint(
      x: number,
      y: number,
      rect: DOMRect,
      screenPoint?: { x: number; y: number },
    ): void;
    onFocusFeedback(item: ReviewFeedback): void;
    onError(message: string): void;
    onStageReady(handle: RecordingStageHandle | undefined): void;
    onRequestStageFullscreen(): void;
  };
}) {
  const recordingIdentity = createMemo(() => props.view.recording?.id);
  const [media, setMedia] = createSignal<RecordingMediaState>((prev) => {
    recordingIdentity();
    return {
      kind: "loading",
      playhead: prev?.playhead ?? 0,
      duration: 0,
      ratio: prev?.ratio ?? 16 / 9,
    };
  });
  const [speed, setSpeed] = createSignal<ReviewPlaybackSpeed>(readPlaybackSpeed());
  const [focusMode, setFocusMode] = createSignal(true);
  const [cameraTimeMs, setCameraTimeMs] = createSignal(() => {
    recordingIdentity();
    return 0;
  });
  const [videoEl, setVideoEl] = createSignal<HTMLVideoElement | undefined>(undefined);
  let video: HTMLVideoElement | undefined;
  let commentButton: HTMLButtonElement | undefined;

  const setPaused = (paused: boolean) =>
    setMedia((prev) => (prev.kind === "ready" ? { ...prev, paused } : prev));
  const isComplete = () => props.view.recording?.state === "complete";
  const videoSrc = createMemo(() =>
    isComplete() && recordingIdentity() ? props.mediaURL(recordingIdentity() as string) : "",
  );
  // Assign <video>.src only after Solid mounts the cloned template node into the live document;
  // setting src on an unattached <template> clone fails Chromium's URL safety check.
  onSettled(() => {
    const el = videoEl();
    const src = videoSrc();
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
  });
  const videoFailed = () => media().kind === "failed";
  const paused = () => {
    const s = media();
    return s.kind === "ready" ? s.paused : true;
  };
  const focusAvailable = createMemo(() => hasFocusCues(props.view.cues));
  const reducedMotion = () =>
    typeof window !== "undefined" &&
    Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
  const camera = createMemo(() =>
    evaluateFocusCamera(
      props.view.cues,
      cameraTimeMs(),
      focusAvailable() && focusMode(),
      reducedMotion(),
    ),
  );

  onSettled(() => {
    if (paused() || !focusAvailable() || !focusMode() || reducedMotion()) return;
    let frame = 0;
    const tick = () => {
      if (video) setCameraTimeMs(video.currentTime * 1000);
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  });

  const syncPlayhead = () => {
    if (!video) return;
    const cur = video.currentTime ?? 0;
    setMedia((prev) => ({ ...prev, playhead: cur }));
    setCameraTimeMs(cur * 1000);
    const sel = props.view.scenarios.find((s) => s.id === props.state.selectedScenario);
    if (video.paused && shouldPreservePausedScenario(sel, cur)) return;
    props.actions.onSelectedScenario(scenarioAt(props.view.scenarios, cur)?.id ?? "");
  };

  const seek = (seconds: number, scenarioID?: string) => {
    if (!video) return;
    const target = Math.max(0, Math.min(media().duration, seconds));
    video.currentTime = target;
    setMedia((prev) => ({ ...prev, playhead: target }));
    setCameraTimeMs(target * 1000);
    props.actions.onSelectedScenario(
      scenarioID ?? scenarioAt(props.view.scenarios, target)?.id ?? "",
    );
  };

  onSettled(() => {
    const onHide = () => {
      if (document.visibilityState === "hidden") video?.pause();
    };
    document.addEventListener("visibilitychange", onHide);
    props.actions.onStageReady({
      pause: () => video?.pause(),
      currentTime: () => video?.currentTime ?? 0,
      seek,
      scrollIntoView: () => video?.scrollIntoView({ block: "nearest" }),
      exitFullscreen: async () => {
        if (document.fullscreenElement) await document.exitFullscreen().catch(() => undefined);
      },
    });
    return () => {
      document.removeEventListener("visibilitychange", onHide);
      props.actions.onStageReady(undefined);
    };
  });

  const cancelMarkingOnEscape = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || !props.state.markingVideo) return;
    event.preventDefault();
    event.stopPropagation();
    props.actions.onCancelMarking();
    commentButton?.focus();
  };

  const togglePlayback = () => {
    if (!video || !media().duration || videoFailed()) return;
    if (!video.paused) {
      video.pause();
    } else {
      props.actions.onSelectedScenario(
        scenarioAt(props.view.scenarios, video.currentTime)?.id ?? "",
      );
      if (video.ended) seek(0);
      video.playbackRate = speed();
      void video.play().catch(() => props.actions.onError(t("workspace.recordingPlaybackFailed")));
    }
  };

  return (
    <div class="review-recording @container/review-recording min-w-0 group-[.is-fullscreen]/stage:flex-auto group-[.is-fullscreen]/stage:flex group-[.is-fullscreen]/stage:flex-col group-[.is-fullscreen]/stage:min-h-0">
      <div
        class="review-player group/player min-w-0 group-[.is-fullscreen]/stage:flex-auto group-[.is-fullscreen]/stage:flex group-[.is-fullscreen]/stage:flex-col group-[.is-fullscreen]/stage:min-h-0"
        style={{ "--review-video-ratio": String(media().ratio) }}
      >
        <div
          class={`review-recording-surface relative overflow-hidden rounded-md border border-line-subtle bg-[color-mix(in_srgb,var(--color-ink)_3%,transparent)] group-[.is-fullscreen]/stage:w-[min(100%,calc((100dvh-15.5rem)*var(--review-video-ratio,1.77778)))] group-[.is-fullscreen]/stage:mx-auto ${props.state.markingVideo ? "is-marking" : ""}`}
        >
          <Show
            when={isComplete()}
            fallback={
              <div class="review-video-empty p-4 bg-transparent [&>h4]:m-0 [&>h4]:font-medium [&>p]:mb-0">
                <h4>{t("workspace.recordingTitle")}</h4>
                <p>
                  {resolveRecordingNotice(props.view.recording) ??
                    t("workspace.recordingEmptyNone")}
                </p>
                <Show when={props.view.recording?.state !== "unavailable"}>
                  <p>{t("workspace.recordingAvailabilityNote")}</p>
                </Show>
              </div>
            }
          >
            <div
              class="review-camera-viewport relative w-full will-change-transform"
              data-camera-mode={focusAvailable() && focusMode() ? "focus" : "full"}
              data-camera-scale={camera().pose.scale.toFixed(3)}
              style={{
                "transform-origin": "0 0",
                transform: focusTransformStyle(camera().pose),
              }}
            >
              <video
                ref={(el) => {
                  video = el;
                  setVideoEl(el);
                }}
                class="block w-full h-auto bg-transparent rounded-sm"
                preload="metadata"
                playsinline
                muted
                aria-label={t("workspace.recordingTitle")}
                tabindex="0"
                onClick={togglePlayback}
                onKeyDown={(e) =>
                  handlePlayerKeyDown(e, {
                    currentSeconds: () => media().playhead,
                    togglePlayback,
                    seek,
                    toggleFullscreen: props.actions.onRequestStageFullscreen,
                  })
                }
                onPlay={() => {
                  if (video) video.playbackRate = speed();
                  setPaused(false);
                }}
                onPause={() => setPaused(true)}
                onEnded={() => setPaused(true)}
                onLoadedMetadata={() => {
                  const m = readVideoMetrics(video, props.view.recording);
                  setMedia((prev) => ({
                    ...prev,
                    duration: m.duration,
                    ratio: m.ratio ?? prev.ratio,
                  }));
                }}
                onLoadedData={() => {
                  const m = readVideoMetrics(video, props.view.recording);
                  if (video) {
                    video.playbackRate = speed();
                    if (video.currentTime === 0) {
                      const initialSec = resolveInitialPlayheadSeconds(props.view.scenarios);
                      if (initialSec > 0 && initialSec < m.duration) video.currentTime = initialSec;
                    }
                  }
                  const init = video?.currentTime ?? 0;
                  setCameraTimeMs(init * 1000);
                  if (!props.state.selectedScenario) {
                    const s = scenarioAt(props.view.scenarios, init);
                    if (s) props.actions.onSelectedScenario(s.id);
                  }
                  setMedia((prev) => ({
                    kind: "ready",
                    paused: prev.kind === "ready" ? prev.paused : true,
                    playhead: init,
                    duration: m.duration,
                    ratio: m.ratio ?? prev.ratio,
                  }));
                }}
                onSeeked={syncPlayhead}
                onError={() =>
                  setMedia((prev) => ({
                    kind: "failed",
                    playhead: prev.playhead,
                    duration: prev.duration,
                    ratio: prev.ratio,
                  }))
                }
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
            <Show when={!props.state.markingVideo}>
              <For each={props.view.feedback} keyed={(item) => item.id}>
                {(item, index) => {
                  const point = () => {
                    const a = item().annotation;
                    return a?.source === "recording" &&
                      a.recordingId === props.view.recording?.id &&
                      Math.abs(a.timestampMs / 1000 - media().playhead) <= 0.35
                      ? a.region
                      : undefined;
                  };
                  return (
                    <Show when={point()}>
                      {(region) => {
                        const screen = () =>
                          projectFocusPoint(camera().pose, region().x, region().y);
                        return (
                          <button
                            type="button"
                            class="review-video-pin absolute z-[2] grid place-items-center min-w-8 min-h-8 aspect-square p-1 border-2 border-ink-inverse rounded-[50%_50%_50%_3px] shadow-none text-ink-inverse bg-river-deep font-sans text-xs font-medium tabular-nums leading-none -translate-x-1/2 -translate-y-1/2"
                            aria-label={t("workspace.recordingOpenFeedbackAria", {
                              index: index() + 1,
                            })}
                            data-tip={t("workspace.recordingOpenFeedbackAria", {
                              index: index() + 1,
                            })}
                            style={{
                              left: `${screen().x * 100}%`,
                              top: `${screen().y * 100}%`,
                            }}
                            onClick={() => props.actions.onFocusFeedback(item())}
                          >
                            {index() + 1}
                          </button>
                        );
                      }}
                    </Show>
                  );
                }}
              </For>
            </Show>
          </Show>
          <Show when={props.state.markingVideo}>
            <button
              type="button"
              class="review-video-selection absolute inset-0 z-[2] bg-transparent border-0 rounded-none shadow-none cursor-crosshair w-full"
              aria-label={t("workspace.recordingChoosePointAria")}
              onKeyDown={cancelMarkingOnEscape}
              onClick={(event) => {
                const rect = event.currentTarget.getBoundingClientRect();
                const clamp = (c: number, start: number, size: number) =>
                  event.detail === 0 ? 0.5 : Math.max(0, Math.min(0.999, (c - start) / size));
                const sx = clamp(event.clientX, rect.x, rect.width);
                const sy = clamp(event.clientY, rect.y, rect.height);
                const framePoint = unprojectFocusPoint(camera().pose, sx, sy);
                props.actions.onSelectFramePoint(framePoint.x, framePoint.y, rect, {
                  x: sx,
                  y: sy,
                });
              }}
            >
              <span class="absolute top-3 start-3 max-w-[calc(100%-var(--space-6))] bg-popover text-ink px-3 py-1.5 rounded-sm border border-line-subtle shadow-float text-xs font-medium">
                {t("workspace.recordingClickToPin")}
              </span>
            </button>
          </Show>
        </div>
        <Show
          when={
            isComplete() || props.state.showRecordingComposer || props.view.scenarios.length > 0
          }
        >
          <div class="review-stage-footer grid grid-cols-[minmax(0,1fr)] gap-2 pt-2 min-w-0">
            <Show when={isComplete()}>
              <ReviewPlayerControls
                view={props.view}
                playback={{
                  time: media().playhead,
                  duration: media().duration,
                  paused: paused(),
                  ready: media().duration > 0 && !videoFailed(),
                  speed: speed(),
                }}
                focus={{
                  available: focusAvailable(),
                  enabled: focusMode(),
                  onToggle: () => setFocusMode((v) => !v),
                }}
                comment={{
                  enabled: !props.state.readOnly,
                  disabled: media().kind !== "ready" || props.state.locked,
                  marking: props.state.markingVideo,
                  buttonRef: (el) => {
                    commentButton = el;
                  },
                  onKeyDown: cancelMarkingOnEscape,
                  onToggle: () => {
                    if (props.state.markingVideo) props.actions.onCancelMarking();
                    else
                      void captureRecordingFrame(
                        video,
                        props.view.recording,
                        recordingIdentity,
                        props.state.hasDraftBody,
                        props.actions,
                      );
                  },
                }}
                actions={{
                  onPlay: togglePlayback,
                  onSeek: seek,
                  onFeedback: props.actions.onFocusFeedback,
                  onCycleSpeed: () => {
                    const next = nextPlaybackSpeed(speed());
                    setSpeed(next);
                    writePlaybackSpeed(next);
                    if (video) video.playbackRate = next;
                  },
                }}
              />
            </Show>
            <Show when={props.state.showRecordingComposer}>{props.composer?.()}</Show>
            <RecordingScenarioSummary
              view={props.view}
              selectedScenario={props.state.selectedScenario}
              onSelectScenario={(scenario) => {
                const untimed =
                  scenario.observationKind === "source" || scenario.hasRecordingPosition === false;
                if (untimed) video?.pause();
                props.actions.onSelectedScenario(scenario.id);
                if (video && isComplete() && !untimed) seek(scenario.startedMs / 1000, scenario.id);
              }}
            />
          </div>
        </Show>
      </div>
      <Show when={videoFailed()}>
        <p role="alert" class="review-error text-danger">
          {t("workspace.recordingVideoFailed")}{" "}
          <button
            type="button"
            class="quiet-button"
            onClick={() => {
              setMedia((prev) => ({
                kind: "loading",
                playhead: prev.playhead,
                duration: 0,
                ratio: prev.ratio,
              }));
              video?.load();
            }}
          >
            {t("workspace.recordingRetryVideo")}
          </button>
        </p>
      </Show>
    </div>
  );
}
