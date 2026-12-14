import { type Accessor, createEffect, createSignal, onSettled, Show } from "solid-js";
import { t } from "../../app/i18n/client";
import { createChangeEffect } from "../../app/realtime/reads";
import { Icon } from "../../app/ui/icon";
import { canStreamPcmAudio } from "./voice-audio-worklet";
import {
  canRecordAudio,
  DEFAULT_VOICE_LEVELS,
  fetchVoiceServerStatus,
  formatVoiceDuration,
  isStreamingDisabledForSession,
  resolveSpeechRecognition,
  VOICE_CLAIM_EVENT,
  type VoiceAudioLevels,
  type VoicePhase,
  type VoiceServerStatus,
} from "./voice-capabilities";
import { createVoiceRecorder } from "./voice-recorder";

/**
 * Inserts dictated text cleanly at the textarea's caret (or appends with spacing)
 * and fires a standard input event so Solid/autosize handlers stay in sync.
 */
export function insertDictatedText(textarea: HTMLTextAreaElement, transcript: string): string {
  const clean = transcript.trim();
  if (!clean) return textarea.value;
  const current = textarea.value;
  const start = textarea.selectionStart ?? current.length;
  const end = textarea.selectionEnd ?? current.length;
  const before = current.slice(0, start);
  const after = current.slice(end);
  const needsLeadingSpace = before.length > 0 && !/[\s\n]$/.test(before);
  const needsTrailingSpace = after.length > 0 && !/^[\s\n.,!?;:]/.test(after);
  const insertion = `${needsLeadingSpace ? " " : ""}${clean}${needsTrailingSpace ? " " : ""}`;
  const next = `${before}${insertion}${after}`;
  const nextCaret = before.length + insertion.length;
  textarea.value = next;
  textarea.setSelectionRange(nextCaret, nextCaret);
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
  textarea.focus({ preventScroll: true });
  return next;
}

export interface VoiceInputHandle {
  toggle: () => void;
}

export interface VoiceInputButtonProps {
  disabled?: boolean | undefined;
  /** Called with finalized transcript text to insert into the host field. */
  onTranscript: (text: string) => void;
  /** Optional live interim update callback (used during live streaming and browser SpeechRecognition). */
  onInterim?: ((text: string) => void) | undefined;
  /** Called whenever active recording/listening state changes. */
  onStateChange?: ((active: boolean) => void) | undefined;
  /** Optional compact variant for dense toolbars (Chat / Review). */
  compact?: boolean | undefined;
  /** Optional short vocabulary hint (e.g. project name) for sharper technical transcription. */
  contextHint?: string | undefined;
  /** Optional imperative handle so host surfaces can toggle dictation without DOM queries. */
  onHandle?: ((handle: VoiceInputHandle | undefined) => void) | undefined;
  /** When true, omits the idle microphone trigger while still rendering active recording/status controls. */
  hideTrigger?: boolean | undefined;
}

function VoiceWaveform(props: { levels: VoiceAudioLevels }) {
  return (
    <span
      class="voice-bars inline-flex h-3.5 items-center gap-0.5 [&>span]:block [&>span]:w-0.5 [&>span]:h-[calc(4px+10px*var(--bar-level,0.3))] [&>span]:rounded-full [&>span]:bg-current [&>span]:transition-[height] [&>span]:duration-75 [&>span]:ease-linear motion-reduce:[&>span]:transition-none"
      aria-hidden="true"
    >
      <span style={{ "--bar-level": String(props.levels[0]) }} />
      <span style={{ "--bar-level": String(props.levels[1]) }} />
      <span style={{ "--bar-level": String(props.levels[2]) }} />
      <span style={{ "--bar-level": String(props.levels[3]) }} />
    </span>
  );
}

