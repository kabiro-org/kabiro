import { createSignal, untrack } from "solid-js";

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

function getThemeSignals(): ThemeSignals {
  themeSignals ??= {
    preference: createSignal<ThemePreference>(readStoredThemePreference()),
    systemDark: createSignal<boolean>(readSystemPrefersDark()),
  };
  return themeSignals;
}

export function attachSystemThemeListener(): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => {};
  const signals = getThemeSignals();
  const query = window.matchMedia("(prefers-color-scheme: dark)");
  signals.systemDark[1](query.matches);
  const sync = (matches: boolean) => {
    const pref = untrack(signals.preference[0]);
    applyThemeToDocument(resolveThemePreference(pref, matches), pref);
  };
  const onChange = (e: MediaQueryListEvent) => {
    signals.systemDark[1](e.matches);
    sync(e.matches);
  };
  query.addEventListener("change", onChange);
  sync(query.matches);
  return () => query.removeEventListener("change", onChange);
}

export function themePreference(): ThemePreference {
  if (typeof window === "undefined" && !themeSignals) return "system";
  return getThemeSignals().preference[0]();
}

export function resolvedTheme(): ResolvedTheme {
  if (typeof window === "undefined" && !themeSignals) return "light";
  const signals = getThemeSignals();
  return resolveThemePreference(signals.preference[0](), signals.systemDark[0]());
}

export function setThemePreference(preference: ThemePreference): void {
  const signals = getThemeSignals();
  signals.preference[1](preference);
  writeStoredThemePreference(preference);
  applyThemeToDocument(
    resolveThemePreference(preference, untrack(signals.systemDark[0])),
    preference,
  );
}

export const PREPAINT_THEME_SCRIPT = `(function(){try{var p=localStorage.getItem(${JSON.stringify(THEME_STORAGE_KEY)});if(p!=="light"&&p!=="dark")p="system";var d=p==="dark"||(p==="system"&&window.matchMedia&&window.matchMedia("(prefers-color-scheme: dark)").matches);var r=d?"dark":"light";document.documentElement.dataset.theme=r;document.documentElement.dataset.themePreference=p;var m=document.querySelector('meta[name="theme-color"]');if(m)m.content=d?${JSON.stringify(DARK_THEME_COLOR)}:${JSON.stringify(LIGHT_THEME_COLOR)};}catch(e){}})();`;
