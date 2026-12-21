import { createSignal, untrack } from "solid-js";
import { type DesktopBackgroundKey, isDesktopBackgroundKey } from "#domain/interface";

export function readCachedDesktopBackground(projectID?: string): DesktopBackgroundKey | undefined {
  if (typeof window === "undefined") return undefined;
  try {
    for (const key of [
      projectID ? `kabiro:bg:project:${projectID}` : undefined,
      "kabiro:bg:last",
    ]) {
      const value = key ? localStorage.getItem(key) : null;
      if (value && isDesktopBackgroundKey(value)) return value;
    }
  } catch {}
  return undefined;
}

export type ThemePreference = "system" | "light" | "dark";
type ResolvedTheme = "light" | "dark";

export const THEME_STORAGE_KEY = "kabiro:theme";
const LIGHT_THEME_COLOR = "#f7f5ef";
const DARK_THEME_COLOR = "#131715";

export const isThemePreference = (value: unknown): value is ThemePreference =>
  value === "system" || value === "light" || value === "dark";
export const resolveThemePreference = (
  preference: ThemePreference,
  systemPrefersDark: boolean,
): ResolvedTheme => (preference === "system" ? (systemPrefersDark ? "dark" : "light") : preference);

export function readStoredThemePreference(
  storage: Pick<Storage, "getItem"> | undefined = typeof window !== "undefined"
    ? window.localStorage
    : undefined,
): ThemePreference {
  try {
    const raw = storage?.getItem(THEME_STORAGE_KEY);
    return isThemePreference(raw) ? raw : "system";
  } catch {
    return "system";
  }
}

export function writeStoredThemePreference(
  preference: ThemePreference,
  storage: Pick<Storage, "setItem" | "removeItem"> | undefined = typeof window !== "undefined"
    ? window.localStorage
    : undefined,
): void {
  try {
    if (preference === "system") storage?.removeItem(THEME_STORAGE_KEY);
    else storage?.setItem(THEME_STORAGE_KEY, preference);
  } catch {
    /* Ignore storage quota or private browsing failures. */
  }
}

const readSystemPrefersDark = () =>
  typeof window !== "undefined" &&
  typeof window.matchMedia === "function" &&
  window.matchMedia("(prefers-color-scheme: dark)").matches;

let themeSwitchFrame: number | undefined;
function applyThemeToDocument(
  resolved: ResolvedTheme,
  preference: ThemePreference,
  doc: Document | undefined = typeof document !== "undefined" ? document : undefined,
): void {
  if (!doc) return;
  const root = doc.documentElement;
  const switching = root.dataset["theme"] !== undefined && root.dataset["theme"] !== resolved;
  if (switching) root.dataset["themeSwitching"] = "true";
  root.dataset["theme"] = resolved;
  root.dataset["themePreference"] = preference;
  const meta = doc.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (meta) meta.content = resolved === "dark" ? DARK_THEME_COLOR : LIGHT_THEME_COLOR;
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
  (themeSignals ??= {
    preference: createSignal<ThemePreference>(readStoredThemePreference()),
    systemDark: createSignal<boolean>(readSystemPrefersDark()),
  });

export function attachSystemThemeListener(): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => {};
  const signals = getThemeSignals();
  const query = window.matchMedia("(prefers-color-scheme: dark)");
  const sync = (matches: boolean) => {
    signals.systemDark[1](matches);
    const pref = untrack(signals.preference[0]);
    applyThemeToDocument(resolveThemePreference(pref, matches), pref);
  };
  const onChange = (e: MediaQueryListEvent) => sync(e.matches);
  query.addEventListener("change", onChange);
  sync(query.matches);
  return () => query.removeEventListener("change", onChange);
}

export const themePreference = (): ThemePreference =>
  typeof window === "undefined" && !themeSignals ? "system" : getThemeSignals().preference[0]();

export function resolvedTheme(): ResolvedTheme {
  if (typeof window === "undefined" && !themeSignals) return "light";
  const s = getThemeSignals();
  return resolveThemePreference(s.preference[0](), s.systemDark[0]());
}

export function setThemePreference(preference: ThemePreference): void {
  const s = getThemeSignals();
  s.preference[1](preference);
  writeStoredThemePreference(preference);
  applyThemeToDocument(resolveThemePreference(preference, untrack(s.systemDark[0])), preference);
}

export const PREPAINT_THEME_SCRIPT = `(function(){try{var p=localStorage.getItem(${JSON.stringify(THEME_STORAGE_KEY)});if(p!=="light"&&p!=="dark")p="system";var d=p==="dark"||(p==="system"&&window.matchMedia&&window.matchMedia("(prefers-color-scheme: dark)").matches);var r=d?"dark":"light";document.documentElement.dataset.theme=r;document.documentElement.dataset.themePreference=p;var m=document.querySelector('meta[name="theme-color"]');if(m)m.content=d?${JSON.stringify(DARK_THEME_COLOR)}:${JSON.stringify(LIGHT_THEME_COLOR)};}catch(e){}})();`;

