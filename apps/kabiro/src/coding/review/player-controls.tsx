import { createMemo, For, Show } from "solid-js";
import type { ReviewCue, ReviewFeedback, VisualReview } from "#domain/review";
import { type TranslationKey, t } from "../../app/i18n/client";
import { createChangeEffect } from "../../app/realtime/reads";
import { Icon, type IconName } from "../../app/ui/icon";
import type { ReviewPlaybackSpeed } from "./camera";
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

const TRANSPORT_BTN_CLASS = "bare-icon size-8 flex-none pointer-coarse:size-[var(--touch-target)]";

function TransportButton(props: {
  class?: string;
  icon: IconName;
  ariaLabel: string;
  title: string;
  disabled: boolean;
  onClick(): void;
}) {
  return (
    <button
      type="button"
      class={`${TRANSPORT_BTN_CLASS}${props.class ? ` ${props.class}` : ""}`}
      aria-label={props.ariaLabel}
      title={props.title}
      disabled={props.disabled}
      onClick={() => props.onClick()}
    >
      <Icon name={props.icon} />
    </button>
  );
}

const TRANSPORT_PILL_CLASS =
  "inline-flex items-center justify-center h-6 px-2 rounded-xs border-0 bg-transparent text-ink-muted font-sans text-xs font-medium leading-none whitespace-nowrap cursor-pointer transition-colors hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] hover:text-ink aria-pressed:bg-[color-mix(in_srgb,var(--color-ink)_9%,transparent)] aria-pressed:text-ink disabled:opacity-40 disabled:cursor-default pointer-coarse:min-h-[var(--touch-target)]";

