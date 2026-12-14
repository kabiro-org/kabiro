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
  ...EAGER_NAMESPACES,
  "tickets",
  "workspace",
  "knowledge",
  "settingsCore",
  "settingsOps",
] as const satisfies readonly I18nNamespace[];
const ALL_NAMESPACE_SET = new Set<string>(ALL_NAMESPACES);

export type TranslationKey = {
  [S in keyof KabiroDictionary]: `${S & string}.${keyof KabiroDictionary[S] & string}`;
}[keyof KabiroDictionary];
export type TranslationParams = Record<string, string | number | boolean | null | undefined>;
export type RichTranslationParams = Record<string, string | number | JSX.Element>;

type FlatStringDict = Record<string, string>;
type NamespaceSection = Readonly<Record<string, string>>;

function flattenSections(
  sections: Partial<Record<I18nNamespace, NamespaceSection>>,
): FlatStringDict {
  const out: FlatStringDict = {};
  for (const [ns, section] of Object.entries(sections)) {
    if (!section) continue;
    for (const [key, value] of Object.entries(section)) {
      if (typeof value === "string") out[`${ns}.${key}`] = value;
    }
  }
  return out;
}

const NAMESPACE_LOADERS: Readonly<
  Record<SupportedLocale, Readonly<Record<I18nNamespace, () => Promise<NamespaceSection>>>>
> = {
  en: {
    common: () => Promise.resolve(commonEn),
    desktop: () => Promise.resolve(desktopEn),
    voice: () => Promise.resolve(voiceEn),
    tickets: () => import("./locales/en/tickets").then((m) => m.ticketsEn),
    workspace: () => import("./locales/en/workspace").then((m) => m.workspaceEn),
    knowledge: () => import("./locales/en/knowledge").then((m) => m.knowledgeEn),
    settingsCore: () => import("./locales/en/settingsCore").then((m) => m.settingsCoreEn),
    settingsOps: () => import("./locales/en/settingsOps").then((m) => m.settingsOpsEn),
  },
  de: {
    common: () => import("./locales/de/common").then((m) => m.commonDe),
    desktop: () => import("./locales/de/desktop").then((m) => m.desktopDe),
    voice: () => import("./locales/de/voice").then((m) => m.voiceDe),
    tickets: () => import("./locales/de/tickets").then((m) => m.ticketsDe),
    workspace: () => import("./locales/de/workspace").then((m) => m.workspaceDe),
    knowledge: () => import("./locales/de/knowledge").then((m) => m.knowledgeDe),
    settingsCore: () => import("./locales/de/settingsCore").then((m) => m.settingsCoreDe),
    settingsOps: () => import("./locales/de/settingsOps").then((m) => m.settingsOpsDe),
  },
};

const createCoreEnState = () => ({
  flat: flattenSections({ common: commonEn, desktop: desktopEn, voice: voiceEn }),
  namespaces: new Set<I18nNamespace>(EAGER_NAMESPACES),
});

// Guard `enDictionary` directly with `import.meta.env.SSR !== false` (no boolean helper
// indirection) so Vite client builds replace `import.meta.env.SSR` with `false` and Rolldown
// dead-code-eliminates all 5 lazy English namespaces from `__root__`.
let initialEn = createCoreEnState();
if (import.meta.env.SSR !== false) {
  initialEn = {
    flat: flattenSections(enDictionary as unknown as Record<I18nNamespace, NamespaceSection>),
    namespaces: new Set<I18nNamespace>(ALL_NAMESPACES),
  };
}
const loadedDictionaries: Record<SupportedLocale, FlatStringDict> = { en: initialEn.flat, de: {} };
const loadedNamespaces: Record<SupportedLocale, Set<I18nNamespace>> = {
  en: initialEn.namespaces,
  de: new Set<I18nNamespace>(),
};
const activeNamespaces = new Set<I18nNamespace>(EAGER_NAMESPACES);
const pendingNamespaceLoads: Record<SupportedLocale, Map<I18nNamespace, Promise<void>>> = {
  en: new Map(),
  de: new Map(),
};

