import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, For, onSettled, Show } from "solid-js";
import type { ReviewFeedback, VisualReview } from "#domain/review";
import { t } from "../../app/i18n/client";
import {
  evaluateCameraAt,
  nextPlaybackSpeed,
  planCameraShots,
  type ReviewPlayerPrefs,
  readReviewPlayerPrefs,
  resolveInitialPlayheadSeconds,
  unprojectCameraPoint,
  writeReviewPlayerPrefs,
} from "./camera";
import {
  chapterBadgeAt,
  type PanelReviewCapture,
  type RecordingMediaState,
  resolveRecordingNotice,
  scenarioAt,
  shouldPreservePausedScenario,
} from "./panel-state";
import {
  handlePlayerKeyDown,
  RecordingScenarioSummary,
  type RecordingStageHandle,
  RecordingStatusBar,
  ReviewPlayerControls,
  scenarioStatusMark,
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
    onSelectFramePoint(x: number, y: number, rect: DOMRect, viewX?: number, viewY?: number): void;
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
  const [prefs, setPrefs] = createSignal<ReviewPlayerPrefs>(readReviewPlayerPrefs());
  const [reducedMotion, setReducedMotion] = createSignal(false);
  const [smoothTimeMs, setSmoothTimeMs] = createSignal(() => {
    recordingIdentity();
    return 0;
  });
  let video: HTMLVideoElement | undefined;
  let commentButton: HTMLButtonElement | undefined;
  let rafId = 0;

  const patchPrefs = (patch: Partial<ReviewPlayerPrefs>) => {
    const next = { ...prefs(), ...patch };
    setPrefs(next);
    writeReviewPlayerPrefs(next);
    return next;
  };
  const stopRaf = () => {
    if (!rafId) return;
    cancelAnimationFrame(rafId);
    rafId = 0;
  };
  const setPaused = (paused: boolean) =>
    setMedia((prev) => (prev.kind === "ready" ? { ...prev, paused } : prev));
  const stopPaused = () => {
    stopRaf();
    setPaused(true);
  };

  const isComplete = () => props.view.recording?.state === "complete";
  const videoFailed = () => media().kind === "failed";
  const paused = () => {
    const s = media();
    return s.kind === "ready" ? s.paused : true;
  };
  const cues = () => props.view.cues ?? [];
  const effectiveFocus = () => prefs().focusMode && cues().length > 0;
  const cameraShots = createMemo(() =>
    planCameraShots(cues(), Math.round(media().duration * 1000)),
  );
  const camera = createMemo(() =>
    evaluateCameraAt(cameraShots(), cues(), smoothTimeMs(), {
      focusEnabled: effectiveFocus(),
      reducedMotion: reducedMotion(),
    }),
  );
  const inverseScale = () => 1 / Math.max(1, camera().transform.scale);
  const chapterBadge = createMemo(() => chapterBadgeAt(props.view.scenarios, media().playhead));

  const startRaf = () => {
    stopRaf();
    if (!effectiveFocus()) return;
    const step = () => {
      if (!effectiveFocus() || !video || video.paused || video.ended) {
        rafId = 0;
        return;
      }
      setSmoothTimeMs(video.currentTime * 1000);
      rafId = requestAnimationFrame(step);
    };
    rafId = requestAnimationFrame(step);
  };

  const syncPlayhead = () => {
    if (!video) return;
    const cur = video.currentTime ?? 0;
    setSmoothTimeMs(cur * 1000);
    setMedia((prev) => ({ ...prev, playhead: cur }));
    const sel = props.view.scenarios.find((s) => s.id === props.state.selectedScenario);
    if (video.paused && shouldPreservePausedScenario(sel, cur)) return;
    props.actions.onSelectedScenario(scenarioAt(props.view.scenarios, cur)?.id ?? "");
  };

  const seek = (seconds: number, scenarioID?: string) => {
    if (!video) return;
    const target = Math.max(0, Math.min(media().duration, seconds));
    video.currentTime = target;
    setSmoothTimeMs(target * 1000);
    setMedia((prev) => ({ ...prev, playhead: target }));
    props.actions.onSelectedScenario(
      scenarioID ?? scenarioAt(props.view.scenarios, target)?.id ?? "",
    );
  };

  onSettled(() => {
    recordingIdentity();
    return () => stopRaf();
  });

  onSettled(() => {
    const mq = matchMedia("(prefers-reduced-motion: reduce)");
    setReducedMotion(mq.matches);
    const onMotion = (e: MediaQueryListEvent) => setReducedMotion(e.matches);
    const onHide = () => {
      if (document.visibilityState === "hidden") {
        stopRaf();
        video?.pause();
      }
    };
    mq.addEventListener("change", onMotion);
    document.addEventListener("visibilitychange", onHide);
    props.actions.onStageReady({
      pause: () => {
        stopRaf();
        video?.pause();
      },
      currentTime: () => video?.currentTime ?? 0,
      seek,
      scrollIntoView: () => video?.scrollIntoView({ block: "nearest" }),
      exitFullscreen: async () => {
        if (document.fullscreenElement) await document.exitFullscreen().catch(() => undefined);
      },
    });
    return () => {
      stopRaf();
      mq.removeEventListener("change", onMotion);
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
      stopRaf();
      video.pause();
    } else {
      props.actions.onSelectedScenario(
        scenarioAt(props.view.scenarios, video.currentTime)?.id ?? "",
      );
      if (video.ended) seek(0);
      video.playbackRate = prefs().speed;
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
              class="review-camera-stage relative will-change-transform"
              style={{
                transform: `translate3d(${camera().transform.tx * 100}%, ${camera().transform.ty * 100}%, 0) scale(${camera().transform.scale})`,
                "transform-origin": "0 0",
              }}
            >
              <video
                ref={video}
                class="block w-full h-auto bg-transparent rounded-sm"
                preload="metadata"
                playsinline
                muted
                src={
                  recordingIdentity() ? props.mediaURL(recordingIdentity() as string) : undefined
                }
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
                  if (video) video.playbackRate = prefs().speed;
                  setPaused(false);
                  startRaf();
                }}
                onPause={stopPaused}
                onEnded={stopPaused}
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
                    video.playbackRate = prefs().speed;
                    if (video.currentTime === 0) {
                      const initialSec = resolveInitialPlayheadSeconds(
                        props.view.scenarios,
                        prefs().focusMode,
                      );
                      if (initialSec > 0 && initialSec < m.duration) video.currentTime = initialSec;
                    }
                  }
                  const init = video?.currentTime ?? 0;
                  setSmoothTimeMs(init * 1000);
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
                onError={() => {
                  stopRaf();
                  setMedia((prev) => ({
                    kind: "failed",
                    playhead: prev.playhead,
                    duration: prev.duration,
                    ratio: prev.ratio,
                  }));
                }}
                onTimeUpdate={syncPlayhead}
              >
                <track kind="captions" />
                {t("workspace.recordingUnsupported")}
              </video>
              <Show when={camera().focusRegion}>
                {(r) => (
                  <div
                    class="review-focus-ring absolute z-[1] pointer-events-none border-[1.5px] border-river-deep/85 rounded-xs shadow-[0_0_0_1px_var(--glass-specular-top)] transition-[left,top,width,height] duration-150 ease-out"
                    aria-hidden="true"
                    style={{
                      left: `${r().x * 100}%`,
                      top: `${r().y * 100}%`,
                      width: `${r().width * 100}%`,
                      height: `${r().height * 100}%`,
                    }}
                  />
                )}
              </Show>
              <Show when={camera().ripple}>
                {(r) => (
                  <span
                    class="review-click-ripple absolute z-[2] pointer-events-none size-7 rounded-full border-2 border-river-deep"
                    aria-hidden="true"
                    style={{
                      left: `${r().cx * 100}%`,
                      top: `${r().cy * 100}%`,
                      opacity: String(Math.max(0, 1 - r().progress)),
                      transform: `translate(-50%, -50%) scale(${(0.45 + r().progress * 1.4) * inverseScale()})`,
                    }}
                  />
                )}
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
                        {(region) => (
                          <button
                            type="button"
                            class="review-video-pin absolute z-[2] grid place-items-center min-w-8 min-h-8 aspect-square p-1 border-2 border-ink-inverse rounded-[50%_50%_50%_3px] shadow-none text-ink-inverse bg-river-deep font-sans text-xs font-medium tabular-nums leading-none"
                            aria-label={t("workspace.recordingOpenFeedbackAria", {
                              index: index() + 1,
                            })}
                            data-tip={t("workspace.recordingOpenFeedbackAria", {
                              index: index() + 1,
                            })}
                            style={{
                              left: `${region().x * 100}%`,
                              top: `${region().y * 100}%`,
                              transform: `translate(-50%, -50%) scale(${inverseScale()})`,
                            }}
                            onClick={() => props.actions.onFocusFeedback(item())}
                          >
                            {index() + 1}
                          </button>
                        )}
                      </Show>
                    );
                  }}
                </For>
              </Show>
            </div>
          </Show>
          <Show when={isComplete() && !props.state.markingVideo && chapterBadge()}>
            {(badge) => {
              const mark = () => scenarioStatusMark(badge().scenario.status);
              return (
                <div
                  class="review-chapter-badge absolute top-2.5 start-2.5 z-[2] pointer-events-none inline-flex items-center gap-1.5 max-w-[min(22rem,calc(100%-5rem))] px-2.5 py-1 rounded-sm border border-line-default bg-popover/92 text-ink shadow-float font-sans text-xs font-medium"
                  aria-live="off"
                >
                  <span class="text-ink-muted tabular-nums">
                    {badge().index}/{badge().total}
                  </span>
                  <span class={mark().tone} aria-hidden="true">
                    {mark().icon}
                  </span>
                  <span class="truncate">{badge().scenario.title}</span>
                </div>
              );
            }}
          </Show>
          <Show when={isComplete() && !props.state.markingVideo && camera().keyLabel}>
            {(label) => (
              <kbd class="review-keycap-badge absolute top-2.5 end-2.5 z-[2] pointer-events-none px-2 py-0.5 rounded-xs border border-line-default bg-popover/92 text-ink font-mono text-xs font-medium shadow-float">
                {label()}
              </kbd>
            )}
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
                const [vx, vy] = [
                  clamp(event.clientX, rect.x, rect.width),
                  clamp(event.clientY, rect.y, rect.height),
                ];
                const full = unprojectCameraPoint(vx, vy, camera().transform);
                props.actions.onSelectFramePoint(full.x, full.y, rect, vx, vy);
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
          <div class="review-stage-footer grid gap-2 pt-2">
            <Show when={isComplete() && prefs().captions}>
              <RecordingStatusBar
                scenarios={props.view.scenarios}
                selectedScenario={props.state.selectedScenario}
                activeCue={camera().activeCue}
              />
            </Show>
            <Show when={isComplete()}>
              <ReviewPlayerControls
                view={props.view}
                playback={{
                  time: media().playhead,
                  duration: media().duration,
                  paused: paused(),
                  ready: media().duration > 0 && !videoFailed(),
                  hasCues: cues().length > 0,
                  focusMode: prefs().focusMode,
                  captionsEnabled: prefs().captions,
                  speed: prefs().speed,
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
                    stopRaf();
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
                  onToggleFocus: () => {
                    const next = patchPrefs({ focusMode: !prefs().focusMode });
                    if (!next.focusMode) stopRaf();
                    else if (video && !video.paused && !video.ended) startRaf();
                  },
                  onToggleCaptions: () => patchPrefs({ captions: !prefs().captions }),
                  onCycleSpeed: () => {
                    const speed = nextPlaybackSpeed(prefs().speed);
                    patchPrefs({ speed });
                    if (video) video.playbackRate = speed;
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
