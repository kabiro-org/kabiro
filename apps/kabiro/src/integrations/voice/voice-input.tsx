import { formatShortcut } from "@ui-sdk/solid/shortcuts";
import { onSettled, Repeat, Show, untrack } from "solid-js";
import { t } from "../../app/i18n/client";
import { Icon } from "../../app/ui/icon";
import { createChangeEffect } from "../../shared/change-effect";
import { formatVoiceDuration, useVoiceDictation, type VoicePhase } from "./voice-recorder";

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
  onHandle?: ((handle: VoiceInputHandle | undefined) => void) | undefined;
  hideTrigger?: boolean | undefined;
}

export const VOICE_TRIGGER_BTN_CLASS =
  "voice-trigger-button inline-grid size-[var(--control-height)] min-h-[var(--control-height)] min-w-[var(--control-height)] cursor-pointer place-items-center rounded-pill border-0 bg-transparent p-0 text-ink-muted shadow-none transition-[background-color,color] duration-[var(--duration-fast)] ease-standard hover:not-disabled:bg-row-hover hover:not-disabled:text-ink disabled:cursor-default disabled:opacity-45 [&_svg]:size-4";
const STATUS_PILL_CLASS =
  "voice-transcribing-pill inline-flex h-[var(--control-height)] items-center whitespace-nowrap rounded-pill bg-accent px-2.5 font-sans text-xs font-medium leading-none text-river-deep";
const POPOVER_BASE =
  "absolute right-0 bottom-[calc(100%+6px)] z-[var(--layer-menu)] rounded-sm border bg-popover font-sans text-xs leading-[1.4] shadow-float [backdrop-filter:var(--backdrop-popover)]";
const ACTION_BASE =
  "voice-pill-action inline-grid size-[var(--control-height)] min-h-[var(--control-height)] min-w-[var(--control-height)] flex-none cursor-pointer place-items-center rounded-pill p-0 shadow-none transition-colors [&_svg]:size-3.5";

function drawCapsule(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  if (typeof ctx.roundRect === "function") {
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, r);
    ctx.fill();
  } else {
    ctx.fillRect(x, y, w, h);
  }
}

function barTarget(
  phase: VoicePhase,
  levels: readonly number[],
  idx: number,
  count: number,
  now: number,
  reducedMotion: boolean,
): number {
  if (phase === "recording") {
    const srcIdx = levels.length - count + idx;
    return srcIdx >= 0 ? (levels[srcIdx] ?? 0) : 0;
  }
  if (phase === "transcribing") {
    const wave = reducedMotion ? Math.sin(idx * 0.45) : Math.sin(now * 0.0055 - idx * 0.28);
    return 0.22 + (wave * 0.5 + 0.5) * 0.46;
  }
  const pulse = reducedMotion ? 0.5 : Math.sin(now * 0.004) * 0.5 + 0.5;
  return 0.05 + pulse * 0.08;
}

function VoiceCanvasWaveform(props: { levels: readonly number[]; phase: VoicePhase }) {
  let canvasRef: HTMLCanvasElement | undefined;
  let wakeDraw: (() => void) | undefined;

  createChangeEffect(
    () => props.phase,
    () => wakeDraw?.(),
    { defer: true },
  );

  onSettled(() => {
    const canvas = canvasRef;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const reducedMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const [barW, gap] = [2.5, 3];
    const step = barW + gap;
    let cssW = canvas.clientWidth || 180;
    let cssH = canvas.clientHeight || 28;
    let dpr = Math.min(window.devicePixelRatio || 1, 3);
    let display = new Float32Array(0);
    let rafID = 0;

    const syncSize = () => {
      cssW = Math.max(40, canvas.clientWidth || 180);
      cssH = Math.max(16, canvas.clientHeight || 28);
      dpr = Math.min(window.devicePixelRatio || 1, 3);
      canvas.width = Math.round(cssW * dpr);
      canvas.height = Math.round(cssH * dpr);
    };
    syncSize();

    const ro =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => {
            syncSize();
          })
        : undefined;
    ro?.observe(canvas);

    let cachedColor = getComputedStyle(canvas).color || "currentColor";
    const colorObserver =
      typeof MutationObserver !== "undefined"
        ? new MutationObserver(() => {
            cachedColor = getComputedStyle(canvas).color || "currentColor";
          })
        : undefined;
    colorObserver?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "class"],
    });

    const draw = (now: number) => {
      const phase = untrack(() => props.phase);
      const levels = untrack(() => props.levels);
      const count = Math.max(8, Math.floor((cssW + gap) / step));
      if (display.length !== count) display = new Float32Array(count);

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, cssW, cssH);
      ctx.fillStyle = cachedColor;

      const totalW = count * step - gap;
      const startX = cssW - totalW;
      const midY = cssH / 2;
      const maxBarH = cssH - 4;
      const minBarH = 3;

      for (let i = 0; i < count; i++) {
        const target = barTarget(phase, levels, i, count, now, reducedMotion);
        const prev = display[i] ?? 0;
        const val = reducedMotion ? target : prev + (target - prev) * 0.34;
        display[i] = val;

        const barH = Math.max(minBarH, minBarH + val * (maxBarH - minBarH));
        ctx.globalAlpha =
          phase === "recording" ? 0.26 + val * 0.74 : phase === "transcribing" ? 0.55 : 0.35;
        drawCapsule(ctx, startX + i * step, midY - barH / 2, barW, barH, barW / 2);
      }
      ctx.globalAlpha = 1;
      if (!reducedMotion || phase === "recording") rafID = requestAnimationFrame(draw);
      else rafID = 0;
    };

    wakeDraw = () => {
      if (!rafID) rafID = requestAnimationFrame(draw);
    };
    rafID = requestAnimationFrame(draw);
    return () => {
      wakeDraw = undefined;
      colorObserver?.disconnect();
      ro?.disconnect();
      if (rafID) cancelAnimationFrame(rafID);
    };
  });

  return (
    <div
      class="voice-waveform relative h-7 w-full text-river-deep [mask-image:linear-gradient(to_right,transparent,black_20px,black)]"
      role="img"
      aria-label={t("voice.ariaWaveform")}
    >
      <canvas ref={canvasRef} class="block size-full" />
    </div>
  );
}

