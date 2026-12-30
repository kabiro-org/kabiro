import { createMemo, createSignal, untrack } from "solid-js";
import {
  readDraftText,
  readStorageJSON,
  removeDraftText,
  removeStorageKey,
  subscribeDraftText,
  writeDraftText,
  writeStorageJSON,
} from "../shared/browser-storage";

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

export const readLocalDraft = readStorageJSON;
export const writeLocalDraft = writeStorageJSON;
export const removeLocalDraft = removeStorageKey;
export const readSessionText = readDraftText;
export const writeSessionText = writeDraftText;
export const removeSessionText = removeDraftText;
export { subscribeDraftText };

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