const GLASS_LIFT_SELECTOR = [
  ".glass-lift",
  '[data-glass-interactive="lift"]',
  ".primary-button",
  ".quiet-button",
  ".danger-button",
  ".lane-add-ticket",
].join(", ");
const GLASS_SHEEN_SELECTOR = [
  '[data-glass-interactive="sheen"]',
  ".top-dock-pill",
  ".ticket-card",
  ".epic-stack",
  ".home-brain-dump",
].join(", ");
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const softCurve = (n: number) => (n === 0 ? 0 : Math.sign(n) * Math.abs(n) ** 0.85);
const isGlassDisabled = (el: HTMLElement) =>
  el.matches(":disabled") ||
  el.getAttribute("aria-disabled") === "true" ||
  el.dataset["dragging"] === "true";

function computeGlassTiltState(
  rect: Pick<DOMRect, "left" | "top" | "width" | "height">,
  clientX: number,
  clientY: number,
  lift: boolean,
) {
  if (rect.width <= 0 || rect.height <= 0) return { px: 0, py: 0, mx: 0, my: 0, rx: 0, ry: 0 };
  const px = clamp(clientX - rect.left, 0, rect.width);
  const py = clamp(clientY - rect.top, 0, rect.height);
  if (!lift) return { px, py, mx: 0, my: 0, rx: 0, ry: 0 };
  const nx = clamp((clientX - (rect.left + rect.width / 2)) / (rect.width / 2), -1, 1);
  const ny = clamp((clientY - (rect.top + rect.height / 2)) / (rect.height / 2), -1, 1);
  const maxTilt = rect.width > 140 ? 2.2 : 3.6;
  const mx = Number((softCurve(nx) * 2 * (rect.width > 120 ? 0.75 : 1)).toFixed(2));
  const my = Number((softCurve(ny) * 2 * (rect.height > 64 ? 0.65 : 0.85)).toFixed(2));
  const rx = Number((-softCurve(ny) * maxTilt).toFixed(2));
  const ry = Number((softCurve(nx) * maxTilt).toFixed(2));
  return { px, py, mx, my, rx, ry };
}

function clearGlassVars(el: HTMLElement | null) {
  if (!el) return;
  delete el.dataset["glassHover"];
  for (const prop of ["--glass-mx", "--glass-my", "--glass-rx", "--glass-ry"])
    el.style.removeProperty(prop);
}

/**
 * Passive RAF-throttled Liquid Glass pointer motion: drives subtle 3D micro-tilt,
 * magnetic lift, and cursor-following specular sheen on standalone glass controls.
 */
export function attachGlassMotionListener(
  doc: Document | undefined = typeof document !== "undefined" ? document : undefined,
): () => void {
  if (typeof window === "undefined" || !doc) return () => {};
  const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)");
  const finePointer = window.matchMedia?.("(hover: hover) and (pointer: fine)");
  let activeLift: HTMLElement | null = null;
  let activeSheen: HTMLElement | null = null;
  let pending: PointerEvent | null = null;
  let frameID: number | undefined;

  const reset = () => {
    pending = null;
    if (frameID !== undefined) {
      window.cancelAnimationFrame(frameID);
      frameID = undefined;
    }
    clearGlassVars(activeLift);
    clearGlassVars(activeSheen);
    activeLift = null;
    activeSheen = null;
  };

  const apply = (el: HTMLElement | null, event: PointerEvent, lift: boolean) => {
    if (!el) return;
    const s = computeGlassTiltState(el.getBoundingClientRect(), event.clientX, event.clientY, lift);
    el.dataset["glassHover"] = "true";
    el.style.setProperty("--glass-px", `${s.px.toFixed(1)}px`);
    el.style.setProperty("--glass-py", `${s.py.toFixed(1)}px`);
    if (lift) {
      el.style.setProperty("--glass-mx", `${s.mx}px`);
      el.style.setProperty("--glass-my", `${s.my}px`);
      el.style.setProperty("--glass-rx", `${s.rx}deg`);
      el.style.setProperty("--glass-ry", `${s.ry}deg`);
    }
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
    if (activeLift !== nextLift) clearGlassVars(activeLift);
    if (activeSheen !== nextSheen) clearGlassVars(activeSheen);
    activeLift = nextLift;
    activeSheen = nextSheen;
    apply(activeLift, event, true);
    apply(activeSheen, event, false);
  };

  const onMove = (event: PointerEvent) => {
    if (event.pointerType === "touch") return;
    pending = event;
    if (frameID === undefined) frameID = window.requestAnimationFrame(flush);
  };

  doc.addEventListener("pointermove", onMove, { passive: true });
  doc.addEventListener("pointerleave", reset, { passive: true });
  doc.addEventListener("pointercancel", reset, { passive: true });
  window.addEventListener("blur", reset, { passive: true });
  return () => {
    reset();
    doc.removeEventListener("pointermove", onMove);
    doc.removeEventListener("pointerleave", reset);
    doc.removeEventListener("pointercancel", reset);
    window.removeEventListener("blur", reset);
  };
}
