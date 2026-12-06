import type { JSX } from "@solidjs/web";
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import {
  type ParsedTerminalCast,
  parseTerminalCast,
  terminalExcerptAt,
  terminalLinesAt,
} from "#domain/conversation/terminal-replay";
import type { ReviewFeedback, VisualReview } from "#domain/conversation/visual-review";
import { t } from "../i18n/client";
import { Icon } from "../icon";
import { createClipboardFeedback } from "../ui/client";
import type { PanelReviewCapture } from "./panel-state";
import { reviewTime, scenarioAt } from "./playback";
import { ReviewPlayerControls } from "./player-controls";
import { RecordingScenarioSummary } from "./recording-scenarios";
import type { RecordingStageHandle } from "./recording-stage";

const ANSI_FG_CLASS: Record<string, string> = {
  black: "text-[#484f58]",
  red: "text-[#ff7b72]",
  green: "text-[#3fb950]",
  yellow: "text-[#d29922]",
  blue: "text-[#58a6ff]",
  magenta: "text-[#bc8cff]",
  cyan: "text-[#39c5cf]",
  white: "text-[#e6edf3]",
  "bright-black": "text-[#6e7681]",
  "bright-red": "text-[#ffa198]",
  "bright-green": "text-[#56d364]",
  "bright-yellow": "text-[#e3b341]",
  "bright-blue": "text-[#79c0ff]",
  "bright-magenta": "text-[#d2a8ff]",
  "bright-cyan": "text-[#56d4dd]",
  "bright-white": "text-white",
};

const ANSI_BG_CLASS: Record<string, string> = {
  black: "bg-[#161b22]",
  red: "bg-[#67060c]",
  green: "bg-[#033a16]",
  yellow: "bg-[#4b2900]",
  blue: "bg-[#0c2d6b]",
  magenta: "bg-[#3c1e70]",
  cyan: "bg-[#083d46]",
  white: "bg-[#30363d]",
};

const SPEEDS = [1, 1.5, 2] as const;