export const isLocalePreference = (value: unknown): value is LocalePreference =>
  value === "system" || value === "en" || value === "de";

export const normalizeLocaleTag = (tag: string | undefined | null): SupportedLocale =>
  (tag ?? "").trim().toLowerCase().split(/[-_]/)[0] === "de" ? "de" : "en";

function readSystemLocale(): SupportedLocale {
  if (typeof navigator === "undefined") return "en";
  const candidates =
    Array.isArray(navigator.languages) && navigator.languages.length > 0
      ? navigator.languages
      : [navigator.language];
  for (const candidate of candidates) {
    const base = (candidate ?? "").trim().toLowerCase().split(/[-_]/)[0];
    if (base === "de" || base === "en") return base;
  }
  return "en";
}

export const resolveLocalePreference = (
  preference: LocalePreference,
  systemLocale: SupportedLocale,
): SupportedLocale => (preference === "system" ? systemLocale : preference);

function readStoredLocalePreference(): LocalePreference {
  if (typeof window === "undefined") return "system";
  try {
    const raw = window.localStorage.getItem(LOCALE_STORAGE_KEY);
    return isLocalePreference(raw) ? raw : "system";
  } catch {
    return "system";
  }
}

function writeStoredLocalePreference(preference: LocalePreference): void {
  if (typeof window === "undefined") return;
  try {
    if (preference === "system") window.localStorage.removeItem(LOCALE_STORAGE_KEY);
    else window.localStorage.setItem(LOCALE_STORAGE_KEY, preference);
  } catch {
    /* Ignore storage quota or private browsing failures. */
  }
}

function applyLocaleToDocument(resolved: SupportedLocale, preference: LocalePreference): void {
  if (typeof document === "undefined") return;
  document.documentElement.lang = resolved;
  document.documentElement.dataset["locale"] = resolved;
  document.documentElement.dataset["localePreference"] = preference;
}

const initialPreference = readStoredLocalePreference();
const initialSystemLocale = readSystemLocale();
const initialResolved = resolveLocalePreference(initialPreference, initialSystemLocale);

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
        ...flattenSections({ [ns]: section }),
      };
      loadedNamespaces[locale].add(ns);
    })
    .finally(() => {
      pendingNamespaceLoads[locale].delete(ns);
    });
  pendingNamespaceLoads[locale].set(ns, load);
  return load;
}

async function ensureNamespacesForLocale(
  locale: SupportedLocale,
  namespaces: Iterable<I18nNamespace>,
): Promise<FlatStringDict> {
  const missing = [...namespaces].filter((ns) => !loadedNamespaces[locale].has(ns));
  if (missing.length > 0) {
    await Promise.all(missing.map((ns) => loadNamespaceForLocale(locale, ns)));
  }
  return loadedDictionaries[locale];
}

export const loadLocaleDictionary = (locale: SupportedLocale): Promise<FlatStringDict> =>
  ensureNamespacesForLocale(locale, activeNamespaces);

export async function ensureI18nNamespaces(...namespaces: readonly I18nNamespace[]): Promise<void> {
  for (const ns of namespaces) activeNamespaces.add(ns);
  const target = resolvedLocale();
  await ensureNamespacesForLocale(target, [...EAGER_NAMESPACES, ...namespaces]);
  const current = resolvedLocale();
  if (current !== target) await ensureNamespacesForLocale(current, activeNamespaces);
  if (resolvedLocale() === current) setActiveDictionarySignal(loadedDictionaries[current]);
}

export const isI18nNamespaceLoaded = (locale: SupportedLocale, namespace: I18nNamespace): boolean =>
  loadedNamespaces[locale].has(namespace);

