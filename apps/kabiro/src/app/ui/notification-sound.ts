import { createRoot, createSignal, runWithOwner } from "solid-js";

const SOUND_STORAGE_KEY = "kabiro:notification-sound";

function readStoredSoundEnabled(): boolean {
  try {
    const raw = globalThis.localStorage?.getItem(SOUND_STORAGE_KEY);
    if (raw === "false" || raw === "0") return false;
  } catch {}
  return true;
}

let soundSignal: ReturnType<typeof createSignal<boolean>> | undefined;
let storageBound = false;
const getSoundSignal = () => {
  if (!soundSignal) {
    soundSignal = runWithOwner(null, () =>
      createRoot(() => createSignal<boolean>(readStoredSoundEnabled())),
    );
  }
  const sig = soundSignal;
  if (!storageBound && typeof window !== "undefined") {
    storageBound = true;
    window.addEventListener("storage", (e) => {
      if (e.key === SOUND_STORAGE_KEY) sig[1](readStoredSoundEnabled());
    });
  }
  return sig;
};

export const notificationSoundEnabled = (): boolean => getSoundSignal()[0]();

export function setNotificationSoundEnabled(enabled: boolean): void {
  getSoundSignal()[1](enabled);
  try {
    globalThis.localStorage?.setItem(SOUND_STORAGE_KEY, enabled ? "true" : "false");
  } catch {}
}

let audioCtx: AudioContext | null = null;
let unlockBound = false;
let lastPlayedAt = 0;

function audioCtor(): typeof AudioContext | undefined {
  if (typeof window === "undefined") return undefined;
  return (
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  );
}

function bindGestureUnlock(): void {
  if (unlockBound || typeof window === "undefined") return;
  unlockBound = true;
  const unlock = () => {
    const Ctor = audioCtor();
    if (!Ctor) return;
    if (!audioCtx || audioCtx.state === "closed") audioCtx = new Ctor();
    if (audioCtx.state === "suspended") void audioCtx.resume().catch(() => {});
    if (audioCtx.state === "running") {
      window.removeEventListener("pointerdown", unlock, true);
      window.removeEventListener("keydown", unlock, true);
    }
  };
  window.addEventListener("pointerdown", unlock, { capture: true, passive: true });
  window.addEventListener("keydown", unlock, { capture: true, passive: true });
}

bindGestureUnlock();

export function playNotificationSound(kind: "message" | "attention" = "message"): void {
  if (!notificationSoundEnabled()) return;
  const now = Date.now();
  if (now - lastPlayedAt < 600) return;
  if (audioCtx?.state !== "running") return;
  lastPlayedAt = now;
  try {
    const base = audioCtx.currentTime;
    const notes = kind === "attention" ? [587.33, 880] : [523.25, 659.25];
    for (const [i, freq] of notes.entries()) {
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(freq, base + i * 0.085);
      gain.gain.setValueAtTime(0.0001, base + i * 0.085);
      gain.gain.exponentialRampToValueAtTime(0.065, base + i * 0.085 + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, base + i * 0.085 + 0.22);
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start(base + i * 0.085);
      osc.stop(base + i * 0.085 + 0.24);
    }
  } catch {}
}
