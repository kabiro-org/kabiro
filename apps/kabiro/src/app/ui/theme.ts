import { createSignal } from "solid-js";

export type ThemePreference = "system" | "light" | "dark";
export type ResolvedTheme = "light" | "dark";

export const THEME_STORAGE_KEY = "kabiro:theme";
const LIGHT_THEME_COLOR = "#f7f5ef";
const DARK_THEME_COLOR = "#131715";

export function isThemePreference(value: unknown): value is ThemePreference {
  return value === "system" || value === "light" || value === "dark";
}

export function resolveThemePreference(
  preference: ThemePreference,
  systemPrefersDark: boolean,
): ResolvedTheme {
  if (preference === "dark") return "dark";
  if (preference === "light") return "light";
  return systemPrefersDark ? "dark" : "light";
}

export function readStoredThemePreference(
  storage: Pick<Storage, "getItem"> | undefined = typeof window !== "undefined"
    ? window.localStorage
    : undefined,
): ThemePreference {
  if (!storage) return "system";
  try {
    const raw = storage.getItem(THEME_STORAGE_KEY);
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
  if (!storage) return;
  try {
    if (preference === "system") storage.removeItem(THEME_STORAGE_KEY);
    else storage.setItem(THEME_STORAGE_KEY, preference);
  } catch {
    /* Ignore storage quota or private browsing failures. */
  }
}

function readSystemPrefersDark(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-color-scheme: dark)").matches;
}

let themeSwitchFrame: number | undefined;

function applyThemeToDocument(
  resolved: ResolvedTheme,
  preference: ThemePreference,
  doc: Document | undefined = typeof document !== "undefined" ? document : undefined,
): void {
  if (!doc) return;
  const previous = doc.documentElement.dataset["theme"];
  const switching = previous !== undefined && previous !== resolved;
  if (switching) {
    doc.documentElement.dataset["themeSwitching"] = "true";
  }
  doc.documentElement.dataset["theme"] = resolved;
  doc.documentElement.dataset["themePreference"] = preference;
  const meta = doc.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (meta) {
    meta.content = resolved === "dark" ? DARK_THEME_COLOR : LIGHT_THEME_COLOR;
  }
  if (switching) {
    // Hold transitions paused through Solid's reactive DOM flush and the first
    // painted frame so surfaces and active controls swap atomically.
    const view = doc.defaultView;
    if (view && typeof view.requestAnimationFrame === "function") {
      if (themeSwitchFrame !== undefined) view.cancelAnimationFrame(themeSwitchFrame);
      themeSwitchFrame = view.requestAnimationFrame(() => {
        themeSwitchFrame = view.requestAnimationFrame(() => {
          themeSwitchFrame = undefined;
          delete doc.documentElement.dataset["themeSwitching"];
        });
      });
    } else {
      void doc.documentElement.offsetHeight;
      delete doc.documentElement.dataset["themeSwitching"];
    }
  }
}

const initialPreference: ThemePreference = readStoredThemePreference();
const initialSystemDark = readSystemPrefersDark();

const [themePreferenceSignal, setThemePreferenceSignal] =
  createSignal<ThemePreference>(initialPreference);
const [systemDarkSignal, setSystemDarkSignal] = createSignal<boolean>(initialSystemDark);

let mediaQueryBound = false;

function ensureSystemThemeListener() {
  if (mediaQueryBound || typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return;
  }
  mediaQueryBound = true;
  const query = window.matchMedia("(prefers-color-scheme: dark)");
  setSystemDarkSignal(query.matches);
  const onChange = (event: MediaQueryListEvent) => {
    setSystemDarkSignal(event.matches);
    const pref = themePreferenceSignal();
    applyThemeToDocument(resolveThemePreference(pref, event.matches), pref);
  };
  query.addEventListener("change", onChange);
  const pref = themePreferenceSignal();
  applyThemeToDocument(resolveThemePreference(pref, query.matches), pref);
}

export function themePreference(): ThemePreference {
  ensureSystemThemeListener();
  return themePreferenceSignal();
}

export function resolvedTheme(): ResolvedTheme {
  ensureSystemThemeListener();
  return resolveThemePreference(themePreferenceSignal(), systemDarkSignal());
}