export function ReviewPlayerControls(props: {
  time: number;
  duration: number;
  paused: boolean;
  ready: boolean;
  fullscreen: boolean;
  hideFullscreen?: boolean | undefined;
  hasCues: boolean;
  focusMode: boolean;
  captionsEnabled: boolean;
  speed: ReviewPlaybackSpeed;
  scenarios: VisualReview["scenarios"];
  feedback: ReviewFeedback[];
  recordingID: string;
  canComment?: boolean | undefined;
  commentDisabled?: boolean | undefined;
  markingVideo?: boolean | undefined;
  commentButtonRef?: ((el: HTMLButtonElement) => void) | undefined;
  onCommentKeyDown?: ((event: KeyboardEvent) => void) | undefined;
  onToggleComment?: (() => void) | undefined;
  onPlay(): void;
  onSeek(seconds: number): void;
  onFeedback(item: ReviewFeedback): void;
  onToggleFocus(): void;
  onToggleCaptions(): void;
  onCycleSpeed(): void;
  onFullscreen(): void;
}) {
  const timed = createMemo(() => timedScenarios(props.scenarios));
  const hasNextChapter = () => {
    const list = timed();
    const last = list[list.length - 1];
    return Boolean(last && last.startedMs > props.time * 1000 + 50);
  };
  const progress = () =>
    props.duration > 0 ? Math.min(100, (props.time / props.duration) * 100) : 0;
  const position = (seconds: number) =>
    `${Math.min(99, Math.max(1, (seconds / (props.duration || 1)) * 100))}%`;
  const precise = () => props.duration > 0 && props.duration < 10;
  const jump = (direction: -1 | 1) => {
    const chapter = adjacentScenario(timed(), props.time, direction);
    if (chapter) props.onSeek(chapter.startedMs / 1000);
    else if (direction === -1) props.onSeek(0);
  };
  const fullscreenLabel = () =>
    t(props.fullscreen ? "workspace.playerExitFullScreen" : "workspace.playerFullScreen");

  return (
    <fieldset class="review-player-controls border-0 m-0 pt-0.5 px-0 pb-0 min-w-0">
      <legend class="sr-only">{t("workspace.playerControlsLegend")}</legend>
      <div class="review-transport flex items-center gap-1 min-w-0 @max-[30rem]/review-recording:flex-wrap @max-[30rem]/review-recording:gap-y-1 @max-[30rem]/review-recording:gap-x-1">
        <TransportButton
          class="review-play"
          icon={props.paused ? "play" : "pause"}
          ariaLabel={t(props.paused ? "workspace.playerPlayAria" : "workspace.playerPauseAria")}
          title={t(props.paused ? "workspace.playerPlay" : "common.pause")}
          disabled={!props.ready}
          onClick={props.onPlay}
        />
        <TransportButton
          icon="skip-back"
          ariaLabel={t("workspace.playerPrevScenario")}
          title={t("workspace.playerPrevScenario")}
          disabled={!props.ready || props.time <= 0}
          onClick={() => jump(-1)}
        />
        <TransportButton
          icon="skip-forward"
          ariaLabel={t("workspace.playerNextScenario")}
          title={t("workspace.playerNextScenario")}
          disabled={!props.ready || !hasNextChapter()}
          onClick={() => jump(1)}
        />
        <div class="review-timeline flex-1 min-w-12 relative h-10 mx-2 @max-[30rem]/review-recording:-order-1 @max-[30rem]/review-recording:basis-full @max-[30rem]/review-recording:mx-2">
          <div
            class="review-timeline-track absolute inset-x-0 top-2 h-1 rounded-pill bg-[color-mix(in_srgb,var(--color-ink)_14%,transparent)] pointer-events-none"
            aria-hidden="true"
          >
            <span
              class="block h-full rounded-[inherit] bg-ink"
              style={{ width: `${progress()}%` }}
            />
            <For each={timed()} keyed={(scenario) => scenario.id}>
              {(scenario) => (
                <i
                  class="absolute w-[2px] h-2 -top-0.5 bg-paper outline-1 outline-line-default"
                  style={{ left: position(scenario().startedMs / 1000) }}
                />
              )}
            </For>
          </div>
          <input
            type="range"
            class="absolute top-0 inset-x-0 w-full h-5 m-0 p-0 border-0 appearance-none bg-transparent cursor-pointer accent-ink pointer-coarse:-top-3 pointer-coarse:h-11 [&::-webkit-slider-runnable-track]:h-1 [&::-webkit-slider-runnable-track]:bg-transparent [&::-moz-range-track]:h-1 [&::-moz-range-track]:bg-transparent [&::-webkit-slider-thumb]:size-2.5 [&::-webkit-slider-thumb]:-mt-[3px] [&::-webkit-slider-thumb]:border-0 [&::-webkit-slider-thumb]:rounded-pill [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:bg-ink [&::-moz-range-thumb]:size-2.5 [&::-moz-range-thumb]:border-0 [&::-moz-range-thumb]:rounded-pill [&::-moz-range-thumb]:bg-ink"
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
            <For each={props.feedback} keyed={(item) => item.id}>
              {(item, index) => {
                const moment = () => {
                  const annotation = item().annotation;
                  return annotation?.source === "recording" &&
                    annotation.recordingId === props.recordingID
                    ? { seconds: annotation.timestampMs / 1000 }
                    : undefined;
                };
                const isThread = () => item().kind === "thread" && item().state !== "resolved";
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
                          body: item().messages[0]?.body ?? t("common.feedback"),
                        })}
                        disabled={!props.ready}
                        onClick={() => props.onFeedback(item())}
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
        <span
          class="review-clock ms-1 text-xs whitespace-nowrap tabular-nums @max-[30rem]/review-recording:ms-2 [&>span]:text-ink-muted"
          aria-live="off"
        >
          {reviewTime(props.time, precise())} <span>/ {reviewTime(props.duration, precise())}</span>
        </span>
        <Show when={props.hasCues}>
          <button
            type="button"
            class={`review-focus-toggle ms-1 ${TRANSPORT_PILL_CLASS}`}
            aria-label={t("workspace.playerFocusToggleAria")}
            aria-pressed={props.focusMode ? "true" : "false"}
            title={t("workspace.playerFocusToggleAria")}
            disabled={!props.ready}
            onClick={() => props.onToggleFocus()}
          >
            {t(props.focusMode ? "workspace.playerFocusMode" : "workspace.playerFullMode")}
          </button>
        </Show>
        <Show when={props.hasCues || props.scenarios.length > 0}>
          <button
            type="button"
            class={`review-captions-toggle ms-0.5 ${TRANSPORT_PILL_CLASS}`}
            aria-label={t("workspace.playerCaptionsToggleAria")}
            aria-pressed={props.captionsEnabled ? "true" : "false"}
            title={t("workspace.playerCaptionsToggleAria")}
            disabled={!props.ready}
            onClick={() => props.onToggleCaptions()}
          >
            {t("workspace.playerCaptionsToggle")}
          </button>
        </Show>
        <button
          type="button"
          class={`review-speed-toggle ms-0.5 tabular-nums ${TRANSPORT_PILL_CLASS}`}
          aria-label={t("workspace.playerSpeedAria", { speed: props.speed })}
          title={t("workspace.playerSpeedAria", { speed: props.speed })}
          disabled={!props.ready}
          onClick={() => props.onCycleSpeed()}
        >
          {props.speed}×
        </button>
        <Show when={props.canComment && props.onToggleComment}>
          <button
            ref={props.commentButtonRef}
            type="button"
            class={`review-comment-fab ms-1 gap-1 ${TRANSPORT_PILL_CLASS} text-ink aria-pressed:bg-ink aria-pressed:text-ink-inverse [&>svg]:size-3`}
            disabled={props.commentDisabled}
            aria-pressed={props.markingVideo ? "true" : "false"}
            onKeyDown={(event) => props.onCommentKeyDown?.(event)}
            onClick={() => props.onToggleComment?.()}
          >
            <Icon name="comment" />
            <span>{t(props.markingVideo ? "common.cancel" : "workspace.recordingComment")}</span>
          </button>
        </Show>
        <Show when={!props.hideFullscreen}>
          <TransportButton
            class="review-fullscreen ms-1 @max-[30rem]/review-recording:ms-auto"
            icon="fullscreen"
            ariaLabel={fullscreenLabel()}
            title={fullscreenLabel()}
            disabled={!props.ready}
            onClick={props.onFullscreen}
          />
        </Show>
      </div>
    </fieldset>
  );
}

