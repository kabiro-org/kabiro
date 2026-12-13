import type { JSX } from "@solidjs/web";
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import type { ReviewFeedback, VisualReview } from "#domain/review";
import { resolvedLocale, t } from "../../app/i18n/client";
import { createChangeEffect } from "../../app/realtime/reads";
import { Icon } from "../../app/ui/icon";
import {
  buildWebVttCaptions,
  getRetainedReviewView,
  type PanelReviewCapture,
  type RecordingMediaState,
  scenarioAt,
  shouldPreservePausedScenario,
} from "./panel-state";
import {
  handlePlayerKeyDown,
  RecordingScenarioSummary,
  type RecordingStageHandle,
  ReviewPlayerControls,
} from "./player-controls";

function localizedRecordingEmptyMessage(recording: VisualReview["recording"] | undefined): string {
  if (recording?.state === "deleted") return t("workspace.recordingEmptyDeleted");
  if (["recording", "intended"].includes(recording?.state ?? ""))
    return t("workspace.recordingEmptyCapturing");
  return recording?.reason ?? t("workspace.recordingEmptyNone");
}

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

function restoreRetainedPlayhead(
  video: HTMLVideoElement | undefined,
  viewKey: string,
  recordingID: string | undefined,
) {
  const retained = getRetainedReviewView(viewKey);
  if (
    video &&
    retained &&
    retained.recordingID === recordingID &&
    Number.isFinite(video.duration) &&
    Math.abs(video.currentTime - retained.time) > 0.05
  )
    video.currentTime = Math.min(retained.time, video.duration);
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
    await document.exitFullscreen().catch(() => {});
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
      options.onError("This frame did not load. Seek again before annotating.");
      return;
    }
  }
  const canvas = document.createElement("canvas");
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  if (!canvas.width || !canvas.height) {
    options.onError("Wait for the video to load before annotating.");
    return;
  }
  if (options.currentRecordingID() !== recording.id || video.currentSrc !== source) {
    options.onError("The QA recording changed. Choose a frame from the current recording.");
    return;
  }
  canvas.getContext("2d")?.drawImage(video, 0, 0);
  const timestampMs = Math.round(video.currentTime * 1000);
  const frame = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, "image/jpeg", 0.88),
  );
  if (!frame) return;
  options.onCapturedFrame({
    id: crypto.randomUUID(),
    frame,
    context: { source: "recording", recordingId: recording.id, timestampMs },
    timestampMs,
    page: `QA ${recording.commitSha.slice(0, 8)}`,
  });
}

function RecordingSurfaceOverlays(props: {
  view: VisualReview;
  playhead: number;
  readOnly: boolean;
  videoReady: boolean;
  locked: boolean;
  markingVideo: boolean;
  commentButtonRef: (el: HTMLButtonElement) => void;
  onCancelMarkingOnEscape(event: KeyboardEvent): void;
  onToggleComment(): void;
  onSelectPoint(x: number, y: number, rect: DOMRect): void;
  onFocusFeedback(item: ReviewFeedback): void;
}) {
  return (
    <>
      <Show when={!props.markingVideo && props.view.recording?.state === "complete"}>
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
                    class="review-video-pin absolute z-[2] grid place-items-center min-w-8 min-h-8 aspect-square p-1 -translate-x-1/2 -translate-y-1/2 border-2 border-ink-inverse rounded-[50%_50%_50%_3px] shadow-none text-ink-inverse bg-river-deep font-sans text-xs font-medium leading-none"
                    aria-label={t("workspace.recordingOpenFeedbackAria", { index: index() + 1 })}
                    style={{ left: `${region().x * 100}%`, top: `${region().y * 100}%` }}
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
      <Show when={props.view.recording?.state === "complete" && !props.readOnly}>
        <button
          ref={props.commentButtonRef}
          type="button"
          class="review-comment-fab quiet-button absolute end-3 bottom-3 z-[3] bg-popover shadow-float"
          disabled={!props.videoReady || props.locked}
          aria-pressed={props.markingVideo ? "true" : "false"}
          onKeyDown={props.onCancelMarkingOnEscape}
          onClick={props.onToggleComment}
        >
          <Icon name="comment" />
          {props.markingVideo ? t("common.cancel") : t("workspace.recordingComment")}
        </button>
      </Show>
      <Show when={props.markingVideo}>
        <button
          type="button"
          class="review-video-selection absolute inset-0 z-[2] bg-transparent border-0 rounded-sm shadow-none cursor-crosshair w-full"
          aria-label={t("workspace.recordingChoosePointAria")}
          onKeyDown={props.onCancelMarkingOnEscape}
          onClick={(event) => {
            const rect = event.currentTarget.getBoundingClientRect();
            const x =
              event.detail === 0
                ? 0.5
                : Math.max(0, Math.min(0.999, (event.clientX - rect.x) / rect.width));
            const y =
              event.detail === 0
                ? 0.5
                : Math.max(0, Math.min(0.999, (event.clientY - rect.y) / rect.height));
            props.onSelectPoint(x, y, rect);
          }}
        >
          <span class="absolute top-3 start-3 max-w-[calc(100%-var(--space-6))] bg-popover text-ink px-3 py-2 rounded-xs">
            {t("workspace.recordingClickToPin")}
          </span>
        </button>
      </Show>
    </>
  );
}

