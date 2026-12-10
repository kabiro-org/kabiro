import { For, Show } from "solid-js";
import type { ReviewFeedback, VisualReview } from "#domain/review";
import { t } from "../../app/i18n/client";
import { createChangeEffect } from "../../app/realtime/reads";
import { Icon } from "../../app/ui/icon";
import { adjacentScenario, reviewTime, timedScenarios } from "./panel-state";

export type RecordingStageHandle = {
  pause(): void;
  currentTime(): number;
  seek(seconds: number, scenarioID?: string): void;
  scrollIntoView(): void;
  exitFullscreen(): Promise<void>;
};

export function handlePlayerKeyDown(
  event: KeyboardEvent,
  actions: {
    currentSeconds(): number;
    togglePlayback(): void;
    seek(seconds: number): void;
    toggleFullscreen(): void;
  },
) {
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  const key = event.key.toLowerCase();
  if (event.key === " " || key === "k") {
    event.preventDefault();
    actions.togglePlayback();
  } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
    event.preventDefault();
    actions.seek(actions.currentSeconds() + (event.key === "ArrowRight" ? 5 : -5));
  } else if (key === "f") {
    event.preventDefault();
    actions.toggleFullscreen();
  }
}

export function ReviewPlayerControls(props: {
  time: number;
  duration: number;
  paused: boolean;
  ready: boolean;
  fullscreen: boolean;
  hideFullscreen?: boolean | undefined;
  scenarios: VisualReview["scenarios"];
  feedback: ReviewFeedback[];
  recordingID: string;
  onPlay(): void;
  onSeek(seconds: number): void;
  onFeedback(item: ReviewFeedback): void;
  onFullscreen(): void;
}) {
  const progress = () =>
    props.duration > 0 ? Math.min(100, (props.time / props.duration) * 100) : 0;
  const position = (seconds: number) =>
    `${Math.min(99, Math.max(1, (seconds / (props.duration || 1)) * 100))}%`;
  const jump = (direction: -1 | 1) => {
    const chapter = adjacentScenario(props.scenarios, props.time, direction);
    if (chapter) props.onSeek(chapter.startedMs / 1000);
    else if (direction === -1) props.onSeek(0);
  };
  const timeline = () => (
    <div class="review-timeline flex-1 min-w-12 relative h-10 mx-2 @max-[24rem]/review-recording:-order-1 @max-[24rem]/review-recording:basis-full @max-[24rem]/review-recording:mx-2">
      <div
        class="review-timeline-track absolute inset-x-0 top-2 h-1 rounded-pill bg-line-default pointer-events-none"
        aria-hidden="true"
      >
        <span
          class="block h-full rounded-[inherit] bg-river-deep"
          style={{ width: `${progress()}%` }}
        />
        <For each={timedScenarios(props.scenarios)}>
          {(scenario) => (
            <i
              class="absolute w-[2px] h-2 -top-0.5 bg-paper outline-1 outline-line-default"
              style={{ left: position(scenario.startedMs / 1000) }}
            />
          )}
        </For>
      </div>
      <input
        type="range"
        class="absolute top-0 inset-x-0 w-full h-5 m-0 p-0 border-0 appearance-none bg-transparent cursor-pointer accent-river-deep pointer-coarse:-top-3 pointer-coarse:h-11 [&::-webkit-slider-runnable-track]:h-1 [&::-webkit-slider-runnable-track]:bg-transparent [&::-moz-range-track]:h-1 [&::-moz-range-track]:bg-transparent [&::-webkit-slider-thumb]:size-3 [&::-webkit-slider-thumb]:-mt-1 [&::-webkit-slider-thumb]:border-0 [&::-webkit-slider-thumb]:rounded-pill [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:bg-river-deep [&::-moz-range-thumb]:size-3 [&::-moz-range-thumb]:border-0 [&::-moz-range-thumb]:rounded-pill [&::-moz-range-thumb]:bg-river-deep"
        min="0"
        max={props.duration || 1}
        step="0.1"
        value={Math.min(props.time, props.duration)}
        aria-label={t("workspace.playerTimelineAria")}
        aria-valuetext={t("workspace.playerTimelineValue", {
          current: reviewTime(props.time, true),
          total: reviewTime(props.duration),
        })}
        disabled={!props.ready}
        onInput={(event) => props.onSeek(Number(event.currentTarget.value))}
      />
      <div class="review-timeline-feedback absolute top-4 inset-x-0 h-5 pointer-events-none">
        <For each={props.feedback}>
          {(item, index) => {
            const moment = () => {
              const annotation = item.annotation;
              return (annotation?.source === "recording" || annotation?.source === "terminal") &&
                annotation.recordingId === props.recordingID
                ? { seconds: annotation.timestampMs / 1000 }
                : undefined;
            };
            const isThread = () => item.kind === "thread" && item.state !== "resolved";
            return (
              <Show when={moment()}>
                {(time) => (
                  <button
                    type="button"
                    class={`review-timeline-marker ${isThread() ? "is-thread" : ""} absolute grid place-items-center size-6 min-h-6 p-0 border-0 shadow-none bg-transparent -translate-x-1/2 cursor-pointer pointer-events-auto`}
                    style={{ left: position(time().seconds) }}
                    aria-label={t("workspace.playerFeedbackMarkerAria", {
                      index: index() + 1,
                      time: reviewTime(time().seconds, true),
                    })}
                    title={t("workspace.playerFeedbackMarkerTitle", {
                      time: reviewTime(time().seconds, true),
                      body: item.messages[0]?.body ?? t("workspace.reviewFeedbackHeading"),
                    })}
                    disabled={!props.ready}
                    onClick={() => props.onFeedback(item)}
                  >
                    <span
                      class={
                        isThread()
                          ? "size-1.5 rounded-[1px] rotate-45 bg-warning"
                          : "size-1.5 rounded-pill bg-river-deep"
                      }
                    />
                  </button>
                )}
              </Show>
            );
          }}
        </For>
      </div>
    </div>
  );
  return (
    <fieldset class="review-player-controls border-0 m-0 pt-2 px-0 pb-0 min-w-0">
      <legend class="sr-only">{t("workspace.playerControlsLegend")}</legend>
      <div class="review-transport flex items-center gap-1 min-w-0 @max-[24rem]/review-recording:flex-wrap @max-[24rem]/review-recording:gap-y-0 @max-[24rem]/review-recording:gap-x-1">
        <button
          type="button"
          class="bare-icon review-play size-8 flex-none pointer-coarse:size-[var(--touch-target)]"
          aria-label={props.paused ? t("workspace.playerPlayAria") : t("workspace.playerPauseAria")}
          title={props.paused ? t("workspace.playerPlay") : t("common.pause")}
          disabled={!props.ready}
          onClick={props.onPlay}
        >
          <Icon name={props.paused ? "play" : "pause"} />
        </button>
        <button
          type="button"
          class="bare-icon size-8 flex-none pointer-coarse:size-[var(--touch-target)]"
          aria-label={t("workspace.playerPrevScenario")}
          title={t("workspace.playerPrevScenario")}
          disabled={!props.ready || props.time <= 0}
          onClick={() => jump(-1)}
        >
          <Icon name="skip-back" />
        </button>
        <button
          type="button"
          class="bare-icon size-8 flex-none pointer-coarse:size-[var(--touch-target)]"
          aria-label={t("workspace.playerNextScenario")}
          title={t("workspace.playerNextScenario")}
          disabled={!props.ready || !adjacentScenario(props.scenarios, props.time, 1)}
          onClick={() => jump(1)}
        >
          <Icon name="skip-forward" />
        </button>
        {timeline()}
        <span
          class="review-clock ms-1 text-xs whitespace-nowrap tabular-nums @max-[24rem]/review-recording:ms-2 [&>span]:text-ink-muted"
          aria-live="off"
        >
          {reviewTime(props.time, props.duration > 0 && props.duration < 10)}{" "}
          <span>/ {reviewTime(props.duration, props.duration > 0 && props.duration < 10)}</span>
        </span>
        <Show when={!props.hideFullscreen}>
          <button
            type="button"
            class="bare-icon review-fullscreen size-8 flex-none ms-1 @max-[24rem]/review-recording:ms-auto pointer-coarse:size-[var(--touch-target)]"
            aria-label={
              props.fullscreen
                ? t("workspace.playerExitFullScreen")
                : t("workspace.playerFullScreen")
            }
            title={
              props.fullscreen
                ? t("workspace.playerExitFullScreen")
                : t("workspace.playerFullScreen")
            }
            disabled={!props.ready}
            onClick={props.onFullscreen}
          >
            <Icon name="fullscreen" />
          </button>
        </Show>
      </div>
    </fieldset>
  );
}

