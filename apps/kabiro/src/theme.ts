import { createSignal } from "solid-js";

export type ThemePreference = "system" | "light" | "dark";
export type ResolvedTheme = "light" | "dark";

export const THEME_STORAGE_KEY = "kabiro:theme";
export const LIGHT_THEME_COLOR = "#f7f5ef";
export const DARK_THEME_COLOR = "#131715";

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

export function readSystemPrefersDark(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-color-scheme: dark)").matches;
}

let themeSwitchFrame: number | undefined;

export function applyThemeToDocument(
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