const SCENARIO_STATUS_META: Record<
  "passed" | "failed" | "unverified" | "unfinished",
  { label: TranslationKey; icon: string; tone: string }
> = {
  passed: { label: "workspace.recordingScenarioStatusPassed", icon: "✓", tone: "text-success" },
  failed: { label: "common.chatActivityFailed", icon: "✕", tone: "text-danger" },
  unverified: { label: "workspace.recordingCheckManually", icon: "○", tone: "text-warning" },
  unfinished: {
    label: "workspace.recordingScenarioStatusInProgress",
    icon: "●",
    tone: "text-river-deep animate-pulse text-[9px]",
  },
};

export function scenarioStatusMark(status: VisualReview["scenarios"][number]["status"]): {
  icon: string;
  tone: string;
} {
  const meta = SCENARIO_STATUS_META[status ?? "unfinished"];
  return { icon: meta.icon, tone: meta.tone };
}

function formatCueBeat(cue: ReviewCue | undefined): string | undefined {
  if (!cue) return undefined;
  switch (cue.kind) {
    case "click":
      return cue.label
        ? t("workspace.recordingCueClick", { label: cue.label })
        : t("workspace.recordingCueClickUnnamed");
    case "fill":
      return cue.label
        ? t("workspace.recordingCueFill", { label: cue.label })
        : t("workspace.recordingCueFillUnnamed");
    case "navigate":
      return cue.label ? t("workspace.recordingCueNavigate", { path: cue.label }) : undefined;
    case "key":
      return cue.label ? t("workspace.recordingCueKey", { key: cue.label }) : undefined;
    default:
      return undefined;
  }
}