function localizedScenarioStatusLabel(status: VisualReview["scenarios"][number]["status"]): string {
  if (status === "passed") return t("workspace.recordingScenarioStatusPassed");
  if (status === "failed") return t("workspace.recordingScenarioStatusFailed");
  if (status === "unverified") return t("workspace.recordingScenarioStatusUnverified");
  return t("workspace.recordingScenarioStatusInProgress");
}

function chapterIcon(status: VisualReview["scenarios"][number]["status"]): string {
  if (status === "passed") return "✓";
  if (status === "failed") return "✕";
  if (status === "unverified") return "○";
  return "●";
}

function compactScenarioNote(scenario: VisualReview["scenarios"][number]): string | undefined {
  if (scenario.status === "passed") return undefined;
  const raw = (scenario.observed || scenario.expected || "").replace(/\s+/g, " ").trim();
  if (!raw) {
    return scenario.status === "unverified" ? t("workspace.recordingCheckFlowManually") : undefined;
  }
  const firstSentence = raw.split(/(?<=[.!?])\s+/)[0] ?? raw;
  return firstSentence.length > 140 ? `${firstSentence.slice(0, 137).trimEnd()}…` : firstSentence;
}

/**
 * Horizontal chapter strip synchronized with video playback:
 * - Auto-scrolls the active chapter pill into view as the video plays.
 * - Passed chapters show zero Expected/Observed prose (just `✓ Title · 0:04`).
 * - Failed or manual-check chapters show at most one crisp single-line note.
 */
