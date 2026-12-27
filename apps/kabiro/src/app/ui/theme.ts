import { createRoot, createSignal, runWithOwner, untrack } from "solid-js";
import { type DesktopBackgroundKey, isDesktopBackgroundKey } from "#domain/interface";

export function readCachedDesktopBackground(projectID?: string): DesktopBackgroundKey | undefined {
  try {
    const value = globalThis.localStorage?.getItem(
      projectID ? `kabiro:bg:project:${projectID}` : "kabiro:bg:last",
    );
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

export function readStoredThemePreference(
  storage: Pick<Storage, "getItem"> | undefined = globalThis.localStorage,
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
  storage: Pick<Storage, "setItem" | "removeItem"> | undefined = globalThis.localStorage,
): void {
  try {
    if (preference === "system") storage?.removeItem(THEME_STORAGE_KEY);
    else storage?.setItem(THEME_STORAGE_KEY, preference);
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
  sync(query.matches);
  return () => query.removeEventListener("change", onChange);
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