export function RecordingStatusBar(props: {
  scenarios: VisualReview["scenarios"];
  selectedScenario: string;
  activeCue: ReviewCue | undefined;
}) {
  const timed = createMemo(() => timedScenarios(props.scenarios));
  const current = createMemo(() => {
    const list = timed();
    const index = list.findIndex((item) => item.id === props.selectedScenario);
    const matched = index >= 0 ? list[index] : undefined;
    if (matched) return { scenario: matched, index: index + 1, total: list.length };
    const fallback = props.scenarios.find((item) => item.id === props.selectedScenario);
    return fallback ? { scenario: fallback, index: 0, total: list.length } : undefined;
  });
  const beatText = createMemo(() => {
    const scenario = current()?.scenario;
    const cue = props.activeCue;
    const cueBelongsToScenario =
      !scenario ||
      scenario.hasRecordingPosition === false ||
      !cue ||
      cue.tMs >= scenario.startedMs - 50;
    const cueText = cueBelongsToScenario ? formatCueBeat(cue) : undefined;
    if (cueText) return cueText;
    if (scenario && (scenario.status === "failed" || scenario.status === "unverified")) {
      const note = (scenario.observed || scenario.expected || "").replace(/\s+/g, " ").trim();
      if (note) return note.length > 110 ? `${note.slice(0, 107).trimEnd()}…` : note;
    }
    return undefined;
  });
  const hasContent = () => Boolean(current() || beatText());
  return (
    <Show when={hasContent()}>
      <div
        class="review-status-bar flex items-center gap-2 min-h-6 px-2 py-0.5 rounded-xs bg-metadata/75 text-ink-soft font-sans text-xs leading-tight min-w-0 group-[:fullscreen]/player:mx-auto group-[:fullscreen]/player:w-full group-[:fullscreen]/player:max-w-[48rem] group-[.is-fullscreen]/stage:mx-auto group-[.is-fullscreen]/stage:w-full group-[.is-fullscreen]/stage:max-w-[48rem]"
        role="status"
        aria-label={t("workspace.recordingStatusBarAria")}
      >
        <Show when={current()}>
          {(entry) => {
            const mark = () => scenarioStatusMark(entry().scenario.status);
            return (
              <>
                <Show when={entry().index > 0}>
                  <span class="flex-none text-ink-muted tabular-nums">
                    {entry().index}/{entry().total}
                  </span>
                </Show>
                <span class={`flex-none ${mark().tone}`} aria-hidden="true">
                  {mark().icon}
                </span>
                <span class="text-ink font-medium truncate">{entry().scenario.title}</span>
              </>
            );
          }}
        </Show>
        <Show when={beatText()}>
          {(beat) => (
            <>
              <Show when={current()}>
                <span class="flex-none text-ink-faint" aria-hidden="true">
                  ·
                </span>
              </Show>
              <span class="text-ink-muted truncate">{beat()}</span>
            </>
          )}
        </Show>
      </div>
    </Show>
  );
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
      <div class="review-chapter-strip-wrap flex flex-col gap-1.5 mt-0.5">
        <fieldset
          ref={stripEl}
          class="review-chapter-strip flex flex-nowrap items-center gap-1.5 m-0 px-0 py-0.5 border-0 overflow-x-auto [scrollbar-width:thin]"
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
              const meta = () => SCENARIO_STATUS_META[status()];
              return (
                <button
                  type="button"
                  data-scenario-id={scenario().id}
                  class={`review-chapter-pill is-${status()} flex-none inline-flex items-center gap-1.5 min-h-[1.7rem] px-2.5 py-0 border-0 rounded-xs bg-[color-mix(in_srgb,var(--color-ink)_4%,transparent)] shadow-none text-ink-muted font-sans text-xs font-medium leading-none whitespace-nowrap cursor-pointer transition-colors hover:bg-[color-mix(in_srgb,var(--color-ink)_8%,transparent)] hover:text-ink aria-pressed:bg-[color-mix(in_srgb,var(--color-ink)_10%,transparent)] aria-pressed:text-ink pointer-coarse:min-h-[var(--touch-target)] pointer-coarse:min-w-[var(--touch-target)]`}
                  aria-pressed={props.selectedScenario === scenario().id ? "true" : "false"}
                  title={`${t(meta().label)} · ${scenario().title}`}
                  onClick={() => props.onSelectScenario(scenario())}
                >
                  <span
                    class={`review-chapter-mark is-${status()} ${meta().tone}`}
                    aria-hidden="true"
                  >
                    {meta().icon}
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
                {t(
                  activeScenario()?.status === "failed"
                    ? "workspace.recordingFailedPrefix"
                    : "workspace.recordingCheckManuallyPrefix",
                )}
              </strong>{" "}
              {note()}
            </p>
          )}
        </Show>
      </div>
    </Show>
  );
}