export function RecordingStage(props: {
  view: VisualReview;
  viewKey: string;
  mediaURL(id: string): string;
  active?: boolean | undefined;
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
  onSelectFramePoint(x: number, y: number, rect: DOMRect): void;
  onFocusFeedback(item: ReviewFeedback): void;
  onError(message: string): void;
  onStageReady(handle: RecordingStageHandle): void;
  onRequestStageFullscreen?: (() => void) | undefined;
}) {
  const [media, setMedia] = createSignal<RecordingMediaState>({
    kind: "loading",
    playhead: 0,
    duration: 0,
    ratio: 16 / 9,
  });
  const resetMedia = () =>
    setMedia((prev) => ({
      kind: "loading",
      playhead: prev.playhead,
      duration: 0,
      ratio: prev.ratio,
    }));
  const [fullscreen, setFullscreen] = createSignal(false);
  const [captionsURL, setCaptionsURL] = createSignal("");
  let video: HTMLVideoElement | undefined;
  let player: HTMLDivElement | undefined;
  let commentButton: HTMLButtonElement | undefined;
  let restoredRecording: string | undefined;

  const videoReady = () => media().kind === "ready";
  const videoFailed = () => media().kind === "failed";
  const paused = () => {
    const state = media();
    return state.kind === "ready" ? state.paused : true;
  };
  const playhead = () => media().playhead;
  const duration = () => media().duration;

  const recordingIdentity = createMemo(() => props.view.recording?.id);
  const recordingSource = createMemo(() => {
    const id = recordingIdentity();
    return id ? props.mediaURL(id) : undefined;
  });
  const completedRecording = createMemo(() => {
    const recording = props.view.recording;
    return recording?.state === "complete" ? { view: props.view, recording } : undefined;
  });

  createEffect(recordingIdentity, () => {
    resetMedia();
    restoredRecording = undefined;
  });

  const captionPayload = createMemo(() =>
    JSON.stringify({
      scenarios: props.view.scenarios,
      duration: props.view.recording?.durationMs ?? 0,
    }),
  );
  createEffect(captionPayload, (value) => {
    const { scenarios, duration: durationMs } = JSON.parse(value) as {
      scenarios: VisualReview["scenarios"];
      duration: number;
    };
    const url = URL.createObjectURL(
      new Blob([buildWebVttCaptions(scenarios, durationMs)], { type: "text/vtt" }),
    );
    setCaptionsURL(url);
    return () => URL.revokeObjectURL(url);
  });

  createChangeEffect(
    () => props.active,
    (active) => {
      if (active === false) video?.pause();
    },
  );

  const pauseHidden = () => {
    if (document.visibilityState === "hidden") video?.pause();
  };
  const fullscreenChanged = () => setFullscreen(document.fullscreenElement === player);
  document.addEventListener("visibilitychange", pauseHidden);
  document.addEventListener("fullscreenchange", fullscreenChanged);
  onCleanup(() => {
    document.removeEventListener("visibilitychange", pauseHidden);
    document.removeEventListener("fullscreenchange", fullscreenChanged);
  });

  const syncPlayhead = () => {
    if (!video) return;
    setMedia((prev) => ({ ...prev, playhead: video?.currentTime ?? 0 }));
    const selected = props.view.scenarios.find((item) => item.id === props.selectedScenario);
    if (video.paused && shouldPreservePausedScenario(selected, video.currentTime)) return;
    props.onSelectedScenario(scenarioAt(props.view.scenarios, video.currentTime)?.id ?? "");
  };

  const seek = (seconds: number, scenarioID?: string) => {
    if (!video) return;
    video.currentTime = Math.max(0, Math.min(duration(), seconds));
    setMedia((prev) => ({ ...prev, playhead: video?.currentTime ?? 0 }));
    // Apply the seek intent directly. A state reread in this same event can
    // still see the preceding selection; later media events sync playback.
    props.onSelectedScenario(
      scenarioID ?? scenarioAt(props.view.scenarios, video.currentTime)?.id ?? "",
    );
  };

  props.onStageReady({
    pause: () => video?.pause(),
    currentTime: () => video?.currentTime ?? 0,
    seek,
    scrollIntoView: () => video?.scrollIntoView({ block: "nearest" }),
    exitFullscreen: async () => {
      if (document.fullscreenElement === player) await document.exitFullscreen().catch(() => {});
    },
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
    if (!video.paused) video.pause();
    else {
      props.onSelectedScenario(scenarioAt(props.view.scenarios, video.currentTime)?.id ?? "");
      if (video.ended) seek(0);
      void video.play().catch(() => props.onError(t("workspace.recordingPlaybackFailed")));
    }
  };

  const toggleFullscreen = async () => {
    try {
      if (document.fullscreenElement === player) await document.exitFullscreen();
      else await player?.requestFullscreen();
    } catch {
      props.onError(t("workspace.recordingFullscreenUnavailable"));
    }
  };

  return (
    <div class="review-recording @container/review-recording min-w-0 group-[.is-fullscreen]/stage:flex-auto group-[.is-fullscreen]/stage:flex group-[.is-fullscreen]/stage:flex-col group-[.is-fullscreen]/stage:min-h-0">
      <div
        class="review-player group/player min-w-0 [&:fullscreen]:flex [&:fullscreen]:flex-col [&:fullscreen]:justify-center [&:fullscreen]:p-4 [&:fullscreen]:bg-paper group-[.is-fullscreen]/stage:flex-auto group-[.is-fullscreen]/stage:flex group-[.is-fullscreen]/stage:flex-col group-[.is-fullscreen]/stage:min-h-0"
        ref={player}
        style={{ "--review-video-ratio": String(media().ratio) }}
      >
        <div
          class={`review-recording-surface relative overflow-hidden border border-line-subtle rounded-md bg-card shadow-card group-[:fullscreen]/player:w-[min(100%,calc((100dvh-8rem)*var(--review-video-ratio,1.77778)))] group-[:fullscreen]/player:mx-auto group-[.is-fullscreen]/stage:w-[min(100%,calc((100dvh-11rem)*var(--review-video-ratio,1.77778)))] group-[.is-fullscreen]/stage:mx-auto ${props.markingVideo ? "is-marking" : ""}`}
        >
          <Show
            when={props.view.recording?.state === "complete"}
            fallback={
              <div class="review-video-empty p-3 rounded-sm bg-panel [&>h4]:m-0 [&>h4]:font-medium [&>p]:mb-0">
                <h4>{t("workspace.recordingTitle")}</h4>
                <p>{localizedRecordingEmptyMessage(props.view.recording)}</p>
                <p>{t("workspace.recordingAvailabilityNote")}</p>
              </div>
            }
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
              onPlay={() =>
                setMedia((prev) => (prev.kind === "ready" ? { ...prev, paused: false } : prev))
              }
              onPause={() =>
                setMedia((prev) => (prev.kind === "ready" ? { ...prev, paused: true } : prev))
              }
              onEnded={() =>
                setMedia((prev) => (prev.kind === "ready" ? { ...prev, paused: true } : prev))
              }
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
                setMedia((prev) => ({
                  kind: "ready",
                  paused: prev.kind === "ready" ? prev.paused : true,
                  playhead: video?.currentTime ?? 0,
                  duration: nextDuration,
                  ratio: ratio ?? prev.ratio,
                }));
                const id = props.view.recording?.id;
                if (restoredRecording === id) return;
                restoredRecording = id;
                restoreRetainedPlayhead(video, props.viewKey, id);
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
              <track
                kind="captions"
                src={captionsURL()}
                srclang={resolvedLocale()}
                label={t("workspace.recordingCaptionsLabel")}
              />
              {t("workspace.recordingUnsupported")}
            </video>
          </Show>
          <RecordingSurfaceOverlays
            view={props.view}
            playhead={playhead()}
            readOnly={props.readOnly}
            videoReady={videoReady()}
            locked={props.locked}
            markingVideo={props.markingVideo}
            commentButtonRef={(el) => {
              commentButton = el;
            }}
            onCancelMarkingOnEscape={cancelMarkingOnEscape}
            onToggleComment={() => {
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
            onSelectPoint={props.onSelectFramePoint}
            onFocusFeedback={props.onFocusFeedback}
          />
        </div>
        <Show when={completedRecording()}>
          {(current) => (
            <ReviewPlayerControls
              time={playhead()}
              duration={duration()}
              paused={paused()}
              ready={duration() > 0 && !videoFailed()}
              fullscreen={fullscreen()}
              hideFullscreen={Boolean(props.onRequestStageFullscreen)}
              scenarios={current().view.scenarios}
              feedback={current().view.feedback}
              recordingID={current().recording.id}
              onPlay={togglePlayback}
              onSeek={seek}
              onFeedback={props.onFocusFeedback}
              onFullscreen={() => {
                if (props.onRequestStageFullscreen) props.onRequestStageFullscreen();
                else void toggleFullscreen();
              }}
            />
          )}
        </Show>
        <Show when={props.showRecordingComposer}>{props.composer}</Show>
        <RecordingScenarioSummary
          view={props.view}
          selectedScenario={props.selectedScenario}
          onSelectScenario={(scenario) => {
            if (scenario.observationKind === "source" || scenario.hasRecordingPosition === false)
              video?.pause();
            props.onSelectedScenario(scenario.id);
            if (
              video &&
              props.view.recording?.state === "complete" &&
              scenario.observationKind !== "source" &&
              scenario.hasRecordingPosition !== false
            )
              seek(scenario.startedMs / 1000, scenario.id);
          }}
        />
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
