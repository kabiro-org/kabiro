import { createRoot, createSignal, runWithOwner, untrack } from "solid-js";
import { type DesktopBackgroundKey, isDesktopBackgroundKey } from "#domain/interface";
import {
  readStorageText,
  removeStorageKey,
  subscribeStorageKey,
  writeStorageText,
} from "../../shared/browser-storage";

export function readCachedDesktopBackground(projectID?: string): DesktopBackgroundKey | undefined {
  try {
    const value = readStorageText(projectID ? `kabiro:bg:project:${projectID}` : "kabiro:bg:last");
    if (value && isDesktopBackgroundKey(value)) return value;
  } catch {}
  return undefined;
}

export type ThemePreference = "system" | "light" | "dark";
type ResolvedTheme = "light" | "dark";

export const THEME_STORAGE_KEY = "kabiro:theme";
export const isThemePreference = (v: unknown): v is ThemePreference =>
  v === "system" || v === "light" || v === "dark";
export const resolveThemePreference = (
  preference: ThemePreference,
  systemPrefersDark: boolean,
): ResolvedTheme => (preference === "system" ? (systemPrefersDark ? "dark" : "light") : preference);

export function readStoredThemePreference(storage?: Pick<Storage, "getItem">): ThemePreference {
  try {
    const raw = readStorageText(THEME_STORAGE_KEY, storage);
    return isThemePreference(raw) ? raw : "system";
  } catch {
    return "system";
  }
}

export function writeStoredThemePreference(
  preference: ThemePreference,
  storage?: Pick<Storage, "setItem" | "removeItem">,
): void {
  try {
    if (preference === "system") removeStorageKey(THEME_STORAGE_KEY, storage);
    else writeStorageText(THEME_STORAGE_KEY, preference, undefined, storage);
  } catch {}
}

let themeSwitchFrame: number | undefined;
function applyThemeToDocument(
  resolved: ResolvedTheme,
  preference: ThemePreference,
  doc: Document | undefined = globalThis.document,
): void {
  if (!doc) return;
  const root = doc.documentElement;
  const switching = root.dataset["theme"] !== undefined && root.dataset["theme"] !== resolved;
  if (switching) root.dataset["themeSwitching"] = "true";
  root.dataset["theme"] = resolved;
  root.dataset["themePreference"] = preference;
  const meta = doc.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (meta) meta.content = resolved === "dark" ? "#131715" : "#f7f5ef";
  if (!switching) return;
  const view = doc.defaultView;
  if (view && typeof view.requestAnimationFrame === "function") {
    if (themeSwitchFrame !== undefined) view.cancelAnimationFrame(themeSwitchFrame);
    themeSwitchFrame = view.requestAnimationFrame(() => {
      themeSwitchFrame = view.requestAnimationFrame(() => {
        themeSwitchFrame = undefined;
        delete root.dataset["themeSwitching"];
      });
    });
  } else {
    void root.offsetHeight;
    delete root.dataset["themeSwitching"];
  }
}

type ThemeSignals = {
  readonly preference: ReturnType<typeof createSignal<ThemePreference>>;
  readonly systemDark: ReturnType<typeof createSignal<boolean>>;
};
let themeSignals: ThemeSignals | undefined;
const getThemeSignals = (): ThemeSignals =>
  (themeSignals ??= runWithOwner(null, () =>
    createRoot(() => ({
      preference: createSignal<ThemePreference>(readStoredThemePreference()),
      systemDark: createSignal<boolean>(
        globalThis.matchMedia?.("(prefers-color-scheme: dark)").matches ?? false,
      ),
    })),
  ));