export function RecordingScenarioSummary(props: {
  view: VisualReview;
  selectedScenario: string;
  onSelectScenario(scenario: VisualReview["scenarios"][number]): void;
}) {
  let stripEl: HTMLFieldSetElement | undefined;

  createChangeEffect(
    () => props.selectedScenario,
    (activeId) => {
      if (!activeId || !stripEl) return;
      const el = stripEl.querySelector<HTMLButtonElement>(
        `button[data-scenario-id="${CSS.escape(activeId)}"]`,
      );
      if (el?.isConnected) {
        el.scrollIntoView({
          inline: "nearest",
          block: "nearest",
          behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth",
        });
      }
    },
  );

  const activeScenario = () =>
    props.view.scenarios.find((item) => item.id === props.selectedScenario);
  const activeNote = () => {
    const scenario = activeScenario();
    return scenario ? compactScenarioNote(scenario) : undefined;
  };

  return (
    <Show when={props.view.scenarios.length > 0}>
      <div class="review-chapter-strip-wrap flex flex-col gap-1.5 mt-2">
        <fieldset
          ref={stripEl}
          class="review-chapter-strip flex items-center gap-1.5 m-0 px-0 py-0.5 border-0 overflow-x-auto overscroll-x-contain [scrollbar-width:thin]"
          aria-label={t("workspace.recordingChaptersAria")}
        >
          <legend class="sr-only">{t("workspace.recordingChaptersAria")}</legend>
          <For each={props.view.scenarios} keyed={(scenario) => scenario.id}>
            {(scenario) => {
              const showTime = () =>
                scenario().observationKind !== "source" &&
                props.view.recording?.state === "complete" &&
                scenario().hasRecordingPosition !== false;
              const status = () => scenario().status ?? "unfinished";
              const markTone = () =>
                status() === "passed"
                  ? "text-success"
                  : status() === "failed"
                    ? "text-danger"
                    : status() === "unverified"
                      ? "text-warning"
                      : "text-river-deep animate-pulse text-[9px]";
              return (
                <button
                  type="button"
                  data-scenario-id={scenario().id}
                  class={`review-chapter-pill is-${status()} flex-none inline-flex items-center gap-1.5 min-h-[1.85rem] px-2.5 py-0 border border-line-subtle rounded-pill bg-card shadow-none text-ink-muted font-sans text-xs font-medium leading-none whitespace-nowrap cursor-pointer hover:text-ink hover:border-line-strong aria-pressed:bg-accent aria-pressed:border-line-accent aria-pressed:text-ink pointer-coarse:min-h-[var(--touch-target)] pointer-coarse:min-w-[var(--touch-target)]`}
                  aria-pressed={props.selectedScenario === scenario().id ? "true" : "false"}
                  title={`${localizedScenarioStatusLabel(scenario().status)} · ${scenario().title}`}
                  onClick={() => props.onSelectScenario(scenario())}
                >
                  <span
                    class={`review-chapter-mark is-${status()} ${markTone()}`}
                    aria-hidden="true"
                  >
                    {chapterIcon(scenario().status)}
                  </span>
                  <span class="review-chapter-title max-w-[18rem] overflow-hidden text-ellipsis">
                    {scenario().title}
                  </span>
                  <Show when={showTime()}>
                    <span class="review-chapter-time text-ink-soft tabular-nums">
                      {reviewTime(scenario().startedMs / 1000, true)}
                    </span>
                  </Show>
                  <Show when={status() === "unverified"}>
                    <span class="review-chapter-tag text-warning text-xs">
                      {t("workspace.recordingCheckManually")}
                    </span>
                  </Show>
                </button>
              );
            }}
          </For>
        </fieldset>
        <Show when={activeNote()}>
          {(note) => (
            <p
              class={`review-chapter-note is-${activeScenario()?.status ?? "unverified"} m-0 px-2.5 py-1.5 rounded-sm bg-panel text-ink-muted font-sans text-xs font-normal leading-[1.4]`}
              role="note"
            >
              <strong
                class={
                  activeScenario()?.status === "failed"
                    ? "text-danger"
                    : activeScenario()?.status === "unverified"
                      ? "text-warning"
                      : undefined
                }
              >
                {activeScenario()?.status === "failed"
                  ? t("workspace.recordingFailedPrefix")
                  : t("workspace.recordingCheckManuallyPrefix")}
              </strong>{" "}
              {note()}
            </p>
          )}
        </Show>
      </div>
    </Show>
  );
}
