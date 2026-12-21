import { createMemo, For, onSettled, Show } from "solid-js";
import type { ReviewFeedback, VisualReview } from "#domain/review";
import { type TranslationKey, t } from "../../app/i18n/client";
import { Icon, type IconName } from "../../app/ui/icon";
import { Toggle, ToggleGroup } from "../../app/ui/tabs";
import {
  adjacentScenario,
  type ReviewPlaybackSpeed,
  reviewTime,
  timedScenarios,
} from "./panel-state";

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

const TRANSPORT_BTN = "bare-icon size-8 flex-none pointer-coarse:size-[var(--touch-target)]";
const TRANSPORT_PILL =
  "inline-flex items-center justify-center h-6 px-2 rounded-xs border-0 bg-transparent text-ink-muted font-sans text-xs font-medium leading-none whitespace-nowrap cursor-pointer transition-colors hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] hover:text-ink aria-pressed:bg-[color-mix(in_srgb,var(--color-ink)_9%,transparent)] aria-pressed:text-ink disabled:opacity-40 disabled:cursor-default pointer-coarse:min-h-[var(--touch-target)]";
const STAGE_BTN =
  "inline-flex items-center gap-1.5 min-h-[1.65rem] px-2 py-0 border-0 rounded-xs bg-transparent shadow-none text-ink-muted font-sans text-xs font-medium leading-none cursor-pointer transition-colors hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] hover:text-ink pointer-coarse:min-h-[var(--touch-target)] [&>svg]:size-[0.85rem]";
const SEGMENTED_TAB =
  "review-stage-tab inline-flex items-center gap-1.5 min-h-[1.65rem] px-2 py-0 border-0 rounded-xs bg-transparent shadow-none text-ink-muted font-sans text-xs font-medium leading-none cursor-pointer transition-colors hover:text-ink aria-pressed:bg-[color-mix(in_srgb,var(--color-ink)_8%,transparent)] aria-pressed:text-ink pointer-coarse:min-h-[var(--touch-target)] [&>svg]:size-[0.8rem]";

const SCENARIO_META: Record<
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

const clipText = (raw: string, max: number) =>
  raw.length > max ? `${raw.slice(0, max - 3).trimEnd()}…` : raw;

const TransportButton = (props: {
  class?: string;
  icon: IconName;
  label: string;
  title?: string;
  disabled: boolean;
  onClick(): void;
}) => (
  <button
    type="button"
    class={`${TRANSPORT_BTN}${props.class ? ` ${props.class}` : ""}`}
    aria-label={props.label}
    title={props.title ?? props.label}
    disabled={props.disabled}
    onClick={() => props.onClick()}
  >
    <Icon name={props.icon} />
  </button>
);

