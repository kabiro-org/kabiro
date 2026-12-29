import { onSettled, Show, untrack } from "solid-js";
import { t } from "../../app/i18n/client";
import { Icon } from "../../app/ui/icon";
import { useVoiceDictation } from "./voice-recorder";

export function insertDictatedText(textarea: HTMLTextAreaElement, transcript: string): string {
  const clean = transcript.trim();
  if (!clean) return textarea.value;
  const current = textarea.value;
  const start = textarea.selectionStart ?? current.length;
  const end = textarea.selectionEnd ?? current.length;
  const before = current.slice(0, start);
  const after = current.slice(end);
  const lead = before.length > 0 && !/[\s\n]$/.test(before) ? " " : "";
  const trail = after.length > 0 && !/^[\s\n.,!?;:]/.test(after) ? " " : "";
  const insertion = `${lead}${clean}${trail}`;
  const next = `${before}${insertion}${after}`;
  const caret = before.length + insertion.length;
  textarea.value = next;
  textarea.setSelectionRange(caret, caret);
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
  textarea.focus({ preventScroll: true });
  return next;
}

export interface VoiceInputHandle {
  toggle: () => void;
}

interface VoiceInputButtonProps {
  disabled?: boolean | undefined;
  onTranscript: (text: string) => void;
  onInterim?: ((text: string) => void) | undefined;
  onStateChange?: ((active: boolean) => void) | undefined;
  compact?: boolean | undefined;
  contextHint?: string | undefined;
  onHandle?: ((handle: VoiceInputHandle | undefined) => void) | undefined;
  hideTrigger?: boolean | undefined;
}

const STATUS_PILL_CLASS =
  "voice-transcribing-pill inline-flex h-[var(--control-height)] items-center whitespace-nowrap rounded-pill bg-accent px-2.5 font-sans text-xs font-medium leading-none text-river-deep";
const TRIGGER_BTN_CLASS =
  "voice-trigger-button inline-grid size-[var(--control-height)] min-h-[var(--control-height)] min-w-[var(--control-height)] cursor-pointer place-items-center rounded-pill border-0 bg-transparent p-0 text-ink-muted shadow-none transition-[background-color,color] duration-150 ease-standard hover:not-disabled:bg-[color-mix(in_srgb,var(--color-ink)_7%,transparent)] hover:not-disabled:text-ink disabled:cursor-default disabled:opacity-45 [&_svg]:size-4";
const POPOVER_BASE =
  "absolute right-0 bottom-[calc(100%+6px)] z-[var(--layer-menu)] rounded-sm border bg-popover font-sans text-xs leading-[1.4] shadow-float [backdrop-filter:var(--backdrop-popover)]";

