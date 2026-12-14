import { createMemo, createSignal, onSettled, Show, untrack } from "solid-js";
import { slugifyAgentName } from "#domain/project-agents";
import { t } from "../../app/i18n/client";
import { createChangeEffect } from "../../app/realtime/reads";
import type { DuplexAudioEngine } from "../../integrations/voice/client";
import { type OrbPalette, resolveAgentOrbPalette } from "./agent-orb";

export type LiveVoiceTurnCommit = { userText: string; assistantText: string };
type OrbState = "connecting" | "listening" | "speaking" | "error";

const LOGICAL_SIZE = 200;
const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function paintPlasmaOrb(
  ctx: CanvasRenderingContext2D,
  time: number,
  smoothLevel: number,
  orbState: OrbState,
  prefersReducedMotion: boolean,
  palette: OrbPalette,
) {
  const c = LOGICAL_SIZE / 2;
  ctx.clearRect(0, 0, LOGICAL_SIZE, LOGICAL_SIZE);
  const baseR = 36 + smoothLevel * 15 + Math.sin(time * 1.8) * 1.6;
  const haloR = Math.min(c - 2, baseR * 1.82);

  const halo = ctx.createRadialGradient(c, c, baseR * 0.4, c, c, haloR);
  halo.addColorStop(0, `rgba(${palette.rgb}, ${(0.42 + smoothLevel * 0.28).toFixed(3)})`);
  halo.addColorStop(0.55, `rgba(232, 214, 174, ${(0.12 + smoothLevel * 0.14).toFixed(3)})`);
  halo.addColorStop(1, `rgba(${palette.rgb}, 0)`);
  ctx.fillStyle = halo;
  ctx.beginPath();
  ctx.arc(c, c, haloR, 0, Math.PI * 2);
  ctx.fill();

  ctx.save();
  ctx.beginPath();
  const steps = 84;
  const amp = prefersReducedMotion ? 0 : 2.5 + smoothLevel * 9;
  const speed = orbState === "connecting" ? 2.6 : orbState === "speaking" ? 3.2 : 1.6;
  for (let i = 0; i <= steps; i += 1) {
    const a = (i / steps) * Math.PI * 2;
    const r =
      baseR +
      Math.sin(a * 3 + time * speed) * amp * 0.55 +
      Math.cos(a * 5 - time * (speed * 0.72)) * amp * 0.35 +
      Math.sin(a * 2 - time * 1.1) * amp * 0.25;
    const x = c + Math.cos(a) * r;
    const y = c + Math.sin(a) * r;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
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
  core.addColorStop(0, palette.swirlB);
  core.addColorStop(0.36, palette.swirlA);
  core.addColorStop(0.74, palette.base);
  core.addColorStop(1, palette.deep);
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

export function AgentVoiceOrb(props: {
  agentName: string;
  wsUrl: string;
  audio: DuplexAudioEngine;
  onAudioEvent: {
    onMicPcmBase64?: ((base64: string, rms: number) => void) | undefined;
    onPlaybackIdle?: (() => void) | undefined;
    onAudioBlocked?: ((blocked: boolean) => void) | undefined;
    onTrackEnded?: (() => void) | undefined;
  };
  onTurnCommit: (turn: LiveVoiceTurnCommit) => void;
  onClose: () => void;
}) {
  const [orbState, setOrbState] = createSignal<OrbState>("connecting");
  const [statusText, setStatusText] = createSignal(t("desktop.agentsVoiceLiveConnecting"));
  const [captionText, setCaptionText] = createSignal("");
  const [audioBlocked, setAudioBlocked] = createSignal(
    untrack(() => props.audio.contextState === "suspended"),
  );
  const palette = createMemo(() =>
    resolveAgentOrbPalette(slugifyAgentName(props.agentName || "agent")),
  );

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
    msg: { type?: string; data?: string; text?: string; message?: string },
    onReady: () => void,
  ) {
    if (msg.type === "ready") onReady();
    else if (msg.type === "audio" && msg.data) {
      if (orbState() !== "speaking")
        setStatus("speaking", t("desktop.agentsVoiceLiveSpeaking", { name: props.agentName }));
      audio?.enqueuePcm24k(msg.data);
    } else if (msg.type === "interrupted") {
      audio?.interrupt();
      flushTurn();
      setStatus("listening", t("desktop.agentsVoiceLiveListening"));
    } else if (msg.type === "user_transcript" && msg.text) {
      turnUserText = appendTranscript(turnUserText, msg.text);
      setCaptionText(turnUserText.slice(-220));
    } else if (msg.type === "assistant_transcript" && msg.text) {
      turnAssistantText = appendTranscript(turnAssistantText, msg.text);
      setCaptionText(turnAssistantText.slice(-220));
    } else if (msg.type === "turn_complete") flushTurn();
    else if (msg.type === "error")
      setStatus("error", msg.message || t("desktop.agentsVoiceLiveError"));
  }

  onSettled(() => {
    if (typeof document === "undefined") return;
    const previouslyFocused =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    (endButtonEl?.isConnected ? endButtonEl : dialogEl)?.focus();
    const onTrapFocus = (e: KeyboardEvent) => {
      if (e.key !== "Tab" || !dialogEl) return;
      const focusables = dialogEl.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR);
      if (!focusables.length) {
        e.preventDefault();
        dialogEl.focus();
        return;
      }
      const edge = e.shiftKey ? focusables[0] : focusables[focusables.length - 1];
      const next = e.shiftKey ? focusables[focusables.length - 1] : focusables[0];
      if (document.activeElement === edge || !dialogEl.contains(document.activeElement)) {
        e.preventDefault();
        next?.focus();
      }
    };
    window.addEventListener("keydown", onTrapFocus);
    return () => {
      window.removeEventListener("keydown", onTrapFocus);
      if (previouslyFocused?.isConnected) previouslyFocused.focus();
    };
  });

  createChangeEffect(
    () => props.wsUrl,
    (wsUrl) => {
      const audio = props.audio;
      let ws: WebSocket | undefined;
      let rafId = 0;
      let destroyed = false;
      let failed = false;

      setStatus("connecting", t("desktop.agentsVoiceLiveConnecting"));
      setCaptionText("");
      setAudioBlocked(audio.contextState === "suspended");

      const closeSocket = () => {
        try {
          ws?.close();
        } catch {
          /* socket already closed */
        }
      };
      const teardown = () => {
        if (destroyed) return;
        destroyed = true;
        flushTurn();
        cancelAnimationFrame(rafId);
        closeSocket();
        audio?.destroy();
      };
      activeTeardown = teardown;
      const closeLive = () => {
        teardown();
        props.onClose();
      };

      const prefersReducedMotion =
        typeof window !== "undefined" &&
        window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;

      const dpr = Math.min(3, Math.max(1, window.devicePixelRatio || 1));
      const ctx2d = canvasEl?.getContext("2d");
      if (canvasEl && ctx2d) {
        canvasEl.width = Math.round(LOGICAL_SIZE * dpr);
        canvasEl.height = Math.round(LOGICAL_SIZE * dpr);
        ctx2d.setTransform(dpr, 0, 0, dpr, 0, 0);
      }

      props.onAudioEvent.onMicPcmBase64 = (base64Pcm16k, rmsLevel) => {
        userLevel = rmsLevel;
        if (!destroyed && ws?.readyState === WebSocket.OPEN && ws.bufferedAmount <= 64_000)
          ws.send(JSON.stringify({ type: "audio", data: base64Pcm16k }));
      };
      props.onAudioEvent.onPlaybackIdle = () => {
        if (!destroyed && orbState() === "speaking")
          setStatus("listening", t("desktop.agentsVoiceLiveListening"));
      };
      props.onAudioEvent.onAudioBlocked = setAudioBlocked;
      props.onAudioEvent.onTrackEnded = () => {
        if (!destroyed) setStatus("error", t("desktop.agentsVoiceLiveMicEnded"));
      };

      const startTime = performance.now();
      const drawOrb = (now: number) => {
        if (destroyed) return;
        rafId = requestAnimationFrame(drawOrb);
        if (!ctx2d) return;
        const currentState = orbState();
        const target =
          currentState === "speaking"
            ? Math.max(0.22, audio?.getPlaybackLevel() ?? 0)
            : Math.max(0.06, userLevel);
        smoothLevel += (target - smoothLevel) * 0.14;
        paintPlasmaOrb(
          ctx2d,
          prefersReducedMotion ? 0 : (now - startTime) * 0.001,
          smoothLevel,
          currentState,
          prefersReducedMotion,
          palette(),
        );
      };
      rafId = requestAnimationFrame(drawOrb);

      const onKeyDown = (e: KeyboardEvent) => {
        if (e.key === "Escape") {
          e.preventDefault();
          closeLive();
        }
      };
      const onVisibility = () => {
        if (document.visibilityState === "hidden") closeLive();
      };
      window.addEventListener("keydown", onKeyDown);
      document.addEventListener("visibilitychange", onVisibility);
      window.addEventListener("pagehide", closeLive);

      void (async () => {
        if (!navigator.mediaDevices?.getUserMedia || audio.contextState === "unavailable") {
          failed = true;
          setStatus("error", t("desktop.agentsVoiceLiveUnsupported"));
          return;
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

        const tryStartCapture = async () => {
          if (destroyed || failed || micAttached || !serverReady || !micStream) return;
          if (ws?.readyState !== WebSocket.OPEN) return;
          micAttached = true;
          await audio.attachMicrophone(micStream);
          if (destroyed || failed) return;
          await new Promise((resolve) => setTimeout(resolve, 150));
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
              void tryStartCapture();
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
          await tryStartCapture();
        } catch {
          failed = true;
          closeSocket();
          if (!destroyed) setStatus("error", t("desktop.agentsVoiceLiveMicBlocked"));
        }
      })();

      return () => {
        window.removeEventListener("keydown", onKeyDown);
        document.removeEventListener("visibilitychange", onVisibility);
        window.removeEventListener("pagehide", closeLive);
        teardown();
        if (activeTeardown === teardown) activeTeardown = undefined;
      };
    },
  );

  return (
    <div
      ref={dialogEl}
      role="dialog"
      aria-modal="true"
      aria-label={t("desktop.agentsVoiceLiveTitle", { name: props.agentName })}
      tabindex={-1}
      class="absolute inset-0 z-20 flex flex-col justify-between px-5 py-4 text-[#f7f5ef] outline-none"
      style={{
        background: `radial-gradient(circle at 50% 42%, ${palette().deep}, #101513 74%)`,
      }}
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
          onClick={() => void props.audio?.resume()}
        />
        <p role="status" aria-live="polite" class="m-0 text-sm font-medium text-[#f7f5ef]">
          {statusText()}
        </p>
        <Show when={audioBlocked()}>
          <button
            type="button"
            class="cursor-pointer rounded-pill border border-[#f7f5ef]/20 px-4 py-1.5 text-xs font-semibold text-[#f7f5ef] transition-opacity hover:opacity-90"
            style={{ background: palette().base }}
            onClick={() => void props.audio?.resume()}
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
