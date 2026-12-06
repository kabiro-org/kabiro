import { Show } from "solid-js";
import { t } from "../i18n/client";
import { Icon } from "../icon";
import { formatVoiceDuration, type VoiceAudioLevels, type VoicePhase } from "./voice-capabilities";
import { VoiceWaveform } from "./voice-waveform";

export function VoiceDictationControls(props: {
  phase: VoicePhase;
  compact?: boolean | undefined;
  disabled?: boolean | undefined;
  triggerTitle: string;
  elapsed: number;
  levels: VoiceAudioLevels;
  localInterim: string;
  showLocalInterim: boolean;
  notice: string;
  onStart: () => void;
  onCancel: () => void;
  onFinish: () => void;
}) {
  return (
    <div
      class={`voice-input-control relative inline-flex flex-none items-center${props.compact ? " is-compact" : ""}`}
      data-phase={props.phase}
    >
      <Show when={props.phase === "idle"}>
        <button
          type="button"
          class="voice-trigger-button inline-grid size-[var(--control-height)] min-h-[var(--control-height)] min-w-[var(--control-height)] cursor-pointer place-items-center rounded-pill border-0 bg-transparent p-0 text-ink-muted shadow-none transition-[background-color,color] duration-150 ease-standard hover:not-disabled:bg-[color-mix(in_srgb,var(--color-ink)_7%,transparent)] hover:not-disabled:text-ink disabled:cursor-default disabled:opacity-45 [&_svg]:size-4"
          aria-label={t("voice.ariaInput")}
          title={props.triggerTitle}
          disabled={props.disabled}
          onClick={props.onStart}
        >
          <Icon name="mic" />
        </button>
      </Show>

      <Show when={props.phase === "connecting"}>
        <span
          class="voice-transcribing-pill inline-flex h-[var(--control-height)] items-center whitespace-nowrap rounded-pill bg-accent px-2.5 font-sans text-xs font-medium leading-none text-river-deep"
          role="status"
          aria-live="polite"
        >
          {t("voice.connecting")}
        </span>
      </Show>

      <Show when={props.phase === "recording"}>
        <fieldset
          class="voice-recording-pill m-0 inline-flex h-[var(--control-height)] items-center gap-1.5 rounded-pill border border-line-danger bg-danger-surface py-0 pr-1 pl-2 font-mono text-xs font-medium leading-none text-danger"
          aria-label={t("voice.ariaRecordingControls")}
        >
          <span
            class="voice-live-dot size-1.5 flex-none animate-pulse rounded-full bg-danger motion-reduce:animate-none"
            aria-hidden="true"
          />
          <VoiceWaveform levels={props.levels} />
          <span class="voice-timer min-w-7 tabular-nums text-ink" aria-live="off">
            {formatVoiceDuration(props.elapsed)}
          </span>
          <button
            type="button"
            class="voice-pill-action voice-pill-cancel inline-grid size-6 min-h-6 min-w-6 cursor-pointer place-items-center rounded-full border-0 bg-transparent p-0 text-ink-muted shadow-none hover:bg-[color-mix(in_srgb,var(--color-ink)_9%,transparent)] hover:text-ink [&_svg]:size-[13px]"
            aria-label={t("voice.ariaCancel")}
            title={t("voice.cancelTitle")}
            onClick={props.onCancel}
          >
            <Icon name="close" />
          </button>
          <button
            type="button"
            class="voice-pill-action voice-pill-done inline-grid size-6 min-h-6 min-w-6 cursor-pointer place-items-center rounded-full border-0 bg-river-deep p-0 text-ink-inverse shadow-none hover:brightness-105 [&_svg]:size-[13px]"
            aria-label={t("voice.ariaStopAndTranscribe")}
            title={t("voice.doneTitle")}
            onClick={props.onFinish}
          >
            <Icon name="check" />
          </button>
        </fieldset>
      </Show>

      <Show when={props.phase === "transcribing"}>
        <span
          class="voice-transcribing-pill inline-flex h-[var(--control-height)] items-center whitespace-nowrap rounded-pill bg-accent px-2.5 font-sans text-xs font-medium leading-none text-river-deep"
          role="status"
          aria-live="polite"
        >
          {t("voice.transcribing")}
        </span>
      </Show>

      <Show when={props.showLocalInterim && props.localInterim}>
        {(preview) => (
          <span
            class="voice-interim-pill pointer-events-none absolute right-0 bottom-[calc(100%+6px)] z-[var(--layer-menu)] max-w-[min(320px,80vw)] truncate rounded-sm border border-line-subtle bg-popover px-2.5 py-1 font-sans text-xs italic leading-[1.4] text-ink-muted shadow-float [backdrop-filter:var(--backdrop-popover)]"
            role="status"
            aria-live="polite"
            aria-label={t("voice.ariaLiveTranscript")}
          >
            {preview()}
          </span>
        )}
      </Show>

      <Show when={props.notice}>
        {(message) => (
          <span
            class="voice-error-toast absolute right-0 bottom-[calc(100%+6px)] z-[var(--layer-menu)] max-w-[min(280px,78vw)] whitespace-normal rounded-sm border border-line-danger bg-popover px-2.5 py-1.5 font-sans text-xs font-medium leading-[1.4] text-danger shadow-float [backdrop-filter:var(--backdrop-popover)]"
            role="status"
            aria-live="polite"
          >
            {message()}
          </span>
        )}
      </Show>
    </div>
  );
}
