import { bindLayer } from "@ui-sdk/core";
import { createSignal, onSettled, Show, untrack } from "solid-js";
import type { OrbPalette } from "../../agents/studio/agent-orb";
import { t } from "../../app/i18n/client";
import { focusableMenuElements } from "../../app/ui/popover";
import type { DuplexAudioEngine } from "./duplex-audio";
import { prefersReducedMotion, tryIgnore } from "./voice-audio-worklet";

type OrbState = "connecting" | "listening" | "speaking" | "error";

type OrbColors = Pick<OrbPalette, "base" | "deep" | "swirlA" | "swirlB" | "rgb">;

const LOGICAL_SIZE = 200;
const DEFAULT_PALETTE: OrbColors = {
  base: "#3f6d74",
  deep: "#1b363c",
  swirlA: "#8ebec2",
  swirlB: "#efd6a3",
  rgb: "27, 54, 60",
};

function paintPlasmaOrb(
  ctx: CanvasRenderingContext2D,
  time: number,
  level: number,
  state: OrbState,
  reduced: boolean,
  p: OrbColors,
) {
  const c = LOGICAL_SIZE / 2;
  ctx.clearRect(0, 0, LOGICAL_SIZE, LOGICAL_SIZE);
  const baseR = 36 + level * 15 + Math.sin(time * 1.8) * 1.6;
  const haloR = Math.min(c - 2, baseR * 1.82);

  const halo = ctx.createRadialGradient(c, c, baseR * 0.4, c, c, haloR);
  halo.addColorStop(0, `rgba(${p.rgb}, ${(0.42 + level * 0.28).toFixed(3)})`);
  halo.addColorStop(0.55, `rgba(232, 214, 174, ${(0.12 + level * 0.14).toFixed(3)})`);
  halo.addColorStop(1, `rgba(${p.rgb}, 0)`);
  ctx.fillStyle = halo;
  ctx.beginPath();
  ctx.arc(c, c, haloR, 0, Math.PI * 2);
  ctx.fill();

  ctx.save();
  ctx.beginPath();
  const amp = reduced ? 0 : 2.5 + level * 9;
  const speed = state === "connecting" ? 2.6 : state === "speaking" ? 3.2 : 1.6;
  for (let i = 0; i <= 84; i += 1) {
    const a = (i / 84) * Math.PI * 2;
    const r =
      baseR +
      Math.sin(a * 3 + time * speed) * amp * 0.55 +
      Math.cos(a * 5 - time * speed * 0.72) * amp * 0.35 +
      Math.sin(a * 2 - time * 1.1) * amp * 0.25;
    if (i === 0) ctx.moveTo(c + Math.cos(a) * r, c + Math.sin(a) * r);
    else ctx.lineTo(c + Math.cos(a) * r, c + Math.sin(a) * r);
  }
  ctx.closePath();

  const core = ctx.createRadialGradient(
    c - 10 + Math.cos(time * 0.9) * 10,
    c - 12 + Math.sin(time * 1.1) * 10,
    4,
    c,
    c,
    baseR + amp + 6,
  );
  core.addColorStop(0, p.swirlB);
  core.addColorStop(0.36, p.swirlA);
  core.addColorStop(0.74, p.base);
  core.addColorStop(1, p.deep);
  ctx.fillStyle = core;
  ctx.fill();
  ctx.clip();

  const swirl = ctx.createRadialGradient(
    c + Math.sin(time * 1.4) * 16,
    c + Math.cos(time * 1.2) * 16,
    3,
    c,
    c,
    baseR * 1.1,
  );
  swirl.addColorStop(0, "rgba(252, 250, 244, 0.48)");
  swirl.addColorStop(0.5, "rgba(232, 214, 174, 0.16)");
  swirl.addColorStop(1, "rgba(0, 0, 0, 0)");
  ctx.fillStyle = swirl;
  ctx.fillRect(0, 0, LOGICAL_SIZE, LOGICAL_SIZE);
  ctx.restore();
}

const appendTranscript = (prev: string, next: string) =>
  `${prev} ${next}`.replace(/\s+/g, " ").trim();

function trapModalTab(dialogEl: HTMLElement | undefined, event: KeyboardEvent) {
  if (event.key !== "Tab" || !dialogEl) return;
  const items = focusableMenuElements(dialogEl, "button:not(:disabled)");
  if (!items.length) {
    event.preventDefault();
    return dialogEl.focus();
  }
  const edge = event.shiftKey ? items[0] : items[items.length - 1];
  const next = event.shiftKey ? items[items.length - 1] : items[0];
  if (document.activeElement === edge || !dialogEl.contains(document.activeElement)) {
    event.preventDefault();
    next?.focus();
  }
}