export function ReviewPlayerControls(props: {
  view: VisualReview;
  playback: {
    time: number;
    duration: number;
    paused: boolean;
    ready: boolean;
    speed: ReviewPlaybackSpeed;
  };
  focus: {
    available: boolean;
    enabled: boolean;
    onToggle(): void;
  };
  comment: {
    enabled: boolean;
    disabled: boolean;
    marking: boolean;
    buttonRef: (el: HTMLButtonElement) => void;
    onKeyDown: (e: KeyboardEvent) => void;
    onToggle: () => void;
  };
  actions: {
    onPlay(): void;
    onSeek(seconds: number, scenarioID?: string): void;
    onFeedback(item: ReviewFeedback): void;
    onCycleSpeed(): void;
  };
}) {
  const timed = createMemo(() => timedScenarios(props.view.scenarios));
  const pb = () => props.playback;
  const hasNextChapter = () => {
    const last = timed().at(-1);
    return Boolean(last && last.startedMs > pb().time * 1000 + 50);
  };
  const pos = (sec: number) => `${Math.min(99, Math.max(1, (sec / (pb().duration || 1)) * 100))}%`;
  const precise = () => pb().duration > 0 && pb().duration < 10;
  const jump = (dir: -1 | 1) => {
    const ch = adjacentScenario(timed(), pb().time, dir);
    if (ch) props.actions.onSeek(ch.startedMs / 1000, ch.id);
    else if (dir === -1) props.actions.onSeek(0);
  };

  return (
    <fieldset class="review-player-controls border-0 m-0 pt-0.5 px-0 pb-0 w-full min-w-0">
      <legend class="sr-only">{t("workspace.playerControlsLegend")}</legend>
      <div class="review-transport flex items-center gap-1 min-w-0 @max-[34rem]/review-recording:flex-wrap @max-[34rem]/review-recording:gap-y-1 @max-[34rem]/review-recording:gap-x-1">
        <TransportButton
          class="review-play"
          icon={pb().paused ? "play" : "pause"}
          label={t(pb().paused ? "workspace.playerPlayAria" : "workspace.playerPauseAria")}
          title={t(pb().paused ? "workspace.playerPlay" : "common.pause")}
          disabled={!pb().ready}
          onClick={props.actions.onPlay}
        />
        <Show when={timed().length > 0}>
          <TransportButton
            icon="skip-back"
            label={t("workspace.playerPrevScenario")}
            disabled={!pb().ready || pb().time <= 0}
            onClick={() => jump(-1)}
          />
          <TransportButton
            icon="skip-forward"
            label={t("workspace.playerNextScenario")}
            disabled={!pb().ready || !hasNextChapter()}
            onClick={() => jump(1)}
          />
        </Show>
        <div class="review-timeline flex-1 min-w-12 relative h-10 mx-2 @max-[34rem]/review-recording:-order-1 @max-[34rem]/review-recording:basis-full @max-[34rem]/review-recording:mx-2">
          <div
            class="review-timeline-track absolute inset-x-0 top-2 h-1 rounded-pill bg-[color-mix(in_srgb,var(--color-ink)_14%,transparent)] pointer-events-none"
            aria-hidden="true"
          >
            <span
              class="block h-full rounded-[inherit] bg-ink"
              style={{
                width: `${pb().duration > 0 ? Math.min(100, (pb().time / pb().duration) * 100) : 0}%`,
              }}
            />
            <For each={timed()} keyed={(s) => s.id}>
              {(s) => (
                <i
                  class="absolute w-[2px] h-2 -top-0.5 bg-paper outline-1 outline-line-default"
                  style={{ left: pos(s().startedMs / 1000) }}
                />
              )}
            </For>
          </div>
          <input
            type="range"
            class="absolute top-0 inset-x-0 w-full h-5 m-0 p-0 border-0 appearance-none bg-transparent cursor-pointer accent-ink pointer-coarse:-top-3 pointer-coarse:h-11 [&::-webkit-slider-runnable-track]:h-1 [&::-webkit-slider-runnable-track]:bg-transparent [&::-moz-range-track]:h-1 [&::-moz-range-track]:bg-transparent [&::-webkit-slider-thumb]:size-2.5 [&::-webkit-slider-thumb]:-mt-[3px] [&::-webkit-slider-thumb]:border-0 [&::-webkit-slider-thumb]:rounded-pill [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:bg-ink [&::-moz-range-thumb]:size-2.5 [&::-moz-range-thumb]:border-0 [&::-moz-range-thumb]:rounded-pill [&::-moz-range-thumb]:bg-ink"
            min="0"
            max={pb().duration || 1}
            step="0.1"
            value={Math.min(pb().time, pb().duration)}
            aria-label={t("workspace.playerTimelineAria")}
            aria-valuetext={t("workspace.playerTimelineValue", {
              current: reviewTime(pb().time, true),
              total: reviewTime(pb().duration),
            })}
            disabled={!pb().ready}
            onInput={(e) => props.actions.onSeek(Number(e.currentTarget.value))}
          />
          <div class="review-timeline-feedback absolute top-4 inset-x-0 h-5 pointer-events-none">
            <For each={props.view.feedback} keyed={(item) => item.id}>
              {(item, index) => {
                const moment = () => {
                  const a = item().annotation;
                  return a?.source === "recording" && a.recordingId === props.view.recording?.id
                    ? a.timestampMs / 1000
                    : undefined;
                };
                const isThread = () => item().kind === "thread" && item().state !== "resolved";
                return (
                  <Show when={moment() !== undefined}>
                    <button
                      type="button"
                      class={`review-timeline-marker ${isThread() ? "is-thread" : ""} absolute grid place-items-center size-6 min-h-6 p-0 border-0 shadow-none bg-transparent -translate-x-1/2 cursor-pointer pointer-events-auto`}
                      style={{ left: pos(moment() as number) }}
                      aria-label={t("workspace.playerFeedbackMarkerAria", {
                        index: index() + 1,
                        time: reviewTime(moment() as number, true),
                      })}
                      title={t("workspace.playerFeedbackMarkerTitle", {
                        time: reviewTime(moment() as number, true),
                        body: item().messages[0]?.body ?? t("common.feedback"),
                      })}
                      disabled={!pb().ready}
                      onClick={() => props.actions.onFeedback(item())}
                    >
                      <span
                        class={
                          isThread()
                            ? "size-1.5 rounded-[1px] rotate-45 bg-warning"
                            : "size-1.5 rounded-pill bg-river-deep"
                        }
                      />
                    </button>
                  </Show>
                );
              }}
            </For>
          </div>
        </div>
        <span
          class="review-clock ms-1 text-xs whitespace-nowrap tabular-nums @max-[34rem]/review-recording:ms-2 [&>span]:text-ink-muted"
          aria-live="off"
        >
          {reviewTime(pb().time, precise())} <span>/ {reviewTime(pb().duration, precise())}</span>
        </span>
        <Show when={props.focus.available}>
          <button
            type="button"
            class={`review-focus-toggle ms-0.5 ${TRANSPORT_PILL}`}
            aria-label={t("workspace.playerFocusToggleAria")}
            aria-pressed={props.focus.enabled ? "true" : "false"}
            title={t("workspace.playerFocusToggleAria")}
            disabled={!pb().ready}
            onClick={() => props.focus.onToggle()}
          >
            {t(props.focus.enabled ? "workspace.playerFocusMode" : "workspace.playerFullMode")}
          </button>
        </Show>
        <button
          type="button"
          class={`review-speed-toggle ms-0.5 tabular-nums ${TRANSPORT_PILL}`}
          aria-label={t("workspace.playerSpeedAria", { speed: pb().speed })}
          title={t("workspace.playerSpeedAria", { speed: pb().speed })}
          disabled={!pb().ready}
          onClick={() => props.actions.onCycleSpeed()}
        >
          {pb().speed}×
        </button>
        <Show when={props.comment.enabled}>
          <button
            ref={props.comment.buttonRef}
            type="button"
            class={`review-comment-fab ms-1 gap-1 ${TRANSPORT_PILL} text-ink aria-pressed:bg-ink aria-pressed:text-ink-inverse [&>svg]:size-3`}
            disabled={props.comment.disabled}
            aria-pressed={props.comment.marking ? "true" : "false"}
            onKeyDown={(e) => props.comment.onKeyDown(e)}
            onClick={() => props.comment.onToggle()}
          >
            <Icon name="comment" />
            <span>{t(props.comment.marking ? "common.cancel" : "workspace.recordingComment")}</span>
          </button>
        </Show>
      </div>
    </fieldset>
  );
}

