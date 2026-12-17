import { createMemo, createSignal } from "solid-js";
import { createChangeEffect } from "../../shared/change-effect";

// Whole milliseconds spent in the current wait. A new value from `waiting`
// restarts the count; a falsy value ends it. Ticks only repaint the reading.
export function createWaitElapsed(
  waiting: () => unknown,
  intervalMilliseconds = 5_000,
  resolveOrigin: (value: unknown) => number = () => Date.now(),
) {
  const [now, setNow] = createSignal(Date.now());
  const key = createMemo(waiting);
  const started = createMemo(() => {
    const value = key();
    return value ? resolveOrigin(value) : undefined;
  });
  createChangeEffect(started, (origin) => {
    if (origin === undefined) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), intervalMilliseconds);
    return () => clearInterval(timer);
  });
  return () => {
    const origin = started();
    return origin === undefined ? 0 : Math.max(0, now() - origin);
  };
}

export function waitLabel(milliseconds: number) {
  const seconds = Math.floor(Math.max(0, milliseconds) / 1_000);
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes} min ${seconds % 60} s`;
}
