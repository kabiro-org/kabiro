import { createSignal, onCleanup, untrack } from "solid-js";
import { plainErrorMessage } from "./command-error";

export function readableSettingsError(cause: unknown, fallback: string): string {
  return cause instanceof Error ? plainErrorMessage(cause.message) : fallback;
}

/**
 * Shared busy / error / notice / disposal primitive for Kabiro settings panels.
 */
export function createSettingsAction(defaults?: { fallbackError?: string; scope?: () => unknown }) {
  const [busy, setBusy] = createSignal(false);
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
  // Solid 2.0 signal writes flush asynchronously; guard synchronous re-entry too.
  let active = false;

  onCleanup(() => {
    disposed = true;
  });

  const isAlive = (isCurrent?: () => boolean) => !disposed && (isCurrent ? isCurrent() : true);

  function reset() {
    setError("");
    setNotice("");
  }

  async function run<R = void>(
    operation: () => Promise<R>,
    options: {
      notice?: string | ((result: R) => string | undefined);
      fallbackError?: string;
      isCurrent?: () => boolean;
      onError?: (cause: unknown, message: string) => void;
      onFinally?: () => void;
    } = {},
  ): Promise<{ ok: true; value: R } | { ok: false }> {
    if (active || busy() || disposed) return { ok: false };
    active = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const value = await operation();
      if (isAlive(options.isCurrent)) {
        const message =
          typeof options.notice === "function" ? options.notice(value) : options.notice;
        if (message) setNotice(message);
      }
      return { ok: true, value };
    } catch (cause) {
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
      if (!disposed) setBusy(false);
      options.onFinally?.();
    }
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
