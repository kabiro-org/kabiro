import { createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import type { ReviewFeedback, VisualReview } from "#domain/review";
import { t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Icon } from "../../app/ui/icon";
import { createChangeEffect } from "../../shared/change-effect";
import { ReviewComposer } from "./feedback-item";
import {
  calculatePopoverPosition,
  createObjectURL,
  nextPlaybackSpeed,
  type PanelReviewCapture,
  type ReviewPlaybackSpeed,
  resolveInitialPlayheadSeconds,
  reviewMediaURL,
  reviewTime,
  shouldPreservePausedScenario,
  timedScenarios,
} from "./panel-state";

type PinState =
  | { kind: "idle" }
  | { kind: "pinning"; capture: PanelReviewCapture }
  | { kind: "composing"; capture: PanelReviewCapture; position: { x: number; y: number } };

const PILL =
  "inline-flex items-center justify-center h-6 px-2 rounded-xs border-0 bg-transparent text-ink-muted text-xs font-medium whitespace-nowrap cursor-pointer hover:text-ink disabled:opacity-40";
const MARKS = {
  passed: "✓ text-success",
  failed: "✕ text-danger",
  unverified: "○ text-warning",
  unfinished: "● text-river-deep",
} as const;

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
    return raw
      ? raw.slice(0, 140)
      : s.status === "unverified"
        ? t("workspace.recordingCheckFlowManually")
        : undefined;
  };
  return (
    <Show when={props.view.scenarios.length > 0}>
      <div class="mt-0.5 flex min-w-0 flex-col gap-1.5">
        <div class="review-chapter-strip flex w-full min-w-0 flex-nowrap items-center gap-1.5 overflow-x-auto py-0.5">
          <For each={props.view.scenarios} keyed={(s) => s.id}>
            {(sc) => {
              const mark = () => MARKS[sc().status ?? "unfinished"].split(" ");
              return (
                <button
                  type="button"
                  data-scenario-id={sc().id}
                  class="inline-flex min-h-[1.7rem] flex-none cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-xs border-0 bg-[color-mix(in_srgb,var(--color-ink)_4%,transparent)] px-2.5 text-xs font-medium text-ink-muted hover:text-ink aria-pressed:bg-[color-mix(in_srgb,var(--color-ink)_10%,transparent)] aria-pressed:text-ink"
                  aria-pressed={props.selectedScenario === sc().id ? "true" : "false"}
                  onClick={() => props.onSelectScenario(sc())}
                >
                  <span class={mark()[1]} aria-hidden="true">
                    {mark()[0]}
                  </span>
                  <span class="max-w-[18rem] truncate">{sc().title}</span>
                  {sc().observationKind !== "source" &&
                    props.view.recording?.state === "complete" &&
                    sc().hasRecordingPosition !== false && (
                      <span class="tabular-nums text-ink-soft">
                        {reviewTime(sc().startedMs / 1000, true)}
                      </span>
                    )}
                </button>
              );
            }}
          </For>
        </div>
        {note() && (
          <p class="m-0 rounded-sm bg-subpane px-2.5 py-1.5 text-xs text-ink-muted" role="note">
            <strong class={active()?.status === "failed" ? "text-danger" : "text-warning"}>
              {t(
                active()?.status === "failed"
                  ? "workspace.recordingFailedPrefix"
                  : "workspace.recordingCheckManuallyPrefix",
              )}
            </strong>{" "}
            {note()}
          </p>
        )}
      </div>
    </Show>
  );
}

async function captureFrame(
  video: HTMLVideoElement | undefined,
  rec: NonNullable<VisualReview["recording"]> | undefined,
  onError: (msg: string) => void,
): Promise<PanelReviewCapture | undefined> {
  if (!video || !rec) return undefined;
  video.pause();
  if (!video.videoWidth || !video.videoHeight)
    return void onError(t("workspace.recordingWaitForVideo"));
  const canvas = document.createElement("canvas");
  const scale = Math.min(1, 1600 / Math.max(video.videoWidth, video.videoHeight));
  [canvas.width, canvas.height] = [
    Math.max(1, Math.round(video.videoWidth * scale)),
    Math.max(1, Math.round(video.videoHeight * scale)),
  ];
  canvas.getContext("2d")?.drawImage(video, 0, 0, canvas.width, canvas.height);
  const timestampMs = Math.round(video.currentTime * 1000);
  const frame = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/jpeg", 0.8));
  if (!frame) return void onError(t("workspace.recordingFrameNotLoaded"));
  return {
    id: crypto.randomUUID(),
    frame,
    context: { source: "recording", recordingId: rec.id, timestampMs },
    timestampMs,
    page: `QA ${rec.commitSha.slice(0, 8)}`,
  };
}

