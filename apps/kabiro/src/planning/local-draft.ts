import { createMemo, createSignal, onCleanup, untrack } from "solid-js";

export function scopedSignal<T>(scope: () => unknown, initial: () => T) {
  const key = createMemo(scope);
  return createSignal<T>(() => {
    key();
    return untrack(initial);
  });
}

export function endSentence(text: string): string {
  const trimmed = text.trim();
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

const tryStorage = <T>(run: () => T, fallback: T): T => {
  try {
    return run();
  } catch {
    return fallback;
  }
};

export const readLocalDraft = <T>(
  storageKey: string,
  parse: (raw: unknown) => T | undefined,
  storage?: Pick<Storage, "getItem">,
): T | undefined =>
  tryStorage(() => {
    const stored = (storage ?? localStorage).getItem(storageKey);
    return stored ? parse(JSON.parse(stored)) : undefined;
  }, undefined);

export function writeLocalDraft(storageKey: string, value: unknown, onError?: () => void): void {
  try {
    localStorage.setItem(storageKey, JSON.stringify(value));
  } catch {
    onError?.();
  }
}

export const removeLocalDraft = (storageKey: string): void =>
  tryStorage(() => localStorage.removeItem(storageKey), undefined);

export const readSessionText = (storageKey: string): string | null =>
  tryStorage(() => sessionStorage.getItem(storageKey), null);

export const writeSessionText = (storageKey: string, value: string): void =>
  tryStorage(() => sessionStorage.setItem(storageKey, value), undefined);

export const removeSessionText = (storageKey: string): void =>
  tryStorage(() => sessionStorage.removeItem(storageKey), undefined);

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

const EDITABLE_SELECTOR =
  "input, textarea, select, [contenteditable]:not([contenteditable='false']), [role='textbox']";

const isEditableEventTarget = (target: EventTarget | null): boolean =>
  target instanceof HTMLElement && Boolean(target.closest(EDITABLE_SELECTOR));

/** Shared j/k (+ optional arrow) keyboard list navigator for Board and Inbox lists. */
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
    isEditableEventTarget(event.target)
  )
    return false;
  const lower = event.key.toLowerCase();
  const delta =
    lower === "j" || (options.allowArrows && lower === "arrowdown")
      ? 1
      : lower === "k" || (options.allowArrows && lower === "arrowup")
        ? -1
        : undefined;
  if (delta === undefined && !(options.blurOnEscape && event.key === "Escape")) return false;
  const items = options.elements();
  if (!items.length) return false;
  const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const index = options.currentIndex
    ? options.currentIndex(items)
    : active
      ? items.indexOf(active)
      : -1;
  if (delta === undefined) {
    if (index < 0) return false;
    event.preventDefault();
    active?.blur();
    return true;
  }
  event.preventDefault();
  const next = items[stepListIndex(index, delta, items.length, Boolean(options.wrap))];
  if (next) {
    next.focus({ preventScroll: false });
    next.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
  return true;
}

const stepListIndex = (index: number, delta: -1 | 1, total: number, wrap: boolean) =>
  wrap
    ? index < 0
      ? delta > 0
        ? 0
        : total - 1
      : (index + delta + total) % total
    : Math.max(0, Math.min(total - 1, index + delta));
