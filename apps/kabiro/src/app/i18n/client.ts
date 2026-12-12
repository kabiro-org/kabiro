import { resolveRichTemplate, resolveTemplate, translator } from "@solid-primitives/i18n";
import type { JSX } from "@solidjs/web";
import { createSignal, untrack } from "solid-js";
import { commonEn } from "./locales/en/common";
import { desktopEn } from "./locales/en/desktop";
import { enDictionary, type KabiroDictionary } from "./locales/en/index";
import { voiceEn } from "./locales/en/voice";
import type { LocalePreference, SupportedLocale } from "./types";

export type { LocalePreference, SupportedLocale };

const LOCALE_STORAGE_KEY = "kabiro:locale";

export type I18nNamespace = keyof KabiroDictionary;
export type LazyI18nNamespace = Exclude<I18nNamespace, "common" | "desktop" | "voice">;

const EAGER_NAMESPACES = ["common", "desktop", "voice"] as const satisfies readonly I18nNamespace[];
const ALL_NAMESPACES = [
  "common",
  "desktop",
  "voice",
  "tickets",
  "workspace",
  "knowledge",
  "settingsCore",
  "settingsOps",
] as const satisfies readonly I18nNamespace[];
const ALL_NAMESPACE_SET = new Set<string>(ALL_NAMESPACES);

type SectionKey<S extends keyof KabiroDictionary> =
  `${S & string}.${keyof KabiroDictionary[S] & string}`;

export type TranslationKey = {
  [S in keyof KabiroDictionary]: SectionKey<S>;
}[keyof KabiroDictionary];

export type TranslationParams = Record<string, string | number | boolean | null | undefined>;
export type RichTranslationParams = Record<string, string | number | JSX.Element>;

type FlatStringDict = Record<string, string>;
type NamespaceSection = Readonly<Record<string, string>>;

function flattenSection(ns: I18nNamespace, section: NamespaceSection): FlatStringDict {
  const out: FlatStringDict = {};
  for (const [key, value] of Object.entries(section)) {
    if (typeof value === "string") out[`${ns}.${key}`] = value;
  }
  return out;
}

function flattenSections(
  sections: Partial<Record<I18nNamespace, NamespaceSection>>,
): FlatStringDict {
  const out: FlatStringDict = {};
  for (const [ns, section] of Object.entries(sections)) {
    if (!section) continue;
    Object.assign(out, flattenSection(ns as I18nNamespace, section));
  }
  return out;
}

// Vite client builds statically replace `import.meta.env.SSR` with `false`, allowing
// Rolldown to tree-shake `enDictionary` and keep the initial client bundle to core
// namespaces (`common`, `desktop`, `voice`). Vite SSR (`true`) and Bun tests (`undefined`)
// keep all English namespaces synchronously available.
const EAGER_ALL_EN = import.meta.env.SSR !== false;

const NAMESPACE_LOADERS: Readonly<
  Record<SupportedLocale, Readonly<Record<I18nNamespace, () => Promise<NamespaceSection>>>>
> = {
  en: {
    common: () => Promise.resolve(commonEn),
    desktop: () => Promise.resolve(desktopEn),
    voice: () => Promise.resolve(voiceEn),
    tickets: () => import("./locales/en/tickets").then((mod) => mod.ticketsEn),
    workspace: () => import("./locales/en/workspace").then((mod) => mod.workspaceEn),
    knowledge: () => import("./locales/en/knowledge").then((mod) => mod.knowledgeEn),
    settingsCore: () => import("./locales/en/settingsCore").then((mod) => mod.settingsCoreEn),
    settingsOps: () => import("./locales/en/settingsOps").then((mod) => mod.settingsOpsEn),
  },
  de: {
    common: () => import("./locales/de/common").then((mod) => mod.commonDe),
    desktop: () => import("./locales/de/desktop").then((mod) => mod.desktopDe),
    voice: () => import("./locales/de/voice").then((mod) => mod.voiceDe),
    tickets: () => import("./locales/de/tickets").then((mod) => mod.ticketsDe),
    workspace: () => import("./locales/de/workspace").then((mod) => mod.workspaceDe),
    knowledge: () => import("./locales/de/knowledge").then((mod) => mod.knowledgeDe),
    settingsCore: () => import("./locales/de/settingsCore").then((mod) => mod.settingsCoreDe),
    settingsOps: () => import("./locales/de/settingsOps").then((mod) => mod.settingsOpsDe),
  },
};

