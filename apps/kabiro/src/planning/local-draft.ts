import { createMemo, createSignal, onCleanup, untrack } from "solid-js";

export function scopedSignal<T>(scope: () => unknown, initial: () => T) {
  const key = createMemo(scope);
  return createSignal<T>(() => {
    key();
    return untrack(initial);
  });
}

export const endSentence = (text: string): string => {
  const t = text.trim();
  return /[.!?]$/.test(t) ? t : `${t}.`;
};

const tryStorage = <T>(run: () => T, fallback: T): T => {
  try {
    return run();
  } catch {
    return fallback;
  }
};

export const readLocalDraft = <T>(
  key: string,
  parse: (raw: unknown) => T | undefined,
  storage?: Pick<Storage, "getItem">,
): T | undefined =>
  tryStorage(() => {
    const raw = (storage ?? localStorage).getItem(key);
    return raw ? parse(JSON.parse(raw)) : undefined;
  }, undefined);

export const writeLocalDraft = (key: string, value: unknown, onError?: () => void): void => {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    onError?.();
  }
};
export const removeLocalDraft = (key: string): void =>
  tryStorage(() => localStorage.removeItem(key), undefined);

export function createLocalDraft<T>(
  storageKey: () => string,
  parse: (raw: unknown) => T | undefined,
  initial: () => T,
) {
  const [value, setValue] = createSignal<T>(() =>
    untrack(() => readLocalDraft(storageKey(), parse) ?? initial()),
  );
  return {
    value,
    set(next: T, onError?: () => void) {
      setValue(() => next);
      writeLocalDraft(storageKey(), next, onError);
    },
    clear() {
      removeLocalDraft(storageKey());
    },
  };
}
export const readSessionText = (key: string): string | null =>
  tryStorage(() => sessionStorage.getItem(key), null);
export const writeSessionText = (key: string, value: string): void =>
  tryStorage(() => sessionStorage.setItem(key, value), undefined);
export const removeSessionText = (key: string): void =>
  tryStorage(() => sessionStorage.removeItem(key), undefined);

export function createAutosaveTimer(delayMs: number, save: () => void | Promise<void>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancel = () => {
    clearTimeout(timer);
    timer = undefined;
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

const EDITABLE_RE =
  "input, textarea, select, [contenteditable]:not([contenteditable='false']), [role='textbox']";

const stepIndex = (idx: number, delta: -1 | 1, total: number, wrap: boolean) =>
  wrap
    ? idx < 0
      ? delta > 0
        ? 0
        : total - 1
      : (idx + delta + total) % total
    : Math.max(0, Math.min(total - 1, idx + delta));

export function navigateKeyboardList(
  event: KeyboardEvent,
  options: {
    elements: () => HTMLElement[];
    currentIndex?: (elements: HTMLElement[]) => number;
    allowArrows?: boolean;
    wrap?: boolean;
    blurOnEscape?: boolean;
  },
): boolean {
  if (
    event.defaultPrevented ||
    event.isComposing ||
    event.metaKey ||
    event.ctrlKey ||
    event.altKey ||
    event.shiftKey ||
    (event.target instanceof HTMLElement && event.target.closest(EDITABLE_RE))
  )
    return false;
  const k = event.key.toLowerCase();
  const delta =
    k === "j" || (options.allowArrows && k === "arrowdown")
      ? 1
      : k === "k" || (options.allowArrows && k === "arrowup")
        ? -1
        : undefined;
  if (delta === undefined && !(options.blurOnEscape && event.key === "Escape")) return false;
  const items = options.elements();
  if (!items.length) return false;
  const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const idx = options.currentIndex
    ? options.currentIndex(items)
    : active
      ? items.indexOf(active)
      : -1;
  if (delta === undefined) {
    if (idx < 0) return false;
    event.preventDefault();
    active?.blur();
    return true;
  }
  event.preventDefault();
  const next = items[stepIndex(idx, delta, items.length, Boolean(options.wrap))];
  if (next) {
    next.focus({ preventScroll: false });
    next.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
  return true;
}