function VoiceDictationControls(props: {
  phase: VoicePhase;
  compact?: boolean | undefined;
  disabled?: boolean | undefined;
  hideTrigger?: boolean | undefined;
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
      <Show when={props.phase === "idle" && !props.hideTrigger}>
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
          {t("common.connecting")}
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
            title={t("common.done")}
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

function resolveVoiceTriggerTitle(streaming: boolean, server: boolean): string {
  if (streaming) return t("voice.titleStream");
  if (server) return t("voice.titleCluster");
  return t("voice.titleBrowser");
}

function bindActiveVoiceShortcuts(
  isActive: Accessor<boolean>,
  instanceID: string,
  onCancel: () => void,
): void {
  createEffect(isActive, (active) => {
    if (!active || typeof window === "undefined") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      onCancel();
    };
    const onClaim = (event: Event) => {
      if ((event as CustomEvent<string>).detail !== instanceID) onCancel();
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener(VOICE_CLAIM_EVENT, onClaim);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener(VOICE_CLAIM_EVENT, onClaim);
    };
  });
}

/**
 * Reusable cross-browser voice dictation control:
 * - Prefers live PCM16 WebSocket streaming (/api/voice/stream) when supported by server & browser.
 * - Falls back automatically to cluster/external batch STT (/api/voice/transcribe) via MediaRecorder.
 * - Falls back gracefully to hardened Web Speech API when server STT isn't configured.
 */
export function VoiceInputButton(props: VoiceInputButtonProps) {
  const [serverStatus, setServerStatus] = createSignal<VoiceServerStatus | undefined>(undefined);
  const [speechAvailable, setSpeechAvailable] = createSignal(false);
  const [recorderAvailable, setRecorderAvailable] = createSignal(false);
  const [streamingAvailable, setStreamingAvailable] = createSignal(false);
  const [phase, setPhase] = createSignal<VoicePhase>("idle");
  const [elapsed, setElapsed] = createSignal(0);
  const [levels, setLevels] = createSignal<VoiceAudioLevels>(DEFAULT_VOICE_LEVELS);
  const [localInterim, setLocalInterim] = createSignal("");
  const [notice, setNotice] = createSignal("");

  const instanceID = crypto.randomUUID();
  let noticeTimer: ReturnType<typeof setTimeout> | undefined;

  function showError(message: string) {
    setNotice(message);
    if (noticeTimer) clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => {
      setNotice("");
      noticeTimer = undefined;
    }, 5_000);
  }

  const useStreamingSTT = () =>
    Boolean(serverStatus()?.streaming && streamingAvailable() && !isStreamingDisabledForSession());
  const useServerSTT = () => Boolean(serverStatus()?.available && recorderAvailable());
  const supported = () => useStreamingSTT() || useServerSTT() || speechAvailable();

  const recorder = createVoiceRecorder({
    getPhase: phase,
    getServerStatus: serverStatus,
    canUseServerSTT: useServerSTT,
    getContextHint: () => props.contextHint,
    onPhase: setPhase,
    onElapsed: setElapsed,
    onLevels: setLevels,
    onInterim: (text) => {
      setLocalInterim(text);
      props.onInterim?.(text);
    },
    onTranscript: (text) => props.onTranscript(text),
    onError: showError,
    onClearNotice: () => setNotice(""),
  });

  onSettled(() => {
    let active = true;
    setSpeechAvailable(Boolean(resolveSpeechRecognition()));
    setRecorderAvailable(canRecordAudio());
    setStreamingAvailable(canStreamPcmAudio());
    void fetchVoiceServerStatus().then((status) => {
      if (active) setServerStatus(status);
    });
    return () => {
      active = false;
      if (noticeTimer) clearTimeout(noticeTimer);
      recorder.cleanup();
    };
  });
  bindActiveVoiceShortcuts(
    () => phase() === "recording" || phase() === "connecting",
    instanceID,
    () => recorder.cancel(),
  );
  createEffect(
    () => phase() !== "idle",
    (active) => {
      props.onStateChange?.(active);
    },
  );

  function start() {
    if (props.disabled || phase() !== "idle" || !supported()) return;
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent(VOICE_CLAIM_EVENT, { detail: instanceID }));
    }
    if (useStreamingSTT()) void recorder.startStreaming();
    else if (useServerSTT()) void recorder.startServerBatch();
    else recorder.startBrowserSpeech();
  }

  function toggle() {
    if (phase() === "idle") {
      start();
      return;
    }
    if (phase() === "recording") {
      recorder.finish();
      return;
    }
    if (phase() === "connecting") {
      recorder.cancel();
    }
  }

  const handle: VoiceInputHandle = { toggle };
  createChangeEffect(
    () => props.onHandle,
    (register) => {
      register?.(handle);
      return () => register?.(undefined);
    },
  );

  return (
    <Show when={supported() && (!props.hideTrigger || phase() !== "idle" || Boolean(notice()))}>
      <VoiceDictationControls
        phase={phase()}
        compact={props.compact}
        disabled={props.disabled}
        hideTrigger={props.hideTrigger}
        triggerTitle={resolveVoiceTriggerTitle(useStreamingSTT(), useServerSTT())}
        elapsed={elapsed()}
        levels={levels()}
        localInterim={localInterim()}
        showLocalInterim={!props.onInterim}
        notice={notice()}
        onStart={start}
        onCancel={() => recorder.cancel()}
        onFinish={() => recorder.finish()}
      />
    </Show>
  );
}