function buildInitialEnState(): {
  flat: FlatStringDict;
  namespaces: Set<I18nNamespace>;
} {
  if (EAGER_ALL_EN) {
    return {
      flat: flattenSections(enDictionary as unknown as Record<I18nNamespace, NamespaceSection>),
      namespaces: new Set<I18nNamespace>(ALL_NAMESPACES),
    };
  }
  return {
    flat: flattenSections({ common: commonEn, desktop: desktopEn, voice: voiceEn }),
    namespaces: new Set<I18nNamespace>(EAGER_NAMESPACES),
  };
}

const initialEn = buildInitialEnState();

const loadedDictionaries: Record<SupportedLocale, FlatStringDict> = {
  en: initialEn.flat,
  de: {},
};
const loadedNamespaces: Record<SupportedLocale, Set<I18nNamespace>> = {
  en: initialEn.namespaces,
  de: new Set<I18nNamespace>(),
};
const activeNamespaces = new Set<I18nNamespace>(EAGER_NAMESPACES);
const pendingNamespaceLoads: Record<SupportedLocale, Map<I18nNamespace, Promise<void>>> = {
  en: new Map(),
  de: new Map(),
};

function isSupportedLocale(value: unknown): value is SupportedLocale {
  return value === "en" || value === "de";
}

export function isLocalePreference(value: unknown): value is LocalePreference {
  return value === "system" || isSupportedLocale(value);
}

export function normalizeLocaleTag(tag: string | undefined | null): SupportedLocale {
  const base = (tag ?? "").trim().toLowerCase().split(/[-_]/)[0];
  return base === "de" ? "de" : "en";
}

function readSystemLocale(): SupportedLocale {
  if (typeof navigator === "undefined") return "en";
  const candidates =
    Array.isArray(navigator.languages) && navigator.languages.length > 0
      ? navigator.languages
      : [navigator.language];
  for (const candidate of candidates) {
    const base = (candidate ?? "").trim().toLowerCase().split(/[-_]/)[0];
    if (base === "de") return "de";
    if (base === "en") return "en";
  }
  return "en";
}

export function resolveLocalePreference(
  preference: LocalePreference,
  systemLocale: SupportedLocale,
): SupportedLocale {
  return preference === "system" ? systemLocale : preference;
}

function readStoredLocalePreference(
  storage: Pick<Storage, "getItem"> | undefined = typeof window !== "undefined"
    ? window.localStorage
    : undefined,
): LocalePreference {
  if (!storage) return "system";
  try {
    const raw = storage.getItem(LOCALE_STORAGE_KEY);
    return isLocalePreference(raw) ? raw : "system";
  } catch {
    return "system";
  }
}

function writeStoredLocalePreference(
  preference: LocalePreference,
  storage: Pick<Storage, "setItem" | "removeItem"> | undefined = typeof window !== "undefined"
    ? window.localStorage
    : undefined,
): void {
  if (!storage) return;
  try {
    if (preference === "system") storage.removeItem(LOCALE_STORAGE_KEY);
    else storage.setItem(LOCALE_STORAGE_KEY, preference);
  } catch {
    /* Ignore storage quota or private browsing failures. */
  }
}

function applyLocaleToDocument(
  resolved: SupportedLocale,
  preference: LocalePreference,
  doc: Document | undefined = typeof document !== "undefined" ? document : undefined,
): void {
  if (!doc) return;
  doc.documentElement.lang = resolved;
  doc.documentElement.dataset["locale"] = resolved;
  doc.documentElement.dataset["localePreference"] = preference;
}