export function setThemePreference(preference: ThemePreference): void {
  ensureSystemThemeListener();
  setThemePreferenceSignal(preference);
  writeStoredThemePreference(preference);
  applyThemeToDocument(resolveThemePreference(preference, systemDarkSignal()), preference);
}

/**
 * Inline pre-paint snippet for the SSR shell `<head>` so reloads paint the exact
 * resolved light/dark theme from frame 0 without flashing light chrome in dark mode.
 */
export const PREPAINT_THEME_SCRIPT = `(function(){try{var p=localStorage.getItem(${JSON.stringify(THEME_STORAGE_KEY)});if(p!=="light"&&p!=="dark")p="system";var d=p==="dark"||(p==="system"&&window.matchMedia&&window.matchMedia("(prefers-color-scheme: dark)").matches);var r=d?"dark":"light";document.documentElement.dataset.theme=r;document.documentElement.dataset.themePreference=p;var m=document.querySelector('meta[name="theme-color"]');if(m)m.content=d?${JSON.stringify(DARK_THEME_COLOR)}:${JSON.stringify(LIGHT_THEME_COLOR)};}catch(e){}})();`;

export type GlassMotionMode = "lift" | "highlight" | "sheen";

export interface GlassRect {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

export interface GlassPointerState {
  readonly px: number;
  readonly py: number;
  readonly mx: number;
  readonly my: number;
}

const DEFAULT_MAGNET_MAX_PX = 2;

const GLASS_LIFT_SELECTOR = [
  '[data-glass-interactive="lift"]',
  ".dock-icon-pill",
  ".dock-project-trigger",
  ".dock-avatar-trigger",
  ".dock-ticket-pill",
  ".home-dump-send",
  ".home-dump-spotlight-chip",
  ".board-utility-button",
  ".lane-add-ticket",
  ".primary-button",
  ".quiet-button",
  ".danger-button",
  ".stage-drop-pill",
  ".chat-starter-chip",
].join(", ");

const GLASS_SURFACE_SELECTOR = [
  '[data-glass-interactive="highlight"]',
  '[data-glass-interactive="sheen"]',
  ".top-dock-pill",
  ".ticket-card",
  ".epic-stack",
  ".home-brain-dump",
].join(", ");

function clamp(value: number, min: number, max: number): number {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

function softCurve(normalized: number): number {
  if (normalized === 0) return 0;
  return Math.sign(normalized) * Math.abs(normalized) ** 0.85;
}

export function computeGlassPointerState(
  rect: GlassRect,
  clientX: number,
  clientY: number,
  mode: GlassMotionMode,
  maxMagnetPx = DEFAULT_MAGNET_MAX_PX,
): GlassPointerState {
  if (rect.width <= 0 || rect.height <= 0) {
    return { px: 0, py: 0, mx: 0, my: 0 };
  }
  const px = clamp(clientX - rect.left, 0, rect.width);
  const py = clamp(clientY - rect.top, 0, rect.height);
  if (mode !== "lift" || maxMagnetPx <= 0) {
    return { px, py, mx: 0, my: 0 };
  }
  const halfW = rect.width / 2;
  const halfH = rect.height / 2;
  const nx = clamp((clientX - (rect.left + halfW)) / halfW, -1, 1);
  const ny = clamp((clientY - (rect.top + halfH)) / halfH, -1, 1);
  // Wide pills get slightly calmer horizontal travel than compact circular controls.
  const scaleX = rect.width > 120 ? 0.8 : 1;
  const scaleY = rect.height > 64 ? 0.7 : 0.85;
  const mx = Number((softCurve(nx) * maxMagnetPx * scaleX).toFixed(2));
  const my = Number((softCurve(ny) * maxMagnetPx * scaleY).toFixed(2));
  return { px, py, mx, my };
}

function isDisabledElement(element: HTMLElement): boolean {
  return (
    element.matches(":disabled") ||
    element.getAttribute("aria-disabled") === "true" ||
    element.dataset["dragging"] === "true"
  );
}

function applyPointerState(element: HTMLElement, state: GlassPointerState, isLift: boolean) {
  element.dataset["glassHover"] = "true";
  element.style.setProperty("--glass-px", `${state.px.toFixed(1)}px`);
  element.style.setProperty("--glass-py", `${state.py.toFixed(1)}px`);
  if (isLift) {
    element.style.setProperty("--glass-mx", `${state.mx}px`);
    element.style.setProperty("--glass-my", `${state.my}px`);
  }
}

function clearPointerState(element: HTMLElement) {
  delete element.dataset["glassHover"];
  element.style.removeProperty("--glass-mx");
  element.style.removeProperty("--glass-my");
}

const installedDocuments = new WeakSet<Document>();

function shouldSkipGlassMotion(
  event: PointerEvent,
  reducedMotionQuery: MediaQueryList | undefined,
  finePointerQuery: MediaQueryList | undefined,
): boolean {
  return (
    event.pointerType === "touch" ||
    Boolean(reducedMotionQuery?.matches) ||
    Boolean(finePointerQuery && !finePointerQuery.matches)
  );
}

function resolveInteractiveTarget(
  target: Element | null,
  selector: string,
  exclude?: HTMLElement | null,
): HTMLElement | null {
  const candidate = target?.closest<HTMLElement>(selector) ?? null;
  if (!candidate || candidate === exclude || isDisabledElement(candidate)) return null;
  return candidate;
}

function updateGlassPointer(element: HTMLElement | null, event: PointerEvent, isLift: boolean) {
  if (!element) return;
  const state = computeGlassPointerState(
    element.getBoundingClientRect(),
    event.clientX,
    event.clientY,
    isLift ? "lift" : "sheen",
  );
  applyPointerState(element, state, isLift);
}

/**
 * Installs a single passive, RAF-throttled Liquid Glass pointer-motion listener on `doc`.
 * Tracks pointer-local specular highlights (`--glass-px`, `--glass-py`) and gentle magnetic
 * attraction (`--glass-mx`, `--glass-my`) on standalone Liquid Glass controls while honoring
 * `prefers-reduced-motion: reduce` and coarse/touch pointers.
 */
export function installGlassMotion(doc: Document = document): () => void {
  if (typeof window === "undefined" || installedDocuments.has(doc)) {
    return () => {};
  }
  installedDocuments.add(doc);

  const reducedMotionQuery = window.matchMedia?.("(prefers-reduced-motion: reduce)");
  const finePointerQuery = window.matchMedia?.("(hover: hover) and (pointer: fine)");

  let activeLift: HTMLElement | null = null;
  let activeSurface: HTMLElement | null = null;
  let pendingEvent: PointerEvent | null = null;
  let rafID: number | undefined;

  const clearAll = () => {
    if (activeLift) {
      clearPointerState(activeLift);
      activeLift = null;
    }
    if (activeSurface) {
      clearPointerState(activeSurface);
      activeSurface = null;
    }
  };

  const flush = () => {
    rafID = undefined;
    const event = pendingEvent;
    pendingEvent = null;
    if (!event) return;

    if (shouldSkipGlassMotion(event, reducedMotionQuery, finePointerQuery)) {
      clearAll();
      return;
    }

    const target = event.target instanceof Element ? event.target : null;
    const nextLift = resolveInteractiveTarget(target, GLASS_LIFT_SELECTOR);
    const nextSurface = resolveInteractiveTarget(target, GLASS_SURFACE_SELECTOR, nextLift);

    if (activeLift && activeLift !== nextLift) clearPointerState(activeLift);
    if (activeSurface && activeSurface !== nextSurface) clearPointerState(activeSurface);

    activeLift = nextLift;
    activeSurface = nextSurface;

    updateGlassPointer(activeLift, event, true);
    updateGlassPointer(activeSurface, event, false);
  };

  const onPointerMove = (event: PointerEvent) => {
    if (event.pointerType === "touch") return;
    pendingEvent = event;
    if (rafID === undefined) {
      rafID = window.requestAnimationFrame(flush);
    }
  };

  const onReset = () => {
    pendingEvent = null;
    if (rafID !== undefined) {
      window.cancelAnimationFrame(rafID);
      rafID = undefined;
    }
    clearAll();
  };

  doc.addEventListener("pointermove", onPointerMove, { passive: true });
  doc.addEventListener("pointerleave", onReset, { passive: true });
  doc.addEventListener("pointercancel", onReset, { passive: true });
  window.addEventListener("blur", onReset, { passive: true });

  return () => {
    onReset();
    doc.removeEventListener("pointermove", onPointerMove);
    doc.removeEventListener("pointerleave", onReset);
    doc.removeEventListener("pointercancel", onReset);
    window.removeEventListener("blur", onReset);
    installedDocuments.delete(doc);
  };
}