export function attachSystemThemeListener(): () => void {
  const s = getThemeSignals();
  const query = window.matchMedia("(prefers-color-scheme: dark)");
  const sync = (matches: boolean) => {
    s.systemDark[1](matches);
    const pref = untrack(s.preference[0]);
    applyThemeToDocument(resolveThemePreference(pref, matches), pref);
  };
  const onChange = (e: MediaQueryListEvent) => sync(e.matches);
  query.addEventListener("change", onChange);
  const stopStorage = subscribeStorageKey(THEME_STORAGE_KEY, () => {
    const pref = readStoredThemePreference();
    s.preference[1](pref);
    applyThemeToDocument(resolveThemePreference(pref, untrack(s.systemDark[0])), pref);
  });
  sync(query.matches);
  return () => {
    query.removeEventListener("change", onChange);
    stopStorage();
  };
}

export const themePreference = (): ThemePreference => getThemeSignals().preference[0]();
export const resolvedTheme = (): ResolvedTheme => {
  const s = getThemeSignals();
  return resolveThemePreference(s.preference[0](), s.systemDark[0]());
};
export function setThemePreference(preference: ThemePreference): void {
  const s = getThemeSignals();
  s.preference[1](preference);
  writeStoredThemePreference(preference);
  applyThemeToDocument(resolveThemePreference(preference, untrack(s.systemDark[0])), preference);
}

const GLASS_LIFT_SELECTOR =
  '.glass-lift, [data-glass-interactive="lift"], .primary-button, .quiet-button, .danger-button, .lane-add-ticket, .dock-app-item, .dock-project-trigger, .dock-avatar-trigger, .kabiro-island-shell[data-island-mode="idle"]:not(:focus-within)';
const GLASS_SHEEN_SELECTOR = '[data-glass-interactive="sheen"], .kabiro-island-shell';
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const softCurve = (n: number) => (n === 0 ? 0 : Math.sign(n) * Math.abs(n) ** 0.85);
const isGlassDisabled = (el: HTMLElement) =>
  el.matches(":disabled") ||
  el.getAttribute("aria-disabled") === "true" ||
  el.dataset["dragging"] === "true";
const glassRect = (next: HTMLElement | null, active: HTMLElement | null, rect: DOMRect | null) =>
  next ? ((next === active ? rect : null) ?? next.getBoundingClientRect()) : null;

function clearGlassVars(el: HTMLElement | null) {
  if (!el) return;
  delete el.dataset["glassHover"];
  for (const prop of ["--glass-mx", "--glass-my", "--glass-rx", "--glass-ry"])
    el.style.removeProperty(prop);
}