export function RecordingScenarioSummary(props: {
  view: VisualReview;
  selectedScenario: string;
  onSelectScenario(scenario: VisualReview["scenarios"][number]): void;
}) {
  let stripEl: HTMLFieldSetElement | undefined;
  onSettled(() => {
    if (!props.selectedScenario || !stripEl) return;
    const el = stripEl.querySelector<HTMLButtonElement>(
      `button[data-scenario-id="${CSS.escape(props.selectedScenario)}"]`,
    );
    if (el?.isConnected)
      el.scrollIntoView({
        inline: "nearest",
        block: "nearest",
        behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth",
      });
  });

  const activeScenario = () => props.view.scenarios.find((s) => s.id === props.selectedScenario);
  const activeNote = () => {
    const s = activeScenario();
    if (!s || s.status === "passed") return undefined;
    const raw = (s.observed || s.expected || "").replace(/\s+/g, " ").trim();
    return raw
      ? clipText(raw.split(/(?<=[.!?])\s+/)[0] ?? raw, 140)
      : s.status === "unverified"
        ? t("workspace.recordingCheckFlowManually")
        : undefined;
  };

  return (
    <Show when={props.view.scenarios.length > 0}>
      <div class="review-chapter-strip-wrap flex flex-col gap-1.5 mt-0.5 min-w-0">
        <fieldset
          ref={stripEl}
          class="review-chapter-strip flex flex-nowrap items-center gap-1.5 m-0 px-0 py-0.5 border-0 w-full min-w-0 max-w-full overflow-x-auto [scrollbar-width:thin]"
          aria-label={t("workspace.recordingChaptersAria")}
        >
          <legend class="sr-only">{t("workspace.recordingChaptersAria")}</legend>
          <For each={props.view.scenarios} keyed={(s) => s.id}>
            {(scenario) => {
              const showTime = () =>
                scenario().observationKind !== "source" &&
                props.view.recording?.state === "complete" &&
                scenario().hasRecordingPosition !== false;
              const status = () => scenario().status ?? "unfinished";
              const meta = () => SCENARIO_META[status()];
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
              class={`review-chapter-note is-${activeScenario()?.status ?? "unverified"} m-0 px-2.5 py-1.5 rounded-sm bg-subpane text-ink-muted font-sans text-xs font-normal leading-[1.4]`}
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

export function ReviewStageBar(props: {
  isPreview: boolean;
  showStageTabs: boolean;
  isFullscreen: boolean;
  onSelectStage(mode: "recording" | "preview"): void;
  onToggleFullscreen(): void;
}) {
  return (
    <div
      class="review-stage-bar flex flex-wrap items-center justify-between gap-2 pb-2"
      role="toolbar"
      aria-label={t("workspace.reviewStageModeAria")}
    >
      <div class="inline-flex min-w-0 items-center gap-1">
        <Show
          when={props.showStageTabs}
          fallback={
            <span class="inline-flex items-center gap-1.5 text-xs font-medium text-ink-muted [&>svg]:size-3.5">
              <Icon name={props.isPreview ? "preview" : "play"} />
              <span class="truncate">
                {t(
                  props.isPreview
                    ? "workspace.feedbackLivePreview"
                    : "workspace.reviewStageRecording",
                )}
              </span>
            </span>
          }
        >
          <ToggleGroup
            class="inline-flex items-center gap-1"
            deselectable={false}
            value={[props.isPreview ? "preview" : "recording"]}
            onValueChange={(v) => {
              const next = v[0] as "recording" | "preview" | undefined;
              if (next) props.onSelectStage(next);
            }}
          >
            <Toggle value="recording" class={SEGMENTED_TAB}>
              <Icon name="play" />
              <span>{t("workspace.reviewStageRecording")}</span>
            </Toggle>
            <Toggle value="preview" class={SEGMENTED_TAB}>
              <Icon name="preview" />
              <span>{t("workspace.feedbackLivePreview")}</span>
            </Toggle>
          </ToggleGroup>
        </Show>
      </div>
      <div class="review-stage-bar-end flex items-center gap-1 flex-none">
        <button
          type="button"
          class={`review-stage-fullscreen-btn ${STAGE_BTN} pointer-coarse:min-w-[var(--touch-target)]`}
          aria-label={t(
            props.isFullscreen
              ? "workspace.reviewStageExitFullscreenAria"
              : "workspace.reviewStageFullscreenAria",
          )}
          title={t(
            props.isFullscreen
              ? "workspace.reviewStageExitFullscreenTitle"
              : "workspace.reviewStageFullscreen",
          )}
          onClick={() => props.onToggleFullscreen()}
        >
          <Icon name={props.isFullscreen ? "close" : "fullscreen"} />
          <span>
            {t(
              props.isFullscreen ? "workspace.reviewStageExit" : "workspace.reviewStageFullscreen",
            )}
          </span>
        </button>
      </div>
    </div>
  );
}
