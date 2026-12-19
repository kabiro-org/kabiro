import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, For, onSettled, Show } from "solid-js";
import type { ReviewFeedback, VisualReview } from "#domain/review";
import { resolvedLocale, t } from "../../app/i18n/client";
import {
  type CameraEvaluation,
  type CameraTransform,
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
  buildWebVttCaptions,
  CHAPTER_CARD_MS,
  createObjectURL,
  findPlaybackHoldAt,
  type PanelReviewCapture,
  type PlaybackHold,
  PROOF_HOLD_MS,
  type RecordingMediaState,
  resolveRecordingNotice,
  scenarioAt,
  shouldPreservePausedScenario,
  timedScenarios,
} from "./panel-state";
import {
  handlePlayerKeyDown,
  RecordingScenarioSummary,
  type RecordingStageHandle,
  RecordingStatusBar,
  ReviewPlayerControls,
  scenarioStatusMark,
} from "./player-controls";

function readVideoMetrics(
  video: HTMLVideoElement | undefined,
  recording: VisualReview["recording"] | undefined,
) {
  return {
    ratio: video?.videoHeight ? video.videoWidth / video.videoHeight : undefined,
    duration:
      video && Number.isFinite(video.duration)
        ? video.duration
        : (recording?.durationMs ?? 0) / 1000,
  };
}

async function captureRecordingFrame(options: {
  video: HTMLVideoElement | undefined;
  player: HTMLDivElement | undefined;
  recording: VisualReview["recording"] | undefined;
  currentRecordingID: () => string | undefined;
  hasDraftBody: boolean;
  onOpenComposer: () => void;
  onCapturedFrame: (capture: PanelReviewCapture) => void;
  onError: (message: string) => void;
}) {
  if (document.fullscreenElement === options.player)
    await document.exitFullscreen().catch(() => undefined);
  if (options.hasDraftBody) {
    options.onOpenComposer();
    return;
  }
  const { video, recording } = options;
  if (!video || !recording || recording.state !== "complete") return;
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
    if (!ready) {
      options.onError(t("workspace.recordingFrameNotLoaded"));
      return;
    }
  }
  const canvas = document.createElement("canvas");
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  if (!canvas.width || !canvas.height) {
    options.onError(t("workspace.recordingWaitForVideo"));
    return;
  }
  if (options.currentRecordingID() !== recording.id || video.currentSrc !== source) {
    options.onError(t("workspace.recordingChanged"));
    return;
  }
  canvas.getContext("2d")?.drawImage(video, 0, 0);
  const timestampMs = Math.round(video.currentTime * 1000);
  const frame = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, "image/jpeg", 0.88),
  );
  if (!frame) {
    options.onError(t("workspace.recordingFrameNotLoaded"));
    return;
  }
  options.onCapturedFrame({
    id: crypto.randomUUID(),
    frame,
    context: { source: "recording", recordingId: recording.id, timestampMs },
    timestampMs,
    page: `QA ${recording.commitSha.slice(0, 8)}`,
  });
}