const initialPreference: LocalePreference = readStoredLocalePreference();
const initialSystemLocale: SupportedLocale = readSystemLocale();
const initialResolved: SupportedLocale = resolveLocalePreference(
  initialPreference,
  initialSystemLocale,
);

const [localePreferenceSignal, setLocalePreferenceSignal] =
  createSignal<LocalePreference>(initialPreference);
const [systemLocaleSignal, setSystemLocaleSignal] =
  createSignal<SupportedLocale>(initialSystemLocale);
const [activeDictionarySignal, setActiveDictionarySignal] = createSignal<FlatStringDict>(
  loadedDictionaries.en,
);

function loadNamespaceForLocale(locale: SupportedLocale, ns: I18nNamespace): Promise<void> {
  if (loadedNamespaces[locale].has(ns)) return Promise.resolve();
  const existing = pendingNamespaceLoads[locale].get(ns);
  if (existing) return existing;
  const load = NAMESPACE_LOADERS[locale]
    [ns]()
    .then((section) => {
      loadedDictionaries[locale] = {
        ...loadedDictionaries[locale],
        ...flattenSection(ns, section),
      };
      loadedNamespaces[locale].add(ns);
      pendingNamespaceLoads[locale].delete(ns);
    })
    .catch((cause) => {
      pendingNamespaceLoads[locale].delete(ns);
      throw cause;
    });
  pendingNamespaceLoads[locale].set(ns, load);
  return load;
}

function hasAllNamespaces(locale: SupportedLocale, namespaces: Iterable<I18nNamespace>): boolean {
  const loaded = loadedNamespaces[locale];
  for (const ns of namespaces) {
    if (!loaded.has(ns)) return false;
  }
  return true;
}

async function ensureNamespacesForLocale(
  locale: SupportedLocale,
  namespaces: Iterable<I18nNamespace>,
): Promise<FlatStringDict> {
  const missing: I18nNamespace[] = [];
  for (const ns of namespaces) {
    if (!loadedNamespaces[locale].has(ns)) missing.push(ns);
  }
  if (missing.length > 0) {
    await Promise.all(missing.map((ns) => loadNamespaceForLocale(locale, ns)));
  }
  return loadedDictionaries[locale];
}

function publishActiveDictionaryIfCurrent(locale: SupportedLocale): void {
  if (resolvedLocale() === locale) {
    setActiveDictionarySignal(loadedDictionaries[locale]);
  }
}

export async function loadLocaleDictionary(locale: SupportedLocale): Promise<FlatStringDict> {
  return ensureNamespacesForLocale(locale, activeNamespaces);
}

/**
 * Ensures the given i18n namespaces are loaded for the active locale and marks them
 * active so subsequent `en ↔ de` switches reload them automatically without flashing keys.
 */
export async function ensureI18nNamespaces(...namespaces: readonly I18nNamespace[]): Promise<void> {
  for (const ns of namespaces) activeNamespaces.add(ns);
  const requested = [...EAGER_NAMESPACES, ...namespaces];
  const target = resolvedLocale();
  await ensureNamespacesForLocale(target, requested);
  const current = resolvedLocale();
  if (current !== target) {
    await ensureNamespacesForLocale(current, activeNamespaces);
  }
  publishActiveDictionaryIfCurrent(current);
}

export function isI18nNamespaceLoaded(locale: SupportedLocale, namespace: I18nNamespace): boolean {
  return loadedNamespaces[locale].has(namespace);
}

export function resetI18nCacheForTest(mode: "core" | "full" = "core"): void {
  const nextEn =
    mode === "full"
      ? buildInitialEnState()
      : {
          flat: flattenSections({ common: commonEn, desktop: desktopEn, voice: voiceEn }),
          namespaces: new Set<I18nNamespace>(EAGER_NAMESPACES),
        };
  loadedDictionaries.en = nextEn.flat;
  loadedDictionaries.de = {};
  loadedNamespaces.en = nextEn.namespaces;
  loadedNamespaces.de = new Set<I18nNamespace>();
  pendingNamespaceLoads.en.clear();
  pendingNamespaceLoads.de.clear();
  activeNamespaces.clear();
  for (const ns of EAGER_NAMESPACES) activeNamespaces.add(ns);
  setLocalePreferenceSignal("en");
  setActiveDictionarySignal(loadedDictionaries.en);
}