export function resetI18nCacheForTest(mode: "core" | "full" = "core"): void {
  let nextEn = createCoreEnState();
  if (import.meta.env.SSR !== false && mode === "full") {
    nextEn = {
      flat: flattenSections(enDictionary as unknown as Record<I18nNamespace, NamespaceSection>),
      namespaces: new Set<I18nNamespace>(ALL_NAMESPACES),
    };
  }
  loadedDictionaries.en = nextEn.flat;
  loadedDictionaries.de = {};
  loadedNamespaces.en = nextEn.namespaces;
  loadedNamespaces.de = new Set();
  pendingNamespaceLoads.en.clear();
  pendingNamespaceLoads.de.clear();
  activeNamespaces.clear();
  for (const ns of EAGER_NAMESPACES) activeNamespaces.add(ns);
  setLocalePreferenceSignal("en");
  setActiveDictionarySignal(loadedDictionaries.en);
}

let languageListenerBound = false;

function syncDictionaryFor(resolved: SupportedLocale): Promise<void> {
  if ([...activeNamespaces].every((ns) => loadedNamespaces[resolved].has(ns))) {
    setActiveDictionarySignal(loadedDictionaries[resolved]);
    return Promise.resolve();
  }
  return ensureNamespacesForLocale(resolved, activeNamespaces).then((dict) => {
    if (resolvedLocale() === resolved) setActiveDictionarySignal(dict);
  });
}

function ensureSystemLocaleListener() {
  if (languageListenerBound || typeof window === "undefined") return;
  languageListenerBound = true;
  const syncSystem = () => {
    const nextSystem = readSystemLocale();
    setSystemLocaleSignal(nextSystem);
    const pref = localePreferenceSignal();
    const nextResolved = resolveLocalePreference(pref, nextSystem);
    applyLocaleToDocument(nextResolved, pref);
    void syncDictionaryFor(nextResolved);
  };
  syncSystem();
  window.addEventListener("languagechange", syncSystem);
}

if (typeof window !== "undefined") ensureSystemLocaleListener();
else if (initialResolved !== "en") void syncDictionaryFor(initialResolved);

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

function ensureKeyNamespaceLoaded(key: TranslationKey): void {
  if (activeDictionarySignal()[key] !== undefined) return;
  untrack(() => {
    const dot = key.indexOf(".");
    const candidate = dot > 0 ? key.slice(0, dot) : "";
    if (!ALL_NAMESPACE_SET.has(candidate)) return;
    const ns = candidate as I18nNamespace;
    if (loadedNamespaces[resolvedLocale()].has(ns)) return;
    void ensureI18nNamespaces(ns).catch(() => {
      /* Network errors stay retryable on subsequent reads or explicit loads. */
    });
  });
}

function createFallbackTranslator<
  TResolver extends typeof resolveTemplate | typeof resolveRichTemplate,
>(resolve: TResolver) {
  return translator(
    () => activeDictionarySignal(),
    resolve,
    (path, ...args) => {
      const fallback = loadedDictionaries.en[path];
      if (fallback === undefined) return path;
      const params = args[0] as Record<string, unknown> | undefined;
      return params ? resolve(fallback, params as never) : fallback;
    },
  );
}

const rawTranslator = createFallbackTranslator(resolveTemplate);
const rawRichTranslator = createFallbackTranslator(resolveRichTemplate);

export function t(key: TranslationKey, params?: TranslationParams): string {
  ensureKeyNamespaceLoaded(key);
  const resolved = params ? rawTranslator(key, params) : rawTranslator(key);
  return typeof resolved === "string" ? resolved : (loadedDictionaries.en[key] ?? key);
}

export function tRich(key: TranslationKey, params: RichTranslationParams): string | JSX.Element {
  ensureKeyNamespaceLoaded(key);
  return rawRichTranslator(key, params) ?? loadedDictionaries.en[key] ?? key;
}

