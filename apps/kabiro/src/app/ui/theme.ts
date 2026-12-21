import { createRoot, createSignal, runWithOwner, untrack } from "solid-js";
import { type DesktopBackgroundKey, isDesktopBackgroundKey } from "#domain/interface";

export function readCachedDesktopBackground(projectID?: string): DesktopBackgroundKey | undefined {
  try {
    const key = projectID ? `kabiro:bg:project:${projectID}` : "kabiro:bg:last";
    const value = globalThis.localStorage?.getItem(key);
    if (value && isDesktopBackgroundKey(value)) return value;
  } catch {}
  return undefined;
}

export type ThemePreference = "system" | "light" | "dark";
type ResolvedTheme = "light" | "dark";

export const THEME_STORAGE_KEY = "kabiro:theme";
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
  } catch {}
}

const readSystemPrefersDark = () =>
  typeof window !== "undefined" &&
  typeof window.matchMedia === "function" &&
  window.matchMedia("(prefers-color-scheme: dark)").matches;

let themeSwitchFrame: number | undefined;
function applyThemeToDocument(
  resolved: ResolvedTheme,
  preference: ThemePreference,
  doc = typeof document !== "undefined" ? document : undefined,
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
      systemDark: createSignal<boolean>(readSystemPrefersDark()),
    })),
  ));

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

const GLASS_LIFT_SELECTOR =
  '.glass-lift, [data-glass-interactive="lift"], .primary-button, .quiet-button, .danger-button, .lane-add-ticket';
const GLASS_SHEEN_SELECTOR =
  '[data-glass-interactive="sheen"], .top-dock-pill, .ticket-card, .epic-stack, .home-brain-dump';
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const softCurve = (n: number) => (n === 0 ? 0 : Math.sign(n) * Math.abs(n) ** 0.85);
const isGlassDisabled = (el: HTMLElement) =>
  el.matches(":disabled") ||
  el.getAttribute("aria-disabled") === "true" ||
  el.dataset["dragging"] === "true";

function clearGlassVars(el: HTMLElement | null) {
  if (!el) return;
  delete el.dataset["glassHover"];
  for (const prop of ["--glass-mx", "--glass-my", "--glass-rx", "--glass-ry"])
    el.style.removeProperty(prop);
}

export function attachGlassMotionListener(
  doc = typeof document !== "undefined" ? document : undefined,
): () => void {
  if (typeof window === "undefined" || !doc) return () => {};
  const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)");
  const finePointer = window.matchMedia?.("(hover: hover) and (pointer: fine)");
  let [activeLift, activeSheen, pending, frameID]: [
    HTMLElement | null,
    HTMLElement | null,
    PointerEvent | null,
    number | undefined,
  ] = [null, null, null, undefined];

  const reset = () => {
    pending = null;
    if (frameID !== undefined) {
      window.cancelAnimationFrame(frameID);
      frameID = undefined;
    }
    clearGlassVars(activeLift);
    clearGlassVars(activeSheen);
    [activeLift, activeSheen] = [null, null];
  };

  const apply = (el: HTMLElement | null, event: PointerEvent, lift: boolean) => {
    if (!el) return;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return;
    el.dataset["glassHover"] = "true";
    el.style.setProperty("--glass-px", `${clamp(event.clientX - r.left, 0, r.width).toFixed(1)}px`);
    el.style.setProperty("--glass-py", `${clamp(event.clientY - r.top, 0, r.height).toFixed(1)}px`);
    if (!lift) return;
    const nx = clamp((event.clientX - (r.left + r.width / 2)) / (r.width / 2), -1, 1);
    const ny = clamp((event.clientY - (r.top + r.height / 2)) / (r.height / 2), -1, 1);
    const maxTilt = r.width > 140 ? 2.2 : 3.6;
    el.style.setProperty(
      "--glass-mx",
      `${Number((softCurve(nx) * 2 * (r.width > 120 ? 0.75 : 1)).toFixed(2))}px`,
    );
    el.style.setProperty(
      "--glass-my",
      `${Number((softCurve(ny) * 2 * (r.height > 64 ? 0.65 : 0.85)).toFixed(2))}px`,
    );
    el.style.setProperty("--glass-rx", `${Number((-softCurve(ny) * maxTilt).toFixed(2))}deg`);
    el.style.setProperty("--glass-ry", `${Number((softCurve(nx) * maxTilt).toFixed(2))}deg`);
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
    [activeLift, activeSheen] = [nextLift, nextSheen];
    apply(activeLift, event, true);
    apply(activeSheen, event, false);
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
  doc.addEventListener("pointerleave", reset, opts);
  doc.addEventListener("pointercancel", reset, opts);
  window.addEventListener("blur", reset, opts);
  return () => {
    reset();
    ac.abort();
  };
}
