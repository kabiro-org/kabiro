import { createRoot, createSignal, runWithOwner } from "solid-js";
import {
  claimCrossTabCooldown,
  readStorageText,
  subscribeStorageKey,
  writeStorageText,
} from "../../shared/browser-storage";

const SOUND_STORAGE_KEY = "kabiro:notification-sound";
const SOUND_COOLDOWN_KEY = "kabiro:notification-sound-at";
const readStoredSoundEnabled = (): boolean => {
  const raw = readStorageText(SOUND_STORAGE_KEY);
  return raw !== "false" && raw !== "0";
};

let soundSignal: ReturnType<typeof createSignal<boolean>> | undefined;
let [storageBound, audioCtx, lastPlayedAt] = [false, null as AudioContext | null, 0];

const getSoundSignal = () => {
  if (!soundSignal)
    soundSignal = runWithOwner(null, () =>
      createRoot(() => createSignal<boolean>(readStoredSoundEnabled())),
    );
  const sig = soundSignal;
  if (!storageBound && typeof window !== "undefined") {
    storageBound = true;
    subscribeStorageKey(SOUND_STORAGE_KEY, () => sig[1](readStoredSoundEnabled()));
  }
  return sig;
};

export const notificationSoundEnabled = (): boolean => getSoundSignal()[0]();
export function setNotificationSoundEnabled(enabled: boolean): void {
  getSoundSignal()[1](enabled);
  writeStorageText(SOUND_STORAGE_KEY, String(enabled));
}

if (typeof window !== "undefined") {
  const unlock = () => {
    const Ctor =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return;
    if (!audioCtx || audioCtx.state === "closed") audioCtx = new Ctor();
    if (audioCtx.state === "suspended") void audioCtx.resume().catch(() => {});
    if (audioCtx.state === "running") {
      window.removeEventListener("pointerdown", unlock, true);
      window.removeEventListener("keydown", unlock, true);
    }
  };
  for (const ev of ["pointerdown", "keydown"] as const)
    window.addEventListener(ev, unlock, { capture: true, passive: true });
}

export function playNotificationSound(kind: "message" | "attention" = "message"): void {
  const now = Date.now();
  if (
    !notificationSoundEnabled() ||
    now - lastPlayedAt < 600 ||
    audioCtx?.state !== "running" ||
    !claimCrossTabCooldown(SOUND_COOLDOWN_KEY, 600, now)
  )
    return;
  lastPlayedAt = now;
  try {
    const base = audioCtx.currentTime;
    for (const [i, freq] of (kind === "attention" ? [587.33, 880] : [523.25, 659.25]).entries()) {
      const t0 = base + i * 0.085;
      const [osc, gain] = [audioCtx.createOscillator(), audioCtx.createGain()];
      osc.type = "sine";
      osc.frequency.setValueAtTime(freq, t0);
      gain.gain.setValueAtTime(0.0001, t0);
      gain.gain.exponentialRampToValueAtTime(0.065, t0 + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.22);
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start(t0);
      osc.stop(t0 + 0.24);
    }
  } catch {}
}