function CameraSpaceOverlays(props: {
  view: VisualReview;
  playhead: number;
  markingVideo: boolean;
  camera: CameraEvaluation;
  onFocusFeedback(item: ReviewFeedback): void;
}) {
  const isComplete = () => props.view.recording?.state === "complete";
  const inverseScale = () => 1 / Math.max(1, props.camera.transform.scale);
  return (
    <>
      <Show when={isComplete() && props.camera.focusRegion}>
        {(region) => (
          <div
            class="review-focus-ring absolute z-[1] pointer-events-none border-[1.5px] border-river-deep/85 rounded-xs shadow-[0_0_0_1px_rgba(255,255,255,0.45)] transition-[left,top,width,height] duration-150 ease-out"
            aria-hidden="true"
            style={{
              left: `${region().x * 100}%`,
              top: `${region().y * 100}%`,
              width: `${region().width * 100}%`,
              height: `${region().height * 100}%`,
            }}
          />
        )}
      </Show>
      <Show when={isComplete() && props.camera.ripple}>
        {(ripple) => (
          <span
            class="review-click-ripple absolute z-[2] pointer-events-none size-7 rounded-full border-2 border-river-deep"
            aria-hidden="true"
            style={{
              left: `${ripple().cx * 100}%`,
              top: `${ripple().cy * 100}%`,
              opacity: String(Math.max(0, 1 - ripple().progress)),
              transform: `translate(-50%, -50%) scale(${(0.45 + ripple().progress * 1.4) * inverseScale()})`,
            }}
          />
        )}
      </Show>
      <Show when={!props.markingVideo && isComplete()}>
        <For each={props.view.feedback} keyed={(item) => item.id}>
          {(item, index) => {
            const point = () => {
              const annotation = item().annotation;
              return annotation?.source === "recording" &&
                annotation.recordingId === props.view.recording?.id &&
                Math.abs(annotation.timestampMs / 1000 - props.playhead) <= 0.35
                ? annotation.region
                : undefined;
            };
            return (
              <Show when={point()}>
                {(region) => (
                  <button
                    type="button"
                    class="review-video-pin absolute z-[2] grid place-items-center min-w-8 min-h-8 aspect-square p-1 border-2 border-ink-inverse rounded-[50%_50%_50%_3px] shadow-none text-ink-inverse bg-river-deep font-sans text-xs font-medium leading-none"
                    aria-label={t("workspace.recordingOpenFeedbackAria", { index: index() + 1 })}
                    style={{
                      left: `${region().x * 100}%`,
                      top: `${region().y * 100}%`,
                      transform: `translate(-50%, -50%) scale(${inverseScale()})`,
                    }}
                    onClick={() => props.onFocusFeedback(item())}
                  >
                    {index() + 1}
                  </button>
                )}
              </Show>
            );
          }}
        </For>
      </Show>
    </>
  );
}

function RecordingSurfaceOverlays(props: {
  view: VisualReview;
  markingVideo: boolean;
  cameraTransform: CameraTransform;
  keyLabel: string | undefined;
  activeHold: PlaybackHold | undefined;
  onCancelMarkingOnEscape(event: KeyboardEvent): void;
  onSelectPoint(x: number, y: number, rect: DOMRect, viewX: number, viewY: number): void;
}) {
  const isComplete = () => props.view.recording?.state === "complete";
  const chapterCard = () => {
    const hold = props.activeHold;
    return hold?.kind === "chapter" ? hold : undefined;
  };
  return (
    <>
      <Show when={isComplete() && !props.markingVideo && props.keyLabel}>
        {(label) => (
          <kbd class="review-keycap-badge absolute top-2.5 end-2.5 z-[2] pointer-events-none px-2 py-0.5 rounded-xs border border-line-default bg-popover/92 text-ink font-mono text-xs font-medium shadow-float">
            {label()}
          </kbd>
        )}
      </Show>
      <Show when={isComplete() && !props.markingVideo && chapterCard()}>
        {(card) => {
          const mark = () => scenarioStatusMark(card().scenario.status);
          return (
            <div
              class="review-chapter-card absolute inset-0 z-[2] pointer-events-none grid place-items-center bg-paper/28 backdrop-blur-[1.5px]"
              aria-live="polite"
            >
              <div class="inline-flex items-center gap-2 max-w-[85%] px-3.5 py-2 rounded-sm border border-line-default bg-popover/96 text-ink shadow-float font-sans text-xs font-medium">
                <span class="text-ink-muted tabular-nums">
                  {card().index} / {card().total}
                </span>
                <span class="text-ink-faint" aria-hidden="true">
                  ·
                </span>
                <span class="truncate">{card().scenario.title}</span>
                <span class={mark().tone} aria-hidden="true">
                  {mark().icon}
                </span>
              </div>
            </div>
          );
        }}
      </Show>
      <Show when={props.markingVideo}>
        <button
          type="button"
          class="review-video-selection absolute inset-0 z-[2] bg-transparent border-0 rounded-none shadow-none cursor-crosshair w-full"
          aria-label={t("workspace.recordingChoosePointAria")}
          onKeyDown={(event) => props.onCancelMarkingOnEscape(event)}
          onClick={(event) => {
            const rect = event.currentTarget.getBoundingClientRect();
            const clampCoord = (coord: number, start: number, size: number) =>
              event.detail === 0 ? 0.5 : Math.max(0, Math.min(0.999, (coord - start) / size));
            const viewX = clampCoord(event.clientX, rect.x, rect.width);
            const viewY = clampCoord(event.clientY, rect.y, rect.height);
            const full = unprojectCameraPoint(viewX, viewY, props.cameraTransform);
            props.onSelectPoint(full.x, full.y, rect, viewX, viewY);
          }}
        >
          <span class="absolute top-3 start-3 max-w-[calc(100%-var(--space-6))] bg-popover text-ink px-3 py-1.5 rounded-sm border border-line-subtle shadow-float text-xs font-medium">
            {t("workspace.recordingClickToPin")}
          </span>
        </button>
      </Show>
    </>
  );
}