export function VoiceInputButton(props: VoiceInputButtonProps) {
  const voice = useVoiceDictation({
    disabled: () => props.disabled,
    contextHint: () => props.contextHint,
    onTranscript: (text) => props.onTranscript(text),
    onInterim: (text) => props.onInterim?.(text),
    onStateChange: (active) => props.onStateChange?.(active),
  });

  const handle: VoiceInputHandle = { toggle: voice.toggle };
  onSettled(() => {
    const register = untrack(() => props.onHandle);
    register?.(handle);
    return () => register?.(undefined);
  });

  return (
    <Show
      when={
        voice.supported() &&
        (!props.hideTrigger || voice.phase() !== "idle" || Boolean(voice.notice()))
      }
    >
      <div
        class={[
          "voice-input-control relative inline-flex flex-none items-center",
          { "is-compact": Boolean(props.compact) },
        ]}
        data-phase={voice.phase()}
      >
        <Show when={voice.phase() === "idle" && !props.hideTrigger}>
          <button
            type="button"
            class={TRIGGER_BTN_CLASS}
            aria-label={t("voice.ariaInput")}
            title={voice.triggerTitle()}
            disabled={props.disabled}
            onClick={voice.start}
          >
            <Icon name="mic" />
          </button>
        </Show>

        <Show when={voice.phase() === "transcribing"}>
          <span class={STATUS_PILL_CLASS} role="status" aria-live="polite">
            {t("voice.transcribing")}
          </span>
        </Show>

        <Show when={voice.phase() === "starting"}>
          <fieldset
            class="voice-recording-pill m-0 inline-flex h-[var(--control-height)] items-center gap-1.5 rounded-pill border border-line-subtle bg-accent py-0 pr-1 pl-2 font-sans text-xs font-medium leading-none text-river-deep"
            aria-label={t("voice.ariaRecordingControls")}
          >
            <span
              class="voice-live-dot size-1.5 flex-none animate-pulse rounded-full bg-river-deep motion-reduce:animate-none"
              aria-hidden="true"
            />
            <button
              type="button"
              class="voice-pill-action voice-pill-cancel inline-grid size-6 min-h-6 min-w-6 cursor-pointer place-items-center rounded-full border-0 bg-transparent p-0 text-ink-muted shadow-none hover:bg-[color-mix(in_srgb,var(--color-ink)_9%,transparent)] hover:text-ink [&_svg]:size-[13px]"
              aria-label={t("voice.ariaCancel")}
              title={t("voice.cancelTitle")}
              onClick={voice.cancel}
            >
              <Icon name="close" />
            </button>
          </fieldset>
        </Show>

        <Show when={voice.phase() === "recording"}>
          <fieldset
            class="voice-recording-pill m-0 inline-flex h-[var(--control-height)] items-center gap-1.5 rounded-pill border border-line-danger bg-danger-surface py-0 pr-1 pl-2 font-sans text-xs font-medium leading-none text-danger"
            aria-label={t("voice.ariaRecordingControls")}
          >
            <span
              class="voice-live-dot size-1.5 flex-none animate-pulse rounded-full bg-danger motion-reduce:animate-none"
              aria-hidden="true"
            />
            <button
              type="button"
              class="voice-pill-action voice-pill-cancel inline-grid size-6 min-h-6 min-w-6 cursor-pointer place-items-center rounded-full border-0 bg-transparent p-0 text-ink-muted shadow-none hover:bg-[color-mix(in_srgb,var(--color-ink)_9%,transparent)] hover:text-ink [&_svg]:size-[13px]"
              aria-label={t("voice.ariaCancel")}
              title={t("voice.cancelTitle")}
              onClick={voice.cancel}
            >
              <Icon name="close" />
            </button>
            <button
              type="button"
              class="voice-pill-action voice-pill-done inline-grid size-6 min-h-6 min-w-6 cursor-pointer place-items-center rounded-full border-0 bg-river-deep p-0 text-ink-inverse shadow-none hover:brightness-105 [&_svg]:size-[13px]"
              aria-label={t("voice.ariaStopAndTranscribe")}
              title={t("common.done")}
              onClick={voice.finish}
            >
              <Icon name="check" />
            </button>
          </fieldset>
        </Show>

        <Show when={!props.onInterim && voice.localInterim()}>
          {(preview) => (
            <span
              class={[
                "voice-interim-pill pointer-events-none max-w-[min(320px,80vw)] truncate border-line-subtle px-2.5 py-1 italic text-ink-muted",
                POPOVER_BASE,
              ]}
              role="status"
              aria-live="polite"
              aria-label={t("voice.ariaLiveTranscript")}
            >
              {preview()}
            </span>
          )}
        </Show>

        <Show when={voice.notice()}>
          {(message) => (
            <span
              class={[
                "voice-error-toast max-w-[min(280px,78vw)] whitespace-normal border-line-danger px-2.5 py-1.5 font-medium text-danger",
                POPOVER_BASE,
              ]}
              role="status"
              aria-live="polite"
            >
              {message()}
            </span>
          )}
        </Show>
      </div>
    </Show>
  );
}
