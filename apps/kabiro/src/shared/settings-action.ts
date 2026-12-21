import { createSignal, onCleanup, untrack } from "solid-js";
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

export function createSettingsAction(defaults?: { fallbackError?: string; scope?: () => unknown }) {
  const [busy, setBusy] = createSignal(false);
  const readScope = defaults?.scope;
  const scoped = () =>
    readScope
      ? createSignal((prev?: string) => {
          readScope();
          return untrack(busy) ? (prev ?? "") : "";
        })
      : createSignal("");
  const [error, setError] = scoped();
  const [notice, setNotice] = scoped();
  let disposed = false;
  onCleanup(() => {
    disposed = true;
  });

  const set = (err: string, msg: string) => {
    if (disposed) return;
    setError(err);
    setNotice(msg);
  };
  const alive = (isCurrent?: () => boolean) => !disposed && (!isCurrent || isCurrent());

  return {
    busy,
    error,
    notice,
    disposed: () => disposed,
    reset: () => set("", ""),
    clearError: () => !disposed && setError(""),
    setError: (msg: string) => set(msg, ""),
    setNotice: (msg: string) => set("", msg),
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
          const msg = readableSettingsError(
            cause,
            opts.fallbackError ?? defaults?.fallbackError ?? "The action could not be completed.",
          );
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