let languageListenerBound = false;

function syncDictionaryFor(resolved: SupportedLocale): Promise<void> {
  if (hasAllNamespaces(resolved, activeNamespaces)) {
    setActiveDictionarySignal(loadedDictionaries[resolved]);
    return Promise.resolve();
  }
  return ensureNamespacesForLocale(resolved, activeNamespaces).then((dict) => {
    if (resolvedLocale() === resolved) {
      setActiveDictionarySignal(dict);
    }
  });
}

function ensureSystemLocaleListener() {
  if (languageListenerBound || typeof window === "undefined") return;
  languageListenerBound = true;
  const currentSystem = readSystemLocale();
  setSystemLocaleSignal(currentSystem);
  const currentResolved = resolveLocalePreference(localePreferenceSignal(), currentSystem);
  applyLocaleToDocument(currentResolved, localePreferenceSignal());
  void syncDictionaryFor(currentResolved);
  window.addEventListener("languagechange", () => {
    const nextSystem = readSystemLocale();
    setSystemLocaleSignal(nextSystem);
    const pref = localePreferenceSignal();
    const nextResolved = resolveLocalePreference(pref, nextSystem);
    applyLocaleToDocument(nextResolved, pref);
    void syncDictionaryFor(nextResolved);
  });
}

if (typeof window !== "undefined") {
  ensureSystemLocaleListener();
} else if (initialResolved !== "en") {
  void syncDictionaryFor(initialResolved);
}

export function localePreference(): LocalePreference {
  ensureSystemLocaleListener();
  return localePreferenceSignal();
}

export function resolvedLocale(): SupportedLocale {
  ensureSystemLocaleListener();
  return resolveLocalePreference(localePreferenceSignal(), systemLocaleSignal());
}

export function setLocalePreference(preference: LocalePreference): Promise<void> {
  ensureSystemLocaleListener();
  setLocalePreferenceSignal(preference);
  writeStoredLocalePreference(preference);
  const nextResolved = resolveLocalePreference(preference, systemLocaleSignal());
  applyLocaleToDocument(nextResolved, preference);
  return syncDictionaryFor(nextResolved);
}

function namespaceOf(key: string): I18nNamespace | undefined {
  const dot = key.indexOf(".");
  if (dot <= 0) return undefined;
  const candidate = key.slice(0, dot);
  return ALL_NAMESPACE_SET.has(candidate) ? (candidate as I18nNamespace) : undefined;
}

function triggerLazyNamespaceIfMissing(key: TranslationKey): void {
  const ns = namespaceOf(key);
  if (!ns) return;
  const locale = resolvedLocale();
  if (loadedNamespaces[locale].has(ns)) return;
  void ensureI18nNamespaces(ns).catch(() => {
    /* Network errors stay retryable on subsequent reads or explicit loads. */
  });
}

const rawTranslator = translator(
  () => activeDictionarySignal(),
  resolveTemplate,
  (path, ...args) => {
    const fallback = loadedDictionaries.en[path];
    if (fallback === undefined) return path;
    const params = args[0] as Record<string, unknown> | undefined;
    return params ? resolveTemplate(fallback, params) : fallback;
  },
);

const rawRichTranslator = translator(
  () => activeDictionarySignal(),
  resolveRichTemplate,
  (path, ...args) => {
    const fallback = loadedDictionaries.en[path];
    if (fallback === undefined) return path;
    const params = args[0] as Record<string, unknown> | undefined;
    return params ? resolveRichTemplate(fallback, params) : fallback;
  },
);

