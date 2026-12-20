import { isServer } from "@solidjs/web";
import { action, createOptimistic, createSignal, onCleanup, untrack } from "solid-js";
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
  const [busy, setBusy] = createOptimistic(false);
  const readScope = defaults?.scope;
  const scopedString = () =>
    readScope
      ? createSignal((prev?: string) => {
          readScope();
          return untrack(busy) ? (prev ?? "") : "";
        })
      : createSignal("");
  const [error, setError] = scopedString();
  const [notice, setNotice] = scopedString();
  let [disposed, active] = [false, false];
  onCleanup(() => {
    disposed = true;
  });

  const alive = (isCurrent?: () => boolean) => !disposed && (!isCurrent || isCurrent());
  const applySuccess = <R>(value: R, opts: RunOptions<R>) => {
    if (!alive(opts.isCurrent)) return;
    const msg = typeof opts.notice === "function" ? opts.notice(value) : opts.notice;
    if (msg) setNotice(msg);
  };
  const applyError = <R>(cause: unknown, opts: RunOptions<R>) => {
    if (!alive(opts.isCurrent)) return;
    const msg = readableSettingsError(
      cause,
      opts.fallbackError ?? defaults?.fallbackError ?? "The action could not be completed.",
    );
    setError(msg);
    opts.onError?.(cause, msg);
  };

  async function* execute<R>(op: () => Promise<R>, opts: RunOptions<R>, browser: boolean) {
    if (active || busy() || disposed) return { ok: false as const };
    active = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      try {
        const value = await op();
        if (browser) yield;
        applySuccess(value, opts);
        return { ok: true as const, value };
      } catch (cause) {
        if (browser) yield;
        applyError(cause, opts);
        return { ok: false as const };
      }
    } finally {
      active = false;
      if (!browser && !disposed) setBusy(false);
      opts.onFinally?.();
    }
  }

  const runBrowser = action(<R>(op: () => Promise<R>, opts: RunOptions<R>) =>
    execute(op, opts, true),
  );

  return {
    busy,
    error,
    notice,
    disposed: () => disposed,
    reset() {
      setError("");
      setNotice("");
    },
    clearError: () => !disposed && setError(""),
    setError: (msg: string) => {
      if (!disposed) {
        setNotice("");
        setError(msg);
      }
    },
    setNotice: (msg: string) => {
      if (!disposed) {
        setError("");
        setNotice(msg);
      }
    },
    async run<R = void>(
      op: () => Promise<R>,
      opts: RunOptions<R> = {},
    ): Promise<{ ok: true; value: R } | { ok: false }> {
      if (!isServer)
        return runBrowser(op, opts) as unknown as Promise<{ ok: true; value: R } | { ok: false }>;
      const gen = execute(op, opts, false);
      return (await gen.next()).value as { ok: true; value: R } | { ok: false };
    },
  };
}
