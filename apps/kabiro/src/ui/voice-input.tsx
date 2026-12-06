import { type Accessor, createEffect, createSignal, onCleanup, Show } from "solid-js";
import { t } from "../i18n/client";
import { canStreamPcmAudio } from "./voice-audio-worklet";
import {
  canRecordAudio,
  DEFAULT_VOICE_LEVELS,
  fetchVoiceServerStatus,
  isStreamingDisabledForSession,
  resolveSpeechRecognition,
  VOICE_CLAIM_EVENT,
  type VoiceAudioLevels,
  type VoicePhase,
  type VoiceServerStatus,
} from "./voice-capabilities";
import { VoiceDictationControls } from "./voice-dictation-controls";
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

  createEffect(
    () => true,
    () => {
      setSpeechAvailable(Boolean(resolveSpeechRecognition()));
      setRecorderAvailable(canRecordAudio());
      setStreamingAvailable(canStreamPcmAudio());
      void fetchVoiceServerStatus().then((status) => setServerStatus(status));
    },
  );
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
  onCleanup(() => {
    if (noticeTimer) clearTimeout(noticeTimer);
    recorder.cleanup();
  });

  function start() {
    if (props.disabled || phase() !== "idle") return;
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent(VOICE_CLAIM_EVENT, { detail: instanceID }));
    }
    if (useStreamingSTT()) void recorder.startStreaming();
    else if (useServerSTT()) void recorder.startServerBatch();
    else recorder.startBrowserSpeech();
  }

  return (
    <Show when={supported()}>
      <VoiceDictationControls
        phase={phase()}
        compact={props.compact}
        disabled={props.disabled}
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