export function TerminalReplayStage(props: {
  view: VisualReview;
  mediaURL(id: string): string;
  active?: boolean | undefined;
  readOnly: boolean;
  locked: boolean;
  selectedScenario: string;
  showComposer: boolean;
  composer?: JSX.Element;
  onSelectedScenario(id: string): void;
  onPinMoment(capture: PanelReviewCapture): void;
  onFocusFeedback(item: ReviewFeedback): void;
  onError(message: string): void;
  onStageReady(handle: RecordingStageHandle): void;
  onRequestStageFullscreen?: (() => void) | undefined;
}) {
  const [cast, setCast] = createSignal<ParsedTerminalCast | undefined>(undefined);
  const [loadState, setLoadState] = createSignal<"loading" | "ready" | "failed">("loading");
  const [playheadMs, setPlayheadMs] = createSignal(0);
  const [paused, setPaused] = createSignal(true);
  const [speedIndex, setSpeedIndex] = createSignal(0);
  const clipboard = createClipboardFeedback(() => props.view.recording?.id);
  let viewportEl: HTMLDivElement | undefined;
  let rafID: number | undefined;
  let lastTick = 0;

  const speed = () => SPEEDS[speedIndex()] ?? 1;
  const recording = () => props.view.recording;
  const durationMs = createMemo(() => {
    const parsed = cast()?.durationMs ?? 0;
    const declared = recording()?.durationMs ?? 0;
    return Math.max(parsed, declared, 100);
  });

  const stopClock = () => {
    if (rafID !== undefined) {
      cancelAnimationFrame(rafID);
      rafID = undefined;
    }
  };

  const pausePlayback = () => {
    stopClock();
    setPaused(true);
  };

  const seekSeconds = (seconds: number, scenarioID?: string) => {
    const clampedMs = Math.max(0, Math.min(durationMs(), Math.round(seconds * 1000)));
    setPlayheadMs(clampedMs);
    props.onSelectedScenario(
      scenarioID ?? scenarioAt(props.view.scenarios, clampedMs / 1000)?.id ?? "",
    );
  };

  createEffect(
    () => ({ id: recording()?.id, state: recording()?.state }),
    ({ id, state }) => {
      pausePlayback();
      setPlayheadMs(0);
      setCast(undefined);
      if (!id || state !== "complete") {
        setLoadState("failed");
        return;
      }
      setLoadState("loading");
      const controller = new AbortController();
      void fetch(props.mediaURL(id), { signal: controller.signal, credentials: "same-origin" })
        .then(async (response) => {
          if (!response.ok) throw new Error("Terminal replay unavailable");
          const parsed = parseTerminalCast(await response.text());
          if (controller.signal.aborted) return;
          setCast(parsed);
          setPlayheadMs(parsed.durationMs);
          setLoadState("ready");
        })
        .catch(() => {
          if (!controller.signal.aborted) setLoadState("failed");
        });
      return () => controller.abort();
    },
  );

  createEffect(
    () => props.active,
    (active) => {
      if (active === false) pausePlayback();
    },
  );

  const tick = (now: number) => {
    if (paused()) return;
    const delta = Math.max(0, now - lastTick) * speed();
    lastTick = now;
    const next = Math.min(durationMs(), playheadMs() + delta);
    setPlayheadMs(next);
    props.onSelectedScenario(scenarioAt(props.view.scenarios, next / 1000)?.id ?? "");
    if (next >= durationMs()) {
      pausePlayback();
      return;
    }
    rafID = requestAnimationFrame(tick);
  };

  const togglePlayback = () => {
    if (loadState() !== "ready") return;
    if (!paused()) {
      pausePlayback();
      return;
    }
    if (playheadMs() >= durationMs()) setPlayheadMs(0);
    setPaused(false);
    lastTick = performance.now();
    rafID = requestAnimationFrame(tick);
  };

  onCleanup(stopClock);

  props.onStageReady({
    pause: pausePlayback,
    currentTime: () => playheadMs() / 1000,
    seek: seekSeconds,
    scrollIntoView: () => viewportEl?.scrollIntoView({ block: "nearest" }),
    exitFullscreen: async () => {
      if (document.fullscreenElement) await document.exitFullscreen().catch(() => {});
    },
  });

  const visibleLines = createMemo(() => {
    const parsed = cast();
    if (!parsed) return [];
    return terminalLinesAt(parsed, playheadMs());
  });

  createEffect(
    () => ({ count: visibleLines().length, isPaused: paused() }),
    ({ isPaused }) => {
      if (viewportEl && !isPaused) {
        viewportEl.scrollTop = viewportEl.scrollHeight;
      }
    },
  );

  const pinCurrentMoment = () => {
    const current = recording();
    const parsed = cast();
    if (!current || !parsed) return;
    pausePlayback();
    const timestampMs = Math.round(playheadMs());
    const excerpt = terminalExcerptAt(parsed, timestampMs, 4);
    const activeScenario = scenarioAt(props.view.scenarios, timestampMs / 1000);
    props.onPinMoment({
      id: crypto.randomUUID(),
      context: {
        source: "terminal",
        recordingId: current.id,
        timestampMs,
        ...(excerpt ? { excerpt } : {}),
        ...(activeScenario?.id ? { scenarioId: activeScenario.id } : {}),
      },
      page: activeScenario
        ? `Terminal · ${activeScenario.title}`
        : `Terminal ${current.commitSha.slice(0, 8)}`,
      timestampMs,
    });
  };

  const copyVisible = async () => {
    const text = visibleLines()
      .map((line) => line.plain)
      .join("\n")
      .trim();
    if (!text) return;
    await clipboard.copy(text);
    if (clipboard.state() === "error") {
      props.onError(t("workspace.terminalCopyFailed"));
    }
  };

  return (
    <div class="review-recording review-terminal-replay @container/review-recording min-w-0 group-[.is-fullscreen]/stage:flex-auto group-[.is-fullscreen]/stage:flex group-[.is-fullscreen]/stage:flex-col group-[.is-fullscreen]/stage:min-h-0">
      <div class="review-terminal-surface overflow-hidden border border-line-subtle rounded-md bg-[#0d1016] text-[#e6edf3] shadow-card group-[.is-fullscreen]/stage:flex-auto group-[.is-fullscreen]/stage:flex group-[.is-fullscreen]/stage:flex-col group-[.is-fullscreen]/stage:min-h-0">
        <header class="flex items-center justify-between gap-2 px-3.5 py-2 border-b border-white/10 bg-[#131722] font-sans text-xs select-none [&_svg]:fill-none [&_svg]:stroke-current [&_svg]:[stroke-width:1.6] [&_svg]:[stroke-linecap:round] [&_svg]:[stroke-linejoin:round]">
          <div class="flex items-center gap-2 min-w-0">
            <span class="inline-flex items-center gap-2 font-medium text-[#e6edf3] truncate">
              <span
                class="inline-block size-2 rounded-full bg-emerald-400/90 flex-none"
                aria-hidden="true"
              />
              {cast()?.header.title || t("workspace.terminalReplayTitle")}
            </span>
            <Show when={recording()?.commitSha}>
              {(sha) => (
                <span class="px-1.5 py-0.5 rounded bg-white/8 text-[#9aa7b8] font-mono text-[11px] tabular-nums">
                  {sha().slice(0, 8)}
                </span>
              )}
            </Show>
          </div>
          <div class="flex items-center gap-1.5 flex-none">
            <button
              type="button"
              class="px-2 py-1 rounded border border-white/12 bg-white/5 text-[#d6dde8] hover:bg-white/12 cursor-pointer font-mono text-[11px] tabular-nums transition-colors"
              title={t("workspace.terminalSpeedTitle")}
              onClick={() => setSpeedIndex((i) => (i + 1) % SPEEDS.length)}
            >
              {`${speed()}×`}
            </button>
            <button
              type="button"
              class="px-2 py-1 rounded border border-white/12 bg-white/5 text-[#d6dde8] hover:bg-white/12 cursor-pointer text-[11px] font-medium transition-colors"
              onClick={() => void copyVisible()}
            >
              {clipboard.state() === "success"
                ? t("workspace.terminalCopied")
                : t("workspace.terminalCopy")}
            </button>
            <Show when={!props.readOnly}>
              <button
                type="button"
                class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded border border-white/15 bg-white/10 text-white hover:bg-white/18 disabled:opacity-40 cursor-pointer text-[11px] font-medium transition-colors [&>svg]:size-3"
                disabled={loadState() !== "ready" || props.locked}
                onClick={pinCurrentMoment}
              >
                <Icon name="comment" />
                <span>{t("workspace.recordingComment")}</span>
              </button>
            </Show>
          </div>
        </header>

        <section
          ref={viewportEl}
          tabindex="0"
          aria-label={t("workspace.terminalReplayTitle")}
          class="terminal-replay-viewport min-h-[10rem] max-h-[min(48vh,24rem)] group-[.is-fullscreen]/stage:flex-auto group-[.is-fullscreen]/stage:max-h-none overflow-auto px-4 py-3 font-mono text-[12.5px] leading-[1.55] whitespace-pre-wrap break-words focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-[-2px]"
          onKeyDown={(event) => {
            if (event.ctrlKey || event.metaKey || event.altKey) return;
            if (event.key === " " || event.key.toLowerCase() === "k") {
              event.preventDefault();
              togglePlayback();
            } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
              event.preventDefault();
              seekSeconds(playheadMs() / 1000 + (event.key === "ArrowRight" ? 5 : -5));
            } else if (event.key.toLowerCase() === "f") {
              event.preventDefault();
              props.onRequestStageFullscreen?.();
            }
          }}
        >
          <Show
            when={loadState() === "ready"}
            fallback={
              <p class="m-0 text-xs text-[#9aa7b8]">
                {loadState() === "loading"
                  ? t("workspace.terminalReplayLoading")
                  : t("workspace.terminalReplayFailed")}
              </p>
            }
          >
            <For each={visibleLines()}>
              {(line) => (
                <div class="min-h-[1.55em]">
                  <For each={line.spans}>
                    {(span) => (
                      <span
                        class={[
                          span.fg ? (ANSI_FG_CLASS[span.fg] ?? "") : "",
                          span.bg ? (ANSI_BG_CLASS[span.bg] ?? "") : "",
                          span.bold ? "font-semibold" : "",
                          span.dim ? "opacity-65" : "",
                          span.italic ? "italic" : "",
                          span.underline ? "underline" : "",
                        ]
                          .filter(Boolean)
                          .join(" ")}
                      >
                        {span.text}
                      </span>
                    )}
                  </For>
                </div>
              )}
            </For>
          </Show>
        </section>
      </div>

      <Show when={recording()}>
        {(current) => (
          <ReviewPlayerControls
            time={playheadMs() / 1000}
            duration={durationMs() / 1000}
            paused={paused()}
            ready={loadState() === "ready"}
            fullscreen={false}
            hideFullscreen={Boolean(props.onRequestStageFullscreen)}
            scenarios={props.view.scenarios}
            feedback={props.view.feedback}
            recordingID={current().id}
            onPlay={togglePlayback}
            onSeek={(seconds) => seekSeconds(seconds)}
            onFeedback={props.onFocusFeedback}
            onFullscreen={() => props.onRequestStageFullscreen?.()}
          />
        )}
      </Show>

      <Show when={props.showComposer}>{props.composer}</Show>

      <RecordingScenarioSummary
        view={props.view}
        selectedScenario={props.selectedScenario}
        onSelectScenario={(scenario) => {
          pausePlayback();
          props.onSelectedScenario(scenario.id);
          if (scenario.hasRecordingPosition !== false && scenario.startedMs >= 0) {
            seekSeconds(scenario.startedMs / 1000, scenario.id);
          }
        }}
      />

      <span class="sr-only" aria-live="polite">
        {reviewTime(playheadMs() / 1000, true)}
      </span>
    </div>
  );
}