export function t(key: TranslationKey, params?: TranslationParams): string {
  const active = activeDictionarySignal();
  if (active[key] === undefined) {
    untrack(() => triggerLazyNamespaceIfMissing(key));
  }
  const resolved = params ? rawTranslator(key, params) : rawTranslator(key);
  return typeof resolved === "string" ? resolved : (loadedDictionaries.en[key] ?? key);
}

export function tRich(key: TranslationKey, params: RichTranslationParams): string | JSX.Element {
  const active = activeDictionarySignal();
  if (active[key] === undefined) {
    untrack(() => triggerLazyNamespaceIfMissing(key));
  }
  return rawRichTranslator(key, params) ?? loadedDictionaries.en[key] ?? key;
}

/**
 * Intl.PluralRules helper bound reactively to the active locale.
 */
export function formatPlural(
  count: number,
  forms: {
    readonly one: TranslationKey;
    readonly other: TranslationKey;
    readonly zero?: TranslationKey;
  },
  params?: TranslationParams,
): string {
  if (count === 0 && forms.zero) {
    return t(forms.zero, { count, ...params });
  }
  const category = new Intl.PluralRules(resolvedLocale()).select(count);
  const key = category === "one" ? forms.one : forms.other;
  return t(key, { count, ...params });
}

export function formatDate(
  value: string | number | Date,
  options?: Intl.DateTimeFormatOptions,
): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat(resolvedLocale(), options).format(date);
}

export function formatTime(
  value: string | number | Date,
  options: Intl.DateTimeFormatOptions = { hour: "2-digit", minute: "2-digit" },
): string {
  return formatDate(value, options);
}

export function formatDateTime(
  value: string | number | Date,
  options: Intl.DateTimeFormatOptions = {
    dateStyle: "medium",
    timeStyle: "short",
  },
): string {
  return formatDate(value, options);
}

export function formatNumber(value: number, options?: Intl.NumberFormatOptions): string {
  return new Intl.NumberFormat(resolvedLocale(), options).format(value);
}

export function formatCurrency(
  value: number,
  currency = "USD",
  options?: Intl.NumberFormatOptions,
): string {
  return new Intl.NumberFormat(resolvedLocale(), {
    style: "currency",
    currency,
    ...options,
  }).format(value);
}

const VOICE_ERROR_CODE_TO_KEY: Readonly<Record<string, TranslationKey>> = {
  "voice.not_configured": "voice.errNotConfigured",
  "voice.clip_too_large": "voice.errClipTooLarge",
  "voice.invalid_audio": "voice.errInvalidAudio",
  "voice.queue_timeout": "voice.errQueueTimeout",
  "voice.queue_full": "voice.errQueueFull",
  "voice.service_unreachable": "voice.errServiceUnreachable",
  "voice.stream_busy": "voice.errStreamBusy",
  "voice.stream_timeout": "voice.errStreamTimeout",
  "voice.stream_disconnected": "voice.errStreamDisconnected",
};

export function translateErrorCode(code: string | undefined, fallbackMessage?: string): string {
  if (code) {
    const mapped = VOICE_ERROR_CODE_TO_KEY[code];
    if (mapped) return t(mapped);
  }
  return fallbackMessage || t("common.unexpectedError");
}

/**
 * Inline pre-paint snippet for the SSR shell `<head>` so reloads set `<html lang>`
 * from frame 0 without flashing the wrong document language attribute.
 */
export const PREPAINT_LOCALE_SCRIPT = `(function(){try{var p=localStorage.getItem(${JSON.stringify(LOCALE_STORAGE_KEY)});if(p!=="en"&&p!=="de")p="system";var l=p;if(l==="system"){var langs=(navigator.languages&&navigator.languages.length)?navigator.languages:[navigator.language||"en"];l="en";for(var i=0;i<langs.length;i++){var b=String(langs[i]||"").toLowerCase().split(/[-_]/)[0];if(b==="de"){l="de";break;}if(b==="en"){l="en";break;}}}document.documentElement.lang=l;document.documentElement.dataset.locale=l;document.documentElement.dataset.localePreference=p;}catch(e){}})();`;
