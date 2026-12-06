import { createEffect, For, Show } from "solid-js";
import type { ReviewFeedback, VisualReview } from "#domain/conversation/visual-review";
import { t } from "../i18n/client";
import { Icon } from "../icon";
import { reviewTime } from "./playback";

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

export function RecordingSurfaceOverlays(props: {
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

  createEffect(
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
