import { createSignal, onCleanup, type Setter, untrack } from "solid-js";
import { createChangeEffect } from "./change-effect";
import { plainErrorMessage } from "./command-error";

export const readableSettingsError = (cause: unknown, fallback: string) =>
  cause instanceof Error ? plainErrorMessage(cause.message) : fallback;

type RunOptions<R> = {
  notice?: string | ((result: R) => string | undefined);
  fallbackError?: string;
  isCurrent?: () => boolean;
  onError?: (cause: unknown, message: string) => void;
  onFinally?: () => void;
};

export function createSettingsAction(defaults?: {
  fallbackError?: string | (() => string);
  scope?: () => unknown;
  onErrorChange?: (cleanedError: string, dismiss: () => void) => void;
}) {
  const [busy, setBusy] = createSignal(false);
  const [pendingCounts, setPendingCounts] = createSignal<Record<string, number>>({});
  const readScope = defaults?.scope;
  const [error, setErrorRaw] = createSignal("");
  const [notice, setNotice] = createSignal("");
  if (readScope) {
    createChangeEffect(
      readScope,
      () => {
        if (!untrack(busy)) {
          setErrorRaw("");
          setNotice("");
        }
      },
      { defer: true },
    );
  }
  let disposed = false;
  onCleanup(() => {
    disposed = true;
    defaults?.onErrorChange?.("", () => {});
  });

  const fallbackText = (override?: string) =>
    override ??
    (typeof defaults?.fallbackError === "function"
      ? defaults.fallbackError()
      : (defaults?.fallbackError ?? "The action could not be completed."));
  const setError: Setter<string> = ((value: string | ((prev: string) => string)) => {
    if (disposed) return "";
    const raw = typeof value === "function" ? value(untrack(error)) : value;
    const cleaned = raw ? plainErrorMessage(raw) : "";
    setErrorRaw(cleaned);
    defaults?.onErrorChange?.(cleaned, () => {
      if (!disposed) setErrorRaw("");
    });
    return cleaned;
  }) as Setter<string>;
  const set = (err: string, msg: string) => {
    if (disposed) return;
    setError(err);
    setNotice(msg);
  };
  const alive = (isCurrent?: () => boolean) => !disposed && (!isCurrent || isCurrent());
  const keyOf = () => (readScope ? String(untrack(readScope) ?? "default") : "default");
  const bump = (key: string, delta: number) =>
    setPendingCounts((prev) => {
      const next = (prev[key] ?? 0) + delta;
      if (next <= 0) {
        const { [key]: _, ...rest } = prev;
        return rest;
      }
      return { ...prev, [key]: next };
    });

  return {
    busy,
    pending(key?: string) {
      const counts = pendingCounts();
      if (key !== undefined) return (counts[key] ?? 0) > 0;
      return (
        busy() ||
        (readScope ? (counts[keyOf()] ?? 0) > 0 : Object.values(counts).some((c) => c > 0))
      );
    },
    pendingContexts: pendingCounts,
    error,
    notice,
    disposed: () => disposed,
    reset: () => set("", ""),
    clearError: () => setError(""),
    setError,
    setNotice: (msg: string) => set("", msg),
    async mutate<R>(
      op: () => Promise<R>,
      contextIsCurrent?: () => boolean,
      key = keyOf(),
    ): Promise<{ ok: true; value: Awaited<R> } | { ok: false }> {
      const checkCurrent = contextIsCurrent ?? (() => keyOf() === key);
      bump(key, 1);
      setError("");
      try {
        return { ok: true, value: await op() };
      } catch (cause) {
        if (alive(checkCurrent)) setError(readableSettingsError(cause, fallbackText()));
        return { ok: false };
      } finally {
        bump(key, -1);
      }
    },
    async run<R = void>(
      op: () => Promise<R>,
      opts: RunOptions<R> = {},
    ): Promise<{ ok: true; value: R } | { ok: false }> {
      if (busy() || disposed) return { ok: false };
      setBusy(true);
      set("", "");
      try {
        const value = await op();
        if (alive(opts.isCurrent)) {
          const msg = typeof opts.notice === "function" ? opts.notice(value) : opts.notice;
          if (msg) setNotice(msg);
        }
        return { ok: true, value };
      } catch (cause) {
        if (alive(opts.isCurrent)) {
          const msg = readableSettingsError(cause, fallbackText(opts.fallbackError));
          setError(msg);
          opts.onError?.(cause, msg);
        }
        return { ok: false };
      } finally {
        if (!disposed) setBusy(false);
        opts.onFinally?.();
      }
    },
  };
}