export function RecordingStage(props: {
  changeID: string;
  view: VisualReview;
  readOnly: boolean;
  busy: boolean;
  active: boolean;
  onRegisterSeek?(seek: (seconds: number, scroll?: boolean) => void): void;
  stageShell?: () => HTMLDivElement | undefined;
  onSubmitFeedback(body: string, capture: PanelReviewCapture): Promise<boolean>;
  onFocusFeedback(item: ReviewFeedback): void;
  onError(message: string): void;
}) {
  const recId = createMemo(() => props.view.recording?.id);
  const [status, setStatus] = createSignal<"loading" | "ready" | "failed">("loading");
  const [playhead, setPlayhead] = createSignal(0);
  const [speed, setSpeed] = createSignal<ReviewPlaybackSpeed>(1);
  const [selectedScenario, setSelectedScenario] = createSignal("");
  const [pin, setPin] = createSignal<PinState>({ kind: "idle" });
  const [pinBody, setPinBody] = createSignal("");
  const [videoEl, setVideoEl] = createSignal<HTMLVideoElement | undefined>();
  let video: HTMLVideoElement | undefined;

  createChangeEffect(
    recId,
    () => {
      setStatus("loading");
      setPlayhead(0);
      setSelectedScenario("");
      setPin({ kind: "idle" });
      setPinBody("");
    },
    { defer: true },
  );
  const frameURL = createObjectURL(() =>
    pin().kind === "idle"
      ? undefined
      : (pin() as Extract<PinState, { capture: PanelReviewCapture }>).capture.frame,
  );
  createChangeEffect(
    () => [videoEl(), recId() ? reviewMediaURL(props.changeID, recId() as string) : ""] as const,
    ([el, src]) => {
      if (!el?.isConnected) return;
      if (src && el.getAttribute("src") !== src) {
        el.src = src;
        el.load();
      } else if (!src && el.hasAttribute("src")) {
        el.removeAttribute("src");
        el.load();
      }
    },
  );

  const timed = createMemo(() => timedScenarios(props.view.scenarios));
  const scenarioIdAt = (sec: number) =>
    timed().findLast((i) => i.startedMs <= sec * 1000)?.id ?? "";
  const visiblePins = createMemo(() =>
    pin().kind === "pinning"
      ? []
      : props.view.feedback.flatMap((item, index) => {
          const a = item.annotation;
          return a?.source === "recording" &&
            a.recordingId === recId() &&
            a.region &&
            Math.abs(a.timestampMs / 1000 - playhead()) <= 0.35
            ? [{ item, index, region: a.region }]
            : [];
        }),
  );
  const syncPlayhead = () => {
    if (!video) return;
    const cur = video.currentTime ?? 0;
    setPlayhead(cur);
    const sel = props.view.scenarios.find((s) => s.id === selectedScenario());
    if (!video.paused || !shouldPreservePausedScenario(sel, cur))
      setSelectedScenario(scenarioIdAt(cur));
  };
  const seek = (seconds: number, scenarioID?: string) => {
    if (!video) return;
    const max = Number.isFinite(video.duration)
      ? video.duration
      : (props.view.recording?.durationMs ?? 0) / 1000;
    video.currentTime = Math.max(0, Math.min(max || seconds, seconds));
    setPlayhead(video.currentTime);
    setSelectedScenario(scenarioID ?? scenarioIdAt(video.currentTime));
  };
  props.onRegisterSeek?.((seconds, scroll) => {
    video?.pause();
    seek(seconds);
    if (scroll) video?.scrollIntoView({ block: "nearest" });
  });
  createChangeEffect(
    () => props.active,
    (active) => void (!active && video?.pause()),
  );
  onCleanup(() => video?.pause());

  return (
    <div class="review-recording min-w-0">
      <div class="relative overflow-hidden rounded-md border border-line-subtle bg-[color-mix(in_srgb,var(--color-ink)_3%,transparent)]">
        <video
          ref={(el) => {
            video = el;
            setVideoEl(el);
          }}
          class="block h-auto w-full rounded-sm"
          controls
          preload="metadata"
          playsinline
          muted
          aria-label={t("workspace.recordingTitle")}
          onPlay={() => {
            if (video) video.playbackRate = speed();
          }}
          onLoadedData={() => {
            if (video) {
              video.playbackRate = speed();
              const init =
                video.currentTime === 0 ? resolveInitialPlayheadSeconds(props.view.scenarios) : 0;
              if (init > 0 && (!Number.isFinite(video.duration) || init < video.duration))
                video.currentTime = init;
            }
            setPlayhead(video?.currentTime ?? 0);
            if (!selectedScenario()) setSelectedScenario(scenarioIdAt(video?.currentTime ?? 0));
            setStatus("ready");
          }}
          onSeeked={syncPlayhead}
          onTimeUpdate={syncPlayhead}
          onError={() => setStatus("failed")}
        >
          <track kind="captions" />
          {t("workspace.recordingUnsupported")}
        </video>
        <For each={visiblePins()} keyed={(e) => e.item.id}>
          {(e) => (
            <button
              type="button"
              class="absolute z-[2] grid size-8 -translate-x-1/2 -translate-y-1/2 place-items-center rounded-[50%_50%_50%_3px] border-2 border-ink-inverse bg-river-deep text-xs font-medium text-ink-inverse"
              aria-label={t("workspace.recordingOpenFeedbackAria", { index: e().index + 1 })}
              style={{ left: `${e().region.x * 100}%`, top: `${e().region.y * 100}%` }}
              onClick={() => props.onFocusFeedback(e().item)}
            >
              {e().index + 1}
            </button>
          )}
        </For>
        <Show
          when={
            pin().kind === "pinning"
              ? (pin() as Extract<PinState, { kind: "pinning" }>).capture
              : undefined
          }
        >
          {(cap) => (
            <button
              type="button"
              class="absolute inset-0 z-[2] w-full cursor-crosshair border-0 bg-transparent"
              aria-label={t("workspace.recordingChoosePointAria")}
              onKeyDown={(e) => e.key === "Escape" && setPin({ kind: "idle" })}
              onClick={(e) => {
                const r = e.currentTarget.getBoundingClientRect();
                const norm = (c: number, s: number, sz: number) =>
                  e.detail === 0 ? 0.5 : Math.max(0, Math.min(0.999, (c - s) / sz));
                const [x, y] = [norm(e.clientX, r.x, r.width), norm(e.clientY, r.y, r.height)];
                setPin({
                  kind: "composing",
                  capture: { ...cap(), region: { x, y, width: 0.001, height: 0.001 } },
                  position: calculatePopoverPosition(
                    props.stageShell?.()?.getBoundingClientRect(),
                    r,
                    x,
                    y,
                  ),
                });
              }}
            >
              <span class="absolute start-3 top-3 rounded-sm border border-line-subtle bg-popover px-3 py-1.5 text-xs font-medium text-ink shadow-float">
                {t("workspace.recordingClickToPin")}
              </span>
            </button>
          )}
        </Show>
      </div>
      <div class="grid min-w-0 gap-2 pt-2">
        <div class="review-transport flex min-w-0 items-center justify-end gap-1">
          <button
            type="button"
            class={`tabular-nums ${PILL}`}
            aria-label={t("workspace.playerSpeedAria", { speed: speed() })}
            disabled={status() !== "ready"}
            onClick={() => {
              const next = nextPlaybackSpeed(speed());
              setSpeed(next);
              if (video) video.playbackRate = next;
            }}
          >
            {speed()}×
          </button>
          {!props.readOnly && (
            <button
              type="button"
              class={`review-comment-fab gap-1 ${PILL} text-ink aria-pressed:bg-ink aria-pressed:text-ink-inverse [&>svg]:size-3`}
              disabled={status() !== "ready" || props.busy}
              aria-pressed={pin().kind === "pinning" ? "true" : "false"}
              onClick={async () => {
                if (pin().kind === "pinning") return setPin({ kind: "idle" });
                const cap = await captureFrame(
                  video,
                  props.view.recording ?? undefined,
                  props.onError,
                );
                if (cap) setPin({ kind: "pinning", capture: cap });
              }}
            >
              <Icon name="comment" />
              {t(pin().kind === "pinning" ? "common.cancel" : "workspace.recordingComment")}
            </button>
          )}
        </div>
        <Show
          when={
            pin().kind === "composing"
              ? (pin() as Extract<PinState, { kind: "composing" }>)
              : undefined
          }
        >
          {(st) => (
            <div
              class="review-composer-placement is-floating absolute z-30 w-80 max-w-[calc(100%-var(--space-6))] max-[780px]:static max-[780px]:w-full"
              style={{ left: `${st().position.x}px`, top: `${st().position.y}px` }}
            >
              <ReviewComposer
                popover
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
                  if (text && !props.busy && (await props.onSubmitFeedback(text, st().capture))) {
                    setPinBody("");
                    setPin({ kind: "idle" });
                  }
                }}
                onClose={() => {
                  setPinBody("");
                  setPin({ kind: "idle" });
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
      {status() === "failed" && (
        <p role="alert" class="text-danger">
          {t("workspace.recordingVideoFailed")}{" "}
          <Button
            variant="quiet"
            size="md"
            onClick={() => {
              setStatus("loading");
              video?.load();
            }}
          >
            {t("workspace.recordingRetryVideo")}
          </Button>
        </p>
      )}
    </div>
  );
}
