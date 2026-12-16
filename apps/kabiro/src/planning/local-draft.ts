import { onCleanup } from "solid-js";

export function readLocalDraft<T>(
  storageKey: string,
  parse: (raw: unknown) => T | undefined,
  storage?: Pick<Storage, "getItem">,
): T | undefined {
  try {
    const target = storage ?? localStorage;
    const stored = target.getItem(storageKey);
    if (!stored) return undefined;
    return parse(JSON.parse(stored));
  } catch {
    return undefined;
  }
}

export function writeLocalDraft(storageKey: string, value: unknown, onError?: () => void): void {
  try {
    localStorage.setItem(storageKey, JSON.stringify(value));
  } catch {
    onError?.();
  }
}

export function removeLocalDraft(storageKey: string): void {
  try {
    localStorage.removeItem(storageKey);
  } catch {
    // Ignore storage unavailability on cleanup.
  }
}

export function readSessionText(storageKey: string): string | null {
  try {
    return sessionStorage.getItem(storageKey);
  } catch {
    return null;
  }
}

export function writeSessionText(storageKey: string, value: string): void {
  try {
    sessionStorage.setItem(storageKey, value);
  } catch {
    // In-memory state retains active text when browser storage is unavailable.
  }
}

export function removeSessionText(storageKey: string): void {
  try {
    sessionStorage.removeItem(storageKey);
  } catch {
    // Ignore storage unavailability on cleanup.
  }
}

export function createAutosaveTimer(delayMs: number, save: () => void | Promise<void>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancel = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
  onCleanup(cancel);
  return {
    schedule() {
      cancel();
      timer = setTimeout(() => {
        timer = undefined;
        void save();
      }, delayMs);
    },
    cancel,
  };
}

export function triageKeyDelta(
  key: string,
  options?: { allowArrows?: boolean },
): -1 | 1 | undefined {
  const lower = key.toLowerCase();
  if (lower === "j" || (options?.allowArrows && lower === "arrowdown")) return 1;
  if (lower === "k" || (options?.allowArrows && lower === "arrowup")) return -1;
  return undefined;
}

export function stepTriageIndex(
  index: number,
  delta: -1 | 1,
  total: number,
  options?: { wrap?: boolean },
): number {
  if (total <= 0) return -1;
  if (options?.wrap) {
    if (index < 0) return delta > 0 ? 0 : total - 1;
    return (index + delta + total) % total;
  }
  return Math.max(0, Math.min(total - 1, index + delta));
}
