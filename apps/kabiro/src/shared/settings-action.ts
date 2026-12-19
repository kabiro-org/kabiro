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
  const [error, setError] = readScope
    ? createSignal((prev?: string) => {
        readScope();
        return untrack(busy) ? (prev ?? "") : "";
      })
    : createSignal("");
  const [notice, setNotice] = readScope
    ? createSignal((prev?: string) => {
        readScope();
        return untrack(busy) ? (prev ?? "") : "";
      })
    : createSignal("");
  let disposed = false;
  // Solid 2.0 optimistic writes flush asynchronously; guard synchronous re-entry too.
  let active = false;

  onCleanup(() => {
    disposed = true;
  });

  const isAlive = (isCurrent?: () => boolean) => !disposed && (isCurrent ? isCurrent() : true);

  function reset() {
    setError("");
    setNotice("");
  }

  type RunOptions<R> = {
    notice?: string | ((result: R) => string | undefined);
    fallbackError?: string;
    isCurrent?: () => boolean;
    onError?: (cause: unknown, message: string) => void;
    onFinally?: () => void;
  };

  async function executeCore<R>(
    operation: () => Promise<R>,
    options: RunOptions<R>,
    afterAwait?: () => void,
  ): Promise<{ ok: true; value: R } | { ok: false }> {
    if (active || busy() || disposed) return { ok: false };
    active = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const value = await operation();
      afterAwait?.();
      if (isAlive(options.isCurrent)) {
        const message =
          typeof options.notice === "function" ? options.notice(value) : options.notice;
        if (message) setNotice(message);
      }
      return { ok: true, value };
    } catch (cause) {
      afterAwait?.();
      if (isAlive(options.isCurrent)) {
        const message = readableSettingsError(
          cause,
          options.fallbackError ?? defaults?.fallbackError ?? "The action could not be completed.",
        );
        setError(message);
        options.onError?.(cause, message);
      }
      return { ok: false };
    } finally {
      active = false;
      if (isServer && !disposed) setBusy(false);
      options.onFinally?.();
    }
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
        if (isAlive(options.isCurrent)) {
          const message = readableSettingsError(
            cause,
            options.fallbackError ??
              defaults?.fallbackError ??
              "The action could not be completed.",
          );
          setError(message);
          options.onError?.(cause, message);
        }
        return { ok: false };
      }
      yield;
      if (isAlive(options.isCurrent)) {
        const message =
          typeof options.notice === "function" ? options.notice(value) : options.notice;
        if (message) setNotice(message);
      }
      return { ok: true, value };
    } finally {
      active = false;
      options.onFinally?.();
    }
  });

  function run<R = void>(
    operation: () => Promise<R>,
    options: RunOptions<R> = {},
  ): Promise<{ ok: true; value: R } | { ok: false }> {
    return isServer
      ? executeCore(operation, options)
      : (runBrowserAction(operation, options) as unknown as Promise<
          { ok: true; value: R } | { ok: false }
        >);
  }

  return {
    busy,
    error,
    notice,
    disposed: () => disposed,
    reset,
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

export type SettingsAction = ReturnType<typeof createSettingsAction>;
