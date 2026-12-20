import { isServer } from "@solidjs/web";
import { action, createOptimistic, createSignal, onCleanup, untrack } from "solid-js";
import { plainErrorMessage } from "./command-error";

export function readableSettingsError(cause: unknown, fallback: string): string {
  return cause instanceof Error ? plainErrorMessage(cause.message) : fallback;
}

/**
 * Shared Solid 2.0 optimistic action / error / notice / disposal primitive for Kabiro settings panels.
 */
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
  let disposed = false;
  let active = false;

  onCleanup(() => {
    disposed = true;
  });

  const isAlive = (isCurrent?: () => boolean) => !disposed && (isCurrent ? isCurrent() : true);

  type RunOptions<R> = {
    notice?: string | ((result: R) => string | undefined);
    fallbackError?: string;
    isCurrent?: () => boolean;
    onError?: (cause: unknown, message: string) => void;
    onFinally?: () => void;
  };

  function handleResult<R>(value: R, options: RunOptions<R>) {
    if (!isAlive(options.isCurrent)) return;
    const message = typeof options.notice === "function" ? options.notice(value) : options.notice;
    if (message) setNotice(message);
  }

  function handleError<R>(cause: unknown, options: RunOptions<R>) {
    if (!isAlive(options.isCurrent)) return;
    const message = readableSettingsError(
      cause,
      options.fallbackError ?? defaults?.fallbackError ?? "The action could not be completed.",
    );
    setError(message);
    options.onError?.(cause, message);
  }

  const runBrowserAction = action(async function* <R>(
    operation: () => Promise<R>,
    options: RunOptions<R>,
  ): AsyncGenerator<void, { ok: true; value: R } | { ok: false }, void> {
    if (active || busy() || disposed) return { ok: false };
    active = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      let value: R;
      try {
        value = await operation();
      } catch (cause) {
        yield;
        handleError(cause, options);
        return { ok: false };
      }
      yield;
      handleResult(value, options);
      return { ok: true, value };
    } finally {
      active = false;
      options.onFinally?.();
    }
  });

  async function run<R = void>(
    operation: () => Promise<R>,
    options: RunOptions<R> = {},
  ): Promise<{ ok: true; value: R } | { ok: false }> {
    if (!isServer) {
      return runBrowserAction(operation, options) as unknown as Promise<
        { ok: true; value: R } | { ok: false }
      >;
    }
    if (active || busy() || disposed) return { ok: false };
    active = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const value = await operation();
      handleResult(value, options);
      return { ok: true, value };
    } catch (cause) {
      handleError(cause, options);
      return { ok: false };
    } finally {
      active = false;
      if (!disposed) setBusy(false);
      options.onFinally?.();
    }
  }

  return {
    busy,
    error,
    notice,
    disposed: () => disposed,
    reset() {
      setError("");
      setNotice("");
    },
    clearError: () => {
      if (!disposed) setError("");
    },
    setError: (message: string) => {
      if (!disposed) {
        setNotice("");
        setError(message);
      }
    },
    setNotice: (message: string) => {
      if (!disposed) {
        setError("");
        setNotice(message);
      }
    },
    run,
  };
}