const MAX_INTL_CACHE = 64;
const pluralRulesCache = new Map<string, Intl.PluralRules>();
const dateTimeFormatCache = new Map<string, Intl.DateTimeFormat>();
const numberFormatCache = new Map<string, Intl.NumberFormat>();
const DEFAULT_TIME_OPTIONS: Intl.DateTimeFormatOptions = { hour: "2-digit", minute: "2-digit" };
const DEFAULT_DATE_TIME_OPTIONS: Intl.DateTimeFormatOptions = {
  dateStyle: "medium",
  timeStyle: "short",
};

function intlOptionsKey(options?: object): string {
  if (!options) return "";
  const entries = Object.entries(options)
    .filter(([, value]) => value !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return entries.length ? JSON.stringify(entries) : "";
}

function cachedIntl<T>(cache: Map<string, T>, key: string, create: () => T): T {
  const existing = cache.get(key);
  if (existing !== undefined) return existing;
  const created = create();
  if (cache.size >= MAX_INTL_CACHE) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, created);
  return created;
}

const getPluralRules = (locale: SupportedLocale) =>
  cachedIntl(pluralRulesCache, locale, () => new Intl.PluralRules(locale));

const getDateTimeFormat = (locale: SupportedLocale, options?: Intl.DateTimeFormatOptions) =>
  cachedIntl(
    dateTimeFormatCache,
    `${locale}:${intlOptionsKey(options)}`,
    () => new Intl.DateTimeFormat(locale, options),
  );

const getNumberFormat = (locale: SupportedLocale, options?: Intl.NumberFormatOptions) =>
  cachedIntl(
    numberFormatCache,
    `${locale}:${intlOptionsKey(options)}`,
    () => new Intl.NumberFormat(locale, options),
  );

export function formatPlural(
  count: number,
  forms: {
    readonly one: TranslationKey;
    readonly other: TranslationKey;
    readonly zero?: TranslationKey;
  },
  params?: TranslationParams,
): string {
  const key =
    count === 0 && forms.zero
      ? forms.zero
      : getPluralRules(resolvedLocale()).select(count) === "one"
        ? forms.one
        : forms.other;
  return t(key, { count, ...params });
}

export function formatDate(
  value: string | number | Date,
  options?: Intl.DateTimeFormatOptions,
): string {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime())
    ? ""
    : getDateTimeFormat(resolvedLocale(), options).format(date);
}

export const formatTime = (
  value: string | number | Date,
  options: Intl.DateTimeFormatOptions = DEFAULT_TIME_OPTIONS,
) => formatDate(value, options);

export const formatDateTime = (
  value: string | number | Date,
  options: Intl.DateTimeFormatOptions = DEFAULT_DATE_TIME_OPTIONS,
) => formatDate(value, options);

export const formatNumber = (value: number, options?: Intl.NumberFormatOptions) =>
  getNumberFormat(resolvedLocale(), options).format(value);

export const formatCurrency = (
  value: number,
  currency = "USD",
  options?: Intl.NumberFormatOptions,
) => getNumberFormat(resolvedLocale(), { style: "currency", currency, ...options }).format(value);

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

export const translateErrorCode = (code: string | undefined, fallbackMessage?: string): string => {
  const mapped = code ? VOICE_ERROR_CODE_TO_KEY[code] : undefined;
  return mapped ? t(mapped) : fallbackMessage || t("common.unexpectedError");
};

/** Inline pre-paint snippet for the SSR shell `<head>` so reloads set `<html lang>` from frame 0. */
export const PREPAINT_LOCALE_SCRIPT = `(function(){try{var p=localStorage.getItem(${JSON.stringify(LOCALE_STORAGE_KEY)});if(p!=="en"&&p!=="de")p="system";var l=p;if(l==="system"){var langs=(navigator.languages&&navigator.languages.length)?navigator.languages:[navigator.language||"en"];l="en";for(var i=0;i<langs.length;i++){var b=String(langs[i]||"").toLowerCase().split(/[-_]/)[0];if(b==="de"){l="de";break;}if(b==="en"){l="en";break;}}}document.documentElement.lang=l;document.documentElement.dataset.locale=l;document.documentElement.dataset.localePreference=p;}catch(e){}})();`;
