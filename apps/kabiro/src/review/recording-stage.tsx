import type { JSX } from "@solidjs/web";
import { createEffect, createMemo, createSignal, onCleanup, Show } from "solid-js";
import type { ReviewFeedback, VisualReview } from "#domain/conversation/visual-review";
import { resolvedLocale, t } from "../i18n/client";
import {
  initialMediaState,
  markMediaFailed,
  markMediaLoaded,
  type RecordingMediaState,
  resetMediaForRecording,
  setMediaPaused,
  setMediaPlayhead,
  updateMediaMetadata,
} from "./panel-machine";
import {
  buildWebVttCaptions,
  type PanelReviewCapture,
  shouldPreservePausedScenario,
} from "./panel-state";
import { scenarioAt } from "./playback";
import { ReviewPlayerControls } from "./player-controls";
import {
  captureRecordingFrame,
  readVideoMetrics,
  restoreRetainedPlayhead,
} from "./recording-capture";
import { RecordingScenarioSummary, RecordingSurfaceOverlays } from "./recording-scenarios";

function localizedRecordingEmptyMessage(recording: VisualReview["recording"] | undefined): string {
  if (recording?.state === "deleted") return t("workspace.recordingEmptyDeleted");
  if (["recording", "intended"].includes(recording?.state ?? ""))
    return t("workspace.recordingEmptyCapturing");
  return recording?.reason ?? t("workspace.recordingEmptyNone");
}

export type RecordingStageHandle = {
  pause(): void;
  currentTime(): number;
  seek(seconds: number, scenarioID?: string): void;
  scrollIntoView(): void;
  exitFullscreen(): Promise<void>;
};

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
  const [media, setMedia] = createSignal<RecordingMediaState>(initialMediaState());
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
    setMedia(resetMediaForRecording);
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

  createEffect(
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
    setMedia((prev) => setMediaPlayhead(prev, video?.currentTime ?? 0));
    const selected = props.view.scenarios.find((item) => item.id === props.selectedScenario);
    if (video.paused && shouldPreservePausedScenario(selected, video.currentTime)) return;
    props.onSelectedScenario(scenarioAt(props.view.scenarios, video.currentTime)?.id ?? "");
  };

  const seek = (seconds: number, scenarioID?: string) => {
    if (!video) return;
    video.currentTime = Math.max(0, Math.min(duration(), seconds));
    setMedia((prev) => setMediaPlayhead(prev, video?.currentTime ?? 0));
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
              onKeyDown={(event) => {
                if (event.ctrlKey || event.metaKey || event.altKey) return;
                if (event.key === " " || event.key.toLowerCase() === "k") {
                  event.preventDefault();
                  togglePlayback();
                } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
                  event.preventDefault();
                  seek(playhead() + (event.key === "ArrowRight" ? 5 : -5));
                } else if (event.key.toLowerCase() === "f") {
                  event.preventDefault();
                  void toggleFullscreen();
                }
              }}
              onPlay={() => setMedia((prev) => setMediaPaused(prev, false))}
              onPause={() => setMedia((prev) => setMediaPaused(prev, true))}
              onEnded={() => setMedia((prev) => setMediaPaused(prev, true))}
              onLoadedMetadata={() => {
                const { duration: nextDuration, ratio } = readVideoMetrics(
                  video,
                  props.view.recording,
                );
                setMedia((prev) => updateMediaMetadata(prev, nextDuration, ratio));
              }}
              onLoadedData={() => {
                const { duration: nextDuration, ratio } = readVideoMetrics(
                  video,
                  props.view.recording,
                );
                setMedia((prev) =>
                  markMediaLoaded(prev, video?.currentTime ?? 0, nextDuration, ratio),
                );
                const id = props.view.recording?.id;
                if (restoredRecording === id) return;
                restoredRecording = id;
                restoreRetainedPlayhead(video, props.viewKey, id);
              }}
              onSeeked={syncPlayhead}
              onError={() => setMedia(markMediaFailed)}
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
              setMedia(resetMediaForRecording);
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