function CompactVoiceMeter(props: { levels: readonly number[] }) {
  return (
    <span class="voice-waveform inline-flex h-4 items-center gap-[2px]" aria-hidden="true">
      <Repeat count={5}>
        {(idx) => {
          const level = () => props.levels[props.levels.length - 5 + idx] ?? 0;
          return (
            <span
              class="voice-waveform-bar block h-3.5 w-[2px] flex-none origin-center rounded-pill bg-river-deep transition-transform duration-75 ease-out motion-reduce:transition-none"
              style={{
                transform: `scaleY(${(0.22 + level() * 0.78).toFixed(3)})`,
                opacity: 0.4 + level() * 0.6,
              }}
            />
          );
        }}
      </Repeat>
    </span>
  );
}

export function VoiceComposerBar(props: {
  phase: VoicePhase;
  levels: readonly number[];
  elapsedMs: number;
  maxSeconds: number;
  canSend?: boolean | undefined;
  onCancel: () => void;
  onInsert: () => void;
  onSend?: (() => void) | undefined;
}) {
  const nearLimit = () =>
    props.phase === "recording" && props.elapsedMs >= Math.max(0, props.maxSeconds - 15) * 1000;
  const showSend = () => Boolean(props.canSend && props.onSend);

  return (
    <fieldset
      class="voice-composer-bar m-0 flex min-h-[var(--control-height)] w-full min-w-0 animate-[voice-bar-in_160ms_var(--ease-standard)] items-center gap-1.5 border-0 p-0 motion-reduce:animate-none"
      data-phase={props.phase}
      aria-label={t("voice.ariaRecordingControls")}
    >
      <button
        type="button"
        class={`${ACTION_BASE} voice-pill-cancel border-0 bg-transparent text-ink-muted hover:bg-row-hover hover:text-ink`}
        aria-label={t("voice.ariaCancel")}
        data-tip={t("voice.cancelTitle")}
        data-tip-kbd="Esc"
        onClick={() => props.onCancel()}
      >
        <Icon name="close" />
      </button>

      <div class="flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
        <Show when={props.phase === "recording"}>
          <span
            class="voice-live-dot size-2 flex-none animate-pulse rounded-full bg-danger motion-reduce:animate-none"
            aria-hidden="true"
          />
        </Show>
        <div class="min-w-0 flex-1">
          <VoiceCanvasWaveform levels={props.levels} phase={props.phase} />
        </div>
        <Show
          when={props.phase === "recording"}
          fallback={
            <span
              class="flex-none whitespace-nowrap font-sans text-xs font-medium text-river-deep"
              role="status"
              aria-live="polite"
            >
              {props.phase === "transcribing" ? t("voice.transcribing") : t("voice.starting")}
            </span>
          }
        >
          <span
            class={[
              "voice-elapsed flex-none font-mono text-xs tabular-nums",
              nearLimit() ? "font-medium text-danger" : "text-ink-muted",
            ]}
          >
            {formatVoiceDuration(props.elapsedMs)}
          </span>
        </Show>
      </div>

      <Show when={props.phase === "recording"}>
        <button
          type="button"
          class={[
            ACTION_BASE,
            "voice-pill-done",
            showSend()
              ? "border border-line-default bg-chrome text-ink hover:bg-chrome-hover"
              : "glass-lift border-0 bg-river-deep text-ink-inverse hover:brightness-105",
          ]}
          aria-label={t("voice.ariaStopAndTranscribe")}
          data-tip={t("voice.doneTitle")}
          data-tip-kbd="Enter"
          onClick={() => props.onInsert()}
        >
          <Icon name="check" />
        </button>
        <Show when={showSend()}>
          <button
            type="button"
            class={`${ACTION_BASE} voice-pill-send glass-lift border-0 bg-river-deep text-ink-inverse hover:brightness-105`}
            aria-label={t("voice.ariaStopAndSend")}
            data-tip={t("voice.sendTitle")}
            data-tip-kbd={formatShortcut("mod+enter")}
            onClick={() => props.onSend?.()}
          >
            <Icon name="send" />
          </button>
        </Show>
      </Show>
    </fieldset>
  );
}

export function VoiceInputButton(props: VoiceInputButtonProps) {
  const voice = useVoiceDictation({
    disabled: () => props.disabled,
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
            class={VOICE_TRIGGER_BTN_CLASS}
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
              class="voice-pill-action voice-pill-cancel inline-grid size-6 min-h-6 min-w-6 cursor-pointer place-items-center rounded-full border-0 bg-transparent p-0 text-ink-muted shadow-none hover:bg-row-hover hover:text-ink [&_svg]:size-[13px]"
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
            <CompactVoiceMeter levels={voice.levels()} />
            <button
              type="button"
              class="voice-pill-action voice-pill-cancel inline-grid size-6 min-h-6 min-w-6 cursor-pointer place-items-center rounded-full border-0 bg-transparent p-0 text-ink-muted shadow-none hover:bg-row-hover hover:text-ink [&_svg]:size-[13px]"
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
              onClick={() => voice.finish("insert")}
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