export function RecordingStage(props: {
  view: VisualReview;
  mediaURL(id: string): string;
  readOnly: boolean;
  locked: boolean;
  hasDraftBody: boolean;
  markingVideo: boolean;
  selectedScenario: string;
  showRecordingComposer: boolean;
  composer?: JSX.Element;
  onCancelMarking(): void;
  onSelectedScenario(id: string): void;
  onOpenComposer(): void;
  onCapturedFrame(capture: PanelReviewCapture): void;
  onSelectFramePoint(x: number, y: number, rect: DOMRect, viewX?: number, viewY?: number): void;
  onFocusFeedback(item: ReviewFeedback): void;
  onError(message: string): void;
  onStageReady(handle: RecordingStageHandle | undefined): void;
  onRequestStageFullscreen?: (() => void) | undefined;
}) {
  const recordingIdentity = createMemo(() => props.view.recording?.id);
  const recordingSource = createMemo(() => {
    const id = recordingIdentity();
    return id ? props.mediaURL(id) : undefined;
  });

  const [media, setMedia] = createSignal<RecordingMediaState>((prev) => {
    recordingIdentity();
    return {
      kind: "loading",
      playhead: prev?.playhead ?? 0,
      duration: 0,
      ratio: prev?.ratio ?? 16 / 9,
    };
  });
  const resetMedia = () => {
    restoredRecording = undefined;
    setMedia((prev) => ({
      kind: "loading",
      playhead: prev.playhead,
      duration: 0,
      ratio: prev.ratio,
    }));
  };
  const setPaused = (paused: boolean) =>
    setMedia((prev) => (prev.kind === "ready" ? { ...prev, paused } : prev));
  const [fullscreen, setFullscreen] = createSignal(false);
  const [prefs, setPrefs] = createSignal<ReviewPlayerPrefs>(readReviewPlayerPrefs());
  const [reducedMotion, setReducedMotion] = createSignal(false);
  const [smoothTimeMs, setSmoothTimeMs] = createSignal(() => {
    recordingIdentity();
    return 0;
  });
  const [activeHold, setActiveHold] = createSignal<PlaybackHold | undefined>(() => {
    recordingIdentity();
    return undefined;
  });
  let video: HTMLVideoElement | undefined;
  let player: HTMLDivElement | undefined;
  let commentButton: HTMLButtonElement | undefined;
  let restoredRecording: string | undefined;
  let rafId = 0;
  let holdTimer: ReturnType<typeof setTimeout> | undefined;
  let lastTimeMs = 0;
  const seenChapters = new Set<string>();
  const seenProofs = new Set<string>();

  const updatePrefs = (next: ReviewPlayerPrefs) => {
    setPrefs(next);
    writeReviewPlayerPrefs(next);
  };

  const clearHold = () => {
    if (holdTimer !== undefined) {
      clearTimeout(holdTimer);
      holdTimer = undefined;
    }
    setActiveHold(undefined);
  };

  const stopRaf = () => {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
  };

  const cancelHoldAndSyncPause = () => {
    const hadHold = Boolean(activeHold());
    clearHold();
    stopRaf();
    if (hadHold) setPaused(video?.paused ?? true);
  };

  onSettled(() => {
    recordingIdentity();
    return () => {
      clearHold();
      stopRaf();
      seenChapters.clear();
      seenProofs.clear();
      lastTimeMs = 0;
      restoredRecording = undefined;
    };
  });

  const videoReady = () => media().kind === "ready";
  const videoFailed = () => media().kind === "failed";
  const paused = () => {
    const state = media();
    return state.kind === "ready" ? state.paused : true;
  };
  const playhead = () => media().playhead;
  const duration = () => media().duration;
  const cues = () => props.view.cues ?? [];
  const hasCues = () => cues().length > 0;
  const timedChapters = createMemo(() => timedScenarios(props.view.scenarios));
  const hasFocusFeatures = () => hasCues() || timedChapters().length > 0;
  const effectiveFocus = () => prefs().focusMode && hasCues();
  const shouldRunRaf = () => effectiveFocus();
  const cameraShots = createMemo(() => planCameraShots(cues(), Math.round(duration() * 1000)));
  const camera = createMemo(() =>
    evaluateCameraAt(cameraShots(), cues(), smoothTimeMs(), {
      focusEnabled: effectiveFocus(),
      reducedMotion: reducedMotion(),
    }),
  );

  const captionsVtt = createMemo(() =>
    buildWebVttCaptions(props.view.scenarios, props.view.recording?.durationMs ?? 0),
  );
  const captionsBlob = createMemo(() => new Blob([captionsVtt()], { type: "text/vtt" }));
  const captionsURL = createObjectURL(captionsBlob);

  const pruneSeenHolds = (targetMs: number) => {
    if (targetMs <= 0) {
      seenChapters.clear();
      seenProofs.clear();
      return;
    }
    const totalMs = Math.round(duration() * 1000);
    for (const chapter of timedChapters()) {
      if (chapter.startedMs >= targetMs) {
        seenChapters.delete(chapter.id);
      }
      const endMs = chapter.endedMs ?? totalMs;
      if (endMs >= targetMs - 160) {
        seenProofs.delete(chapter.id);
      }
    }
  };

  const scheduleHoldResume = (delayMs: number) => {
    holdTimer = setTimeout(() => {
      holdTimer = undefined;
      setActiveHold(undefined);
      if (video && !props.markingVideo && document.visibilityState === "visible") {
        void video.play().catch(() => setPaused(true));
      } else {
        setPaused(true);
      }
    }, delayMs);
  };

  const maybeTriggerPlaybackHold = (currentMs: number): boolean => {
    if (
      !prefs().focusMode ||
      !hasFocusFeatures() ||
      !video ||
      video.paused ||
      props.markingVideo ||
      activeHold()
    ) {
      return false;
    }
    const chapters = timedChapters();
    if (chapters.length === 0) return false;
    const hold = findPlaybackHoldAt(
      chapters,
      currentMs,
      Math.round(duration() * 1000),
      seenChapters,
      seenProofs,
    );
    if (!hold) return false;
    const rate = Math.max(0.5, prefs().speed);
    if (hold.kind === "chapter") {
      seenChapters.add(hold.scenario.id);
      props.onSelectedScenario(hold.scenario.id);
    } else {
      seenProofs.add(hold.scenarioId);
    }
    setActiveHold(hold);
    stopRaf();
    video.pause();
    scheduleHoldResume(
      Math.round((hold.kind === "chapter" ? CHAPTER_CARD_MS : PROOF_HOLD_MS) / rate),
    );
    return true;
  };

  const startRaf = () => {
    stopRaf();
    if (!shouldRunRaf()) return;
    const step = () => {
      if (!shouldRunRaf() || !video || video.paused || video.ended) {
        rafId = 0;
        return;
      }
      const currentMs = video.currentTime * 1000;
      if (currentMs < lastTimeMs - 500) {
        pruneSeenHolds(currentMs);
      }
      lastTimeMs = currentMs;
      setSmoothTimeMs(currentMs);
      if (maybeTriggerPlaybackHold(currentMs)) {
        rafId = 0;
        return;
      }
      rafId = requestAnimationFrame(step);
    };
    rafId = requestAnimationFrame(step);
  };

  onSettled(() => {
    const motionQuery = matchMedia("(prefers-reduced-motion: reduce)");
    setReducedMotion(motionQuery.matches);
    const motionChanged = (event: MediaQueryListEvent) => setReducedMotion(event.matches);
    const pauseHidden = () => {
      if (document.visibilityState === "hidden") {
        cancelHoldAndSyncPause();
        video?.pause();
      }
    };
    const fullscreenChanged = () => setFullscreen(document.fullscreenElement === player);
    motionQuery.addEventListener("change", motionChanged);
    document.addEventListener("visibilitychange", pauseHidden);
    document.addEventListener("fullscreenchange", fullscreenChanged);
    return () => {
      clearHold();
      stopRaf();
      motionQuery.removeEventListener("change", motionChanged);
      document.removeEventListener("visibilitychange", pauseHidden);
      document.removeEventListener("fullscreenchange", fullscreenChanged);
    };
  });

  const syncPlayhead = () => {
    if (!video) return;
    const currentSec = video.currentTime ?? 0;
    const currentMs = currentSec * 1000;
    if (currentMs < lastTimeMs - 500) {
      pruneSeenHolds(currentMs);
    }
    lastTimeMs = currentMs;
    setSmoothTimeMs(currentMs);
    setMedia((prev) => ({ ...prev, playhead: currentSec }));
    const selected = props.view.scenarios.find((item) => item.id === props.selectedScenario);
    if (video.paused && shouldPreservePausedScenario(selected, currentSec)) return;
    props.onSelectedScenario(scenarioAt(props.view.scenarios, currentSec)?.id ?? "");
  };

  const seek = (seconds: number, scenarioID?: string) => {
    if (!video) return;
    const wasHolding = Boolean(activeHold());
    clearHold();
    const targetSec = Math.max(0, Math.min(duration(), seconds));
    const targetMs = targetSec * 1000;
    if (targetMs < lastTimeMs || targetMs <= 0) {
      pruneSeenHolds(targetMs);
    }
    lastTimeMs = targetMs;
    video.currentTime = targetSec;
    setSmoothTimeMs(targetMs);
    setMedia((prev) => ({ ...prev, playhead: targetSec }));
    const landed = scenarioID
      ? props.view.scenarios.find((item) => item.id === scenarioID)
      : scenarioAt(props.view.scenarios, targetSec);
    // Never stall with a chapter transition card on an explicit chapter-pill click.
    if (scenarioID && landed) seenChapters.add(landed.id);
    // Apply the seek intent directly. A state reread in this same event can
    // still see the preceding selection; later media events sync playback.
    props.onSelectedScenario(scenarioID ?? landed?.id ?? "");
    if (wasHolding) {
      if (!props.markingVideo && document.visibilityState === "visible") {
        void video.play().catch(() => setPaused(true));
      } else {
        setPaused(true);
      }
    }
  };

  onSettled(() => {
    props.onStageReady({
      pause: () => {
        cancelHoldAndSyncPause();
        video?.pause();
      },
      currentTime: () => video?.currentTime ?? 0,
      seek,
      scrollIntoView: () => video?.scrollIntoView({ block: "nearest" }),
      exitFullscreen: async () => {
        if (document.fullscreenElement === player)
          await document.exitFullscreen().catch(() => undefined);
      },
    });
    return () => {
      props.onStageReady(undefined);
    };
  });

  const cancelMarkingOnEscape = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || !props.markingVideo) return;
    event.preventDefault();
    event.stopPropagation();
    props.onCancelMarking();
    // The selection overlay disappears with the mode, so keep keyboard focus on the Comment button.
    commentButton?.focus();
  };

  const togglePlayback = () => {
    if (!video || !duration() || videoFailed()) return;
    if (activeHold()) {
      cancelHoldAndSyncPause();
      video.pause();
      setPaused(true);
      return;
    }
    if (!video.paused) {
      stopRaf();
      video.pause();
    } else {
      props.onSelectedScenario(scenarioAt(props.view.scenarios, video.currentTime)?.id ?? "");
      if (video.ended) {
        seenChapters.clear();
        seenProofs.clear();
        seek(0);
      }
      video.playbackRate = prefs().speed;
      void video.play().catch(() => props.onError(t("workspace.recordingPlaybackFailed")));
    }
  };

  const toggleFocusMode = () => {
    const next = { ...prefs(), focusMode: !prefs().focusMode };
    const hadHold = Boolean(activeHold());
    updatePrefs(next);
    if (!next.focusMode) {
      stopRaf();
      if (hadHold) {
        clearHold();
        if (video && !props.markingVideo && document.visibilityState === "visible") {
          void video.play().catch(() => setPaused(true));
        } else {
          setPaused(true);
        }
      }
    } else if (video && !video.paused && !video.ended) {
      startRaf();
    }
  };

  const toggleCaptions = () => {
    updatePrefs({ ...prefs(), captions: !prefs().captions });
  };

  const cycleSpeed = () => {
    const speed = nextPlaybackSpeed(prefs().speed);
    updatePrefs({ ...prefs(), speed });
    if (video) video.playbackRate = speed;
  };

  const toggleFullscreen = async () => {
    try {
      if (document.fullscreenElement === player) await document.exitFullscreen();
      else await player?.requestFullscreen();
    } catch {
      props.onError(t("workspace.recordingFullscreenUnavailable"));
    }
  };

  const isComplete = () => props.view.recording?.state === "complete";
  const cameraStageStyle = () => {
    const { scale, tx, ty } = camera().transform;
    return {
      transform: `translate3d(${tx * 100}%, ${ty * 100}%, 0) scale(${scale})`,
      "transform-origin": "0 0",
    };
  };

  return (
    <div class="review-recording @container/review-recording min-w-0 group-[.is-fullscreen]/stage:flex-auto group-[.is-fullscreen]/stage:flex group-[.is-fullscreen]/stage:flex-col group-[.is-fullscreen]/stage:min-h-0">
      <div
        class="review-player group/player min-w-0 [&:fullscreen]:flex [&:fullscreen]:flex-col [&:fullscreen]:justify-center [&:fullscreen]:p-4 [&:fullscreen]:bg-paper group-[.is-fullscreen]/stage:flex-auto group-[.is-fullscreen]/stage:flex group-[.is-fullscreen]/stage:flex-col group-[.is-fullscreen]/stage:min-h-0"
        ref={player}
        style={{ "--review-video-ratio": String(media().ratio) }}
      >
        <div
          class={`review-recording-surface relative overflow-hidden rounded-md border border-line-subtle bg-[color-mix(in_srgb,var(--color-ink)_3%,transparent)] group-[:fullscreen]/player:w-[min(100%,calc((100dvh-12.5rem)*var(--review-video-ratio,1.77778)))] group-[:fullscreen]/player:mx-auto group-[.is-fullscreen]/stage:w-[min(100%,calc((100dvh-15.5rem)*var(--review-video-ratio,1.77778)))] group-[.is-fullscreen]/stage:mx-auto ${props.markingVideo ? "is-marking" : ""}`}
        >
          <Show
            when={isComplete()}
            fallback={
              <div class="review-video-empty p-3 rounded-sm bg-panel [&>h4]:m-0 [&>h4]:font-medium [&>p]:mb-0">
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
              style={cameraStageStyle()}
            >
              <video
                ref={video}
                class="block w-full h-auto bg-paper rounded-sm"
                preload="metadata"
                playsinline
                src={recordingSource()}
                aria-label={t("workspace.recordingTitle")}
                tabindex="0"
                onClick={togglePlayback}
                onKeyDown={(event) =>
                  handlePlayerKeyDown(event, {
                    currentSeconds: playhead,
                    togglePlayback,
                    seek,
                    toggleFullscreen: () => void toggleFullscreen(),
                  })
                }
                onPlay={() => {
                  if (video) video.playbackRate = prefs().speed;
                  setPaused(false);
                  startRaf();
                }}
                onPause={() => {
                  stopRaf();
                  if (!activeHold()) setPaused(true);
                }}
                onEnded={() => {
                  clearHold();
                  stopRaf();
                  setPaused(true);
                }}
                onLoadedMetadata={() => {
                  const { duration: nextDuration, ratio } = readVideoMetrics(
                    video,
                    props.view.recording,
                  );
                  setMedia((prev) => ({
                    ...prev,
                    duration: nextDuration,
                    ratio: ratio ?? prev.ratio,
                  }));
                }}
                onLoadedData={() => {
                  const { duration: nextDuration, ratio } = readVideoMetrics(
                    video,
                    props.view.recording,
                  );
                  if (video) video.playbackRate = prefs().speed;
                  const id = props.view.recording?.id;
                  if (restoredRecording !== id) {
                    restoredRecording = id;
                    seenChapters.clear();
                    seenProofs.clear();
                    if (video) {
                      const initialSec = resolveInitialPlayheadSeconds(
                        props.view.scenarios,
                        prefs().focusMode,
                      );
                      if (initialSec > 0 && initialSec < nextDuration) {
                        video.currentTime = initialSec;
                        const landed = scenarioAt(props.view.scenarios, initialSec);
                        if (landed) {
                          seenChapters.add(landed.id);
                          props.onSelectedScenario(landed.id);
                        }
                      }
                    }
                  }
                  const initialPlayhead = video?.currentTime ?? 0;
                  lastTimeMs = initialPlayhead * 1000;
                  setSmoothTimeMs(lastTimeMs);
                  setMedia((prev) => ({
                    kind: "ready",
                    paused: prev.kind === "ready" ? prev.paused : true,
                    playhead: initialPlayhead,
                    duration: nextDuration,
                    ratio: ratio ?? prev.ratio,
                  }));
                }}
                onSeeked={() => {
                  const currentMs = (video?.currentTime ?? 0) * 1000;
                  if (currentMs < lastTimeMs || currentMs <= 0) {
                    pruneSeenHolds(currentMs);
                  }
                  lastTimeMs = currentMs;
                  syncPlayhead();
                }}
                onError={() => {
                  clearHold();
                  stopRaf();
                  setMedia((prev) => ({
                    kind: "failed",
                    playhead: prev.playhead,
                    duration: prev.duration,
                    ratio: prev.ratio,
                  }));
                }}
                onTimeUpdate={() => {
                  syncPlayhead();
                  if (!rafId && video && !video.paused && !video.ended) {
                    maybeTriggerPlaybackHold(video.currentTime * 1000);
                  }
                }}
              >
                <track
                  kind="captions"
                  src={captionsURL()}
                  srclang={resolvedLocale()}
                  label={t("workspace.recordingCaptionsLabel")}
                />
                {t("workspace.recordingUnsupported")}
              </video>
              <CameraSpaceOverlays
                view={props.view}
                playhead={playhead()}
                markingVideo={props.markingVideo}
                camera={camera()}
                onFocusFeedback={props.onFocusFeedback}
              />
            </div>
          </Show>
          <RecordingSurfaceOverlays
            view={props.view}
            markingVideo={props.markingVideo}
            cameraTransform={camera().transform}
            keyLabel={camera().keyLabel}
            activeHold={activeHold()}
            onCancelMarkingOnEscape={cancelMarkingOnEscape}
            onSelectPoint={props.onSelectFramePoint}
          />
        </div>
        <Show when={isComplete() || props.showRecordingComposer || props.view.scenarios.length > 0}>
          <div class="review-stage-footer grid gap-2 pt-2">
            <Show when={isComplete() && prefs().captions}>
              <RecordingStatusBar
                scenarios={props.view.scenarios}
                selectedScenario={props.selectedScenario}
                activeCue={camera().activeCue}
              />
            </Show>
            <Show when={isComplete()}>
              <ReviewPlayerControls
                time={playhead()}
                duration={duration()}
                paused={paused() && !activeHold()}
                ready={duration() > 0 && !videoFailed()}
                fullscreen={fullscreen()}
                hideFullscreen={Boolean(props.onRequestStageFullscreen)}
                hasCues={hasFocusFeatures()}
                focusMode={prefs().focusMode}
                captionsEnabled={prefs().captions}
                speed={prefs().speed}
                scenarios={props.view.scenarios}
                feedback={props.view.feedback}
                recordingID={props.view.recording?.id ?? ""}
                canComment={!props.readOnly}
                commentDisabled={!videoReady() || props.locked}
                markingVideo={props.markingVideo}
                commentButtonRef={(el) => {
                  commentButton = el;
                }}
                onCommentKeyDown={cancelMarkingOnEscape}
                onToggleComment={() => {
                  cancelHoldAndSyncPause();
                  if (props.markingVideo) props.onCancelMarking();
                  else
                    void captureRecordingFrame({
                      video,
                      player,
                      recording: props.view.recording,
                      currentRecordingID: () => props.view.recording?.id,
                      hasDraftBody: props.hasDraftBody,
                      onOpenComposer: props.onOpenComposer,
                      onCapturedFrame: props.onCapturedFrame,
                      onError: props.onError,
                    });
                }}
                onPlay={togglePlayback}
                onSeek={seek}
                onFeedback={props.onFocusFeedback}
                onToggleFocus={toggleFocusMode}
                onToggleCaptions={toggleCaptions}
                onCycleSpeed={cycleSpeed}
                onFullscreen={() => {
                  if (props.onRequestStageFullscreen) props.onRequestStageFullscreen();
                  else void toggleFullscreen();
                }}
              />
            </Show>
            <Show when={props.showRecordingComposer}>{props.composer}</Show>
            <RecordingScenarioSummary
              view={props.view}
              selectedScenario={props.selectedScenario}
              onSelectScenario={(scenario) => {
                const untimed =
                  scenario.observationKind === "source" || scenario.hasRecordingPosition === false;
                if (untimed) video?.pause();
                props.onSelectedScenario(scenario.id);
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
              resetMedia();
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
