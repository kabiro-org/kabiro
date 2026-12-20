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

function applyThemeToDocument(
  resolved: ResolvedTheme,
  preference: ThemePreference,
  doc: Document | undefined = typeof document !== "undefined" ? document : undefined,
): void {
  if (!doc) return;
  const root = doc.documentElement;
  root.dataset["theme"] = resolved;
  root.dataset["themePreference"] = preference;
  const meta = doc.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (meta) meta.content = resolved === "dark" ? DARK_THEME_COLOR : LIGHT_THEME_COLOR;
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