export function attachGlassMotionListener(doc: Document = document): () => void {
  const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)");
  const finePointer = window.matchMedia?.("(hover: hover) and (pointer: fine)");
  let [activeLift, activeSheen, liftRect, sheenRect, pending, frameID]: [
    HTMLElement | null,
    HTMLElement | null,
    DOMRect | null,
    DOMRect | null,
    PointerEvent | null,
    number | undefined,
  ] = [null, null, null, null, null, undefined];

  const invalidateRects = () => {
    liftRect = null;
    sheenRect = null;
  };
  const resizeObserver =
    typeof ResizeObserver === "function" ? new ResizeObserver(invalidateRects) : undefined;
  const reset = () => {
    pending = null;
    if (frameID !== undefined) {
      window.cancelAnimationFrame(frameID);
      frameID = undefined;
    }
    resizeObserver?.disconnect();
    clearGlassVars(activeLift);
    clearGlassVars(activeSheen);
    [activeLift, activeSheen, liftRect, sheenRect] = [null, null, null, null];
  };

  const apply = (
    el: HTMLElement | null,
    rect: DOMRect | null,
    event: PointerEvent,
    lift: boolean,
  ): DOMRect | null => {
    if (!el || !rect) return null;
    const r = rect;
    if (r.width <= 0 || r.height <= 0) return null;
    el.dataset["glassHover"] = "true";
    el.style.setProperty("--glass-px", `${clamp(event.clientX - r.left, 0, r.width).toFixed(1)}px`);
    el.style.setProperty("--glass-py", `${clamp(event.clientY - r.top, 0, r.height).toFixed(1)}px`);
    if (!lift) return r;
    const nx = clamp((event.clientX - (r.left + r.width / 2)) / (r.width / 2), -1, 1);
    const ny = clamp((event.clientY - (r.top + r.height / 2)) / (r.height / 2), -1, 1);
    const maxTilt = r.width > 360 ? 1.1 : r.width > 140 ? 2.2 : 3.6;
    el.style.setProperty(
      "--glass-mx",
      `${Number((softCurve(nx) * 2 * (r.width > 360 ? 1.25 : r.width > 120 ? 0.75 : 1)).toFixed(2))}px`,
    );
    el.style.setProperty(
      "--glass-my",
      `${Number((softCurve(ny) * 2 * (r.width > 360 ? 0.9 : r.height > 64 ? 0.65 : 0.85)).toFixed(2))}px`,
    );
    el.style.setProperty("--glass-rx", `${Number((-softCurve(ny) * maxTilt).toFixed(2))}deg`);
    el.style.setProperty("--glass-ry", `${Number((softCurve(nx) * maxTilt).toFixed(2))}deg`);
    return r;
  };

  const syncObserved = (nextLift: HTMLElement | null, nextSheen: HTMLElement | null) => {
    if (activeLift === nextLift && activeSheen === nextSheen) return;
    if (activeLift !== nextLift) {
      clearGlassVars(activeLift);
      liftRect = null;
    }
    if (activeSheen !== nextSheen) {
      clearGlassVars(activeSheen);
      sheenRect = null;
    }
    [activeLift, activeSheen] = [nextLift, nextSheen];
    if (!resizeObserver) return;
    resizeObserver.disconnect();
    if (activeLift) resizeObserver.observe(activeLift);
    if (activeSheen) resizeObserver.observe(activeSheen);
  };

  const flush = () => {
    frameID = undefined;
    const event = pending;
    pending = null;
    if (
      !event ||
      event.pointerType === "touch" ||
      reducedMotion?.matches ||
      (finePointer && !finePointer.matches)
    )
      return reset();
    const target = event.target instanceof Element ? event.target : null;
    const liftHit = target?.closest<HTMLElement>(GLASS_LIFT_SELECTOR) ?? null;
    const nextLift = liftHit && !isGlassDisabled(liftHit) ? liftHit : null;
    const sheenHit = target?.closest<HTMLElement>(GLASS_SHEEN_SELECTOR) ?? null;
    const nextSheen =
      sheenHit && sheenHit !== nextLift && !isGlassDisabled(sheenHit) ? sheenHit : null;
    // Read both targets before clearing old styles or writing hover properties.
    const nextLiftRect = glassRect(nextLift, activeLift, liftRect);
    const nextSheenRect = glassRect(nextSheen, activeSheen, sheenRect);
    syncObserved(nextLift, nextSheen);
    liftRect = nextLiftRect;
    sheenRect = nextSheenRect;
    liftRect = apply(activeLift, liftRect, event, true);
    sheenRect = apply(activeSheen, sheenRect, event, false);
  };

  const ac = new AbortController();
  const opts = { passive: true, signal: ac.signal };
  doc.addEventListener(
    "pointermove",
    (event) => {
      if (event.pointerType === "touch") return;
      pending = event;
      frameID ??= window.requestAnimationFrame(flush);
    },
    opts,
  );
  doc.addEventListener(
    "scroll",
    (event) => {
      const target = event.target;
      if (!(target instanceof Node) || (!activeLift && !activeSheen)) return;
      if (
        (activeLift && target.contains(activeLift)) ||
        (activeSheen && target.contains(activeSheen))
      )
        invalidateRects();
    },
    {
      passive: true,
      capture: true,
      signal: ac.signal,
    },
  );
  window.addEventListener("resize", invalidateRects, opts);
  doc.addEventListener("pointerleave", reset, opts);
  doc.addEventListener("pointercancel", reset, opts);
  window.addEventListener("blur", reset, opts);
  return () => {
    reset();
    ac.abort();
  };
}