export function AgentVoiceOrb(props: {
  agentName: string;
  palette?: OrbPalette | undefined;
  wsUrl: string;
  audio: DuplexAudioEngine;
  onAudioEvent: {
    onMicPcmBase64?: ((base64: string, rms: number) => void) | undefined;
    onPlaybackIdle?: (() => void) | undefined;
    onAudioBlocked?: ((blocked: boolean) => void) | undefined;
    onTrackEnded?: (() => void) | undefined;
  };
  onTurnCommit: (turn: { userText: string; assistantText: string }) => void;
  onClose: () => void;
}) {
  const [orbState, setOrbState] = createSignal<OrbState>("connecting");
  const [statusText, setStatusText] = createSignal(t("desktop.agentsVoiceLiveConnecting"));
  const [captionText, setCaptionText] = createSignal("");
  const [audioBlocked, setAudioBlocked] = createSignal(
    untrack(() => props.audio.contextState === "suspended"),
  );
  const palette = () => props.palette ?? DEFAULT_PALETTE;

  let dialogEl: HTMLDivElement | undefined;
  let endButtonEl: HTMLButtonElement | undefined;
  let canvasEl: HTMLCanvasElement | undefined;
  let activeTeardown: (() => void) | undefined;
  let userLevel = 0;
  let smoothLevel = 0;
  let turnUserText = "";
  let turnAssistantText = "";

  const setStatus = (state: OrbState, text: string) => {
    setOrbState(state);
    setStatusText(text);
  };

  function flushTurn() {
    const userText = turnUserText.trim();
    const assistantText = turnAssistantText.trim();
    turnUserText = "";
    turnAssistantText = "";
    if (userText || assistantText) props.onTurnCommit({ userText, assistantText });
  }

  function handleServerMessage(
    audio: DuplexAudioEngine,
    msg: { type?: string; data?: string; text?: string; tool?: string; message?: string },
    onReady: () => void,
  ) {
    if (msg.type === "ready") return onReady();
    if (msg.type === "tool_status" && msg.tool) {
      return setStatus("connecting", `${msg.tool}…`);
    }
    if (msg.type === "audio" && msg.data) {
      if (orbState() !== "speaking")
        setStatus("speaking", t("desktop.agentsVoiceLiveSpeaking", { name: props.agentName }));
      return audio.enqueuePcm24k(msg.data);
    }
    if (msg.type === "interrupted") {
      audio.interrupt();
      flushTurn();
      return setStatus("listening", t("desktop.agentsVoiceLiveListening"));
    }
    if (msg.type === "user_transcript" && msg.text) {
      turnUserText = appendTranscript(turnUserText, msg.text);
      return setCaptionText(turnUserText.slice(-220));
    }
    if (msg.type === "assistant_transcript" && msg.text) {
      turnAssistantText = appendTranscript(turnAssistantText, msg.text);
      return setCaptionText(turnAssistantText.slice(-220));
    }
    if (msg.type === "turn_complete") return flushTurn();
    if (msg.type === "error") setStatus("error", msg.message || t("desktop.agentsVoiceLiveError"));
  }

  onSettled(() => {
    const prevFocus =
      typeof document !== "undefined" && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    (endButtonEl?.isConnected ? endButtonEl : dialogEl)?.focus();

    const { wsUrl, audio } = props;
    let ws: WebSocket | undefined;
    let rafId = 0;
    let destroyed = false;
    let failed = false;

    const teardown = () => {
      if (destroyed) return;
      destroyed = true;
      flushTurn();
      cancelAnimationFrame(rafId);
      tryIgnore(() => ws?.close());
      audio.destroy();
    };
    activeTeardown = teardown;
    const closeLive = () => {
      teardown();
      props.onClose();
    };

    const reducedMotion = prefersReducedMotion();
    const dpr = Math.min(3, Math.max(1, window.devicePixelRatio || 1));
    const ctx2d = canvasEl?.getContext("2d");
    if (canvasEl && ctx2d) {
      canvasEl.width = Math.round(LOGICAL_SIZE * dpr);
      canvasEl.height = Math.round(LOGICAL_SIZE * dpr);
      ctx2d.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    Object.assign(props.onAudioEvent, {
      onMicPcmBase64: (data: string, rms: number) => {
        userLevel = rms;
        if (!destroyed && ws?.readyState === WebSocket.OPEN && ws.bufferedAmount <= 64_000)
          ws.send(JSON.stringify({ type: "audio", data }));
      },
      onPlaybackIdle: () => {
        if (!destroyed && orbState() === "speaking")
          setStatus("listening", t("desktop.agentsVoiceLiveListening"));
      },
      onAudioBlocked: setAudioBlocked,
      onTrackEnded: () => {
        if (!destroyed) setStatus("error", t("desktop.agentsVoiceLiveMicEnded"));
      },
    });

    const startTime = performance.now();
    const drawOrb = (now: number) => {
      if (destroyed) return;
      rafId = requestAnimationFrame(drawOrb);
      if (!ctx2d) return;
      const st = orbState();
      const target =
        st === "speaking" ? Math.max(0.22, audio.getPlaybackLevel()) : Math.max(0.06, userLevel);
      smoothLevel += (target - smoothLevel) * 0.14;
      paintPlasmaOrb(
        ctx2d,
        reducedMotion ? 0 : (now - startTime) * 0.001,
        smoothLevel,
        st,
        reducedMotion,
        palette(),
      );
    };
    rafId = requestAnimationFrame(drawOrb);

    const unbindLayer = dialogEl
      ? bindLayer(dialogEl, {
          onDismiss: (reason) => {
            if (reason === "escape-key") closeLive();
          },
        })
      : undefined;
    const onKeyDown = (e: KeyboardEvent) => trapModalTab(dialogEl, e);
    const onVisibility = () => {
      if (document.visibilityState === "hidden") closeLive();
    };
    window.addEventListener("keydown", onKeyDown);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", closeLive);

    void (async () => {
      if (!navigator.mediaDevices?.getUserMedia || audio.contextState === "unavailable") {
        failed = true;
        return setStatus("error", t("desktop.agentsVoiceLiveUnsupported"));
      }
      const micPromise = navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      let serverReady = false;
      let micStream: MediaStream | undefined;
      let micAttached = false;

      const tryStart = async () => {
        if (
          destroyed ||
          failed ||
          micAttached ||
          !serverReady ||
          !micStream ||
          ws?.readyState !== WebSocket.OPEN
        )
          return;
        micAttached = true;
        await audio.attachMicrophone(micStream);
        if (destroyed || failed) return;
        await new Promise((r) => setTimeout(r, 150));
        if (destroyed || failed) return;
        audio.playReadyChime();
        setStatus("listening", t("desktop.agentsVoiceLiveListening"));
        if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "greet" }));
      };

      ws = new WebSocket(wsUrl);
      ws.onmessage = (ev) => {
        if (destroyed) return;
        try {
          handleServerMessage(audio, JSON.parse(String(ev.data)), () => {
            serverReady = true;
            void tryStart();
          });
        } catch {
          /* ignore malformed frame */
        }
      };
      ws.onerror = () => {
        failed = true;
        if (!destroyed) setStatus("error", t("desktop.agentsVoiceLiveError"));
      };
      ws.onclose = () => {
        failed = true;
        if (!destroyed && orbState() !== "error")
          setStatus("error", t("desktop.agentsVoiceLiveEnded"));
      };

      try {
        micStream = await micPromise;
        if (destroyed || failed) {
          for (const tr of micStream.getTracks()) tr.stop();
          return;
        }
        await tryStart();
      } catch {
        failed = true;
        tryIgnore(() => ws?.close());
        if (!destroyed) setStatus("error", t("desktop.agentsVoiceLiveMicBlocked"));
      }
    })();

    return () => {
      unbindLayer?.();
      window.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", closeLive);
      teardown();
      if (activeTeardown === teardown) activeTeardown = undefined;
      if (prevFocus?.isConnected) prevFocus.focus();
    };
  });

  return (
    <div
      ref={dialogEl}
      role="dialog"
      aria-modal="true"
      aria-label={t("desktop.agentsVoiceLiveTitle", { name: props.agentName })}
      tabindex={-1}
      class="absolute inset-0 z-20 flex flex-col justify-between px-5 py-4 text-[#f7f5ef] outline-none"
      style={{ background: `radial-gradient(circle at 50% 42%, ${palette().deep}, #101513 74%)` }}
    >
      <div class="flex items-center justify-between gap-2">
        <span class="inline-flex items-center gap-2 rounded-pill bg-[#f7f5ef]/10 px-3 py-1 text-xs font-medium text-[#f7f5ef]">
          <span
            class="size-2 animate-pulse rounded-full"
            style={{ background: palette().swirlA }}
            aria-hidden="true"
          />
          <span>
            {props.agentName} · {t("desktop.agentsVoiceLiveBadge")}
          </span>
        </span>
        <button
          ref={endButtonEl}
          type="button"
          class="cursor-pointer rounded-pill border border-[#f7f5ef]/25 bg-transparent px-3 py-1 text-xs font-medium text-[#f7f5ef] transition-colors hover:bg-[#f7f5ef]/10"
          onClick={() => {
            activeTeardown?.();
            props.onClose();
          }}
        >
          {t("desktop.agentsVoiceLiveEnd")}
        </button>
      </div>
      <div class="flex flex-col items-center gap-4 text-center">
        <canvas
          ref={canvasEl}
          class="size-[200px] cursor-pointer"
          onClick={() => void props.audio.resume()}
        />
        <p role="status" aria-live="polite" class="m-0 text-sm font-medium text-[#f7f5ef]">
          {statusText()}
        </p>
        <Show when={audioBlocked()}>
          <button
            type="button"
            class="cursor-pointer rounded-pill border border-[#f7f5ef]/20 px-4 py-1.5 text-xs font-semibold text-[#f7f5ef] transition-opacity hover:opacity-90"
            style={{ background: palette().base }}
            onClick={() => void props.audio.resume()}
          >
            {t("desktop.agentsVoiceLiveEnableAudio")}
          </button>
        </Show>
        <p aria-live="polite" class="m-0 min-h-[2.5rem] max-w-md text-xs text-[#f7f5ef]/75">
          {captionText()}
        </p>
      </div>
      <span class="text-center text-[11px] text-[#f7f5ef]/55">
        {t("desktop.agentsVoiceLiveHint")}
      </span>
    </div>
  );
}
