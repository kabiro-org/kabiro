import { resolveRichTemplate, resolveTemplate, translator } from "@solid-primitives/i18n";
import type { JSX } from "@solidjs/web";
import { createSignal } from "solid-js";
import { enDictionary, type KabiroDictionary } from "./locales/en/index";
import type { LocalePreference, SupportedLocale } from "./types";

export type { LocalePreference, SupportedLocale };

const LOCALE_STORAGE_KEY = "kabiro:locale";

export type TranslationKey = {
  [S in keyof KabiroDictionary]: `${S & string}.${keyof KabiroDictionary[S] & string}`;
}[keyof KabiroDictionary];
export type TranslationParams = Record<string, string | number | boolean | null | undefined>;
export type RichTranslationParams = Record<string, string | number | JSX.Element>;

type FlatStringDict = Record<string, string>;

function flattenDictionary(dict: Record<string, Readonly<Record<string, string>>>): FlatStringDict {
  const out: FlatStringDict = {};
  for (const [ns, section] of Object.entries(dict)) {
    for (const [key, value] of Object.entries(section)) {
      if (typeof value === "string") out[`${ns}.${key}`] = value;
    }
  }
  return out;
}

const enFlat = flattenDictionary(enDictionary);
let deFlat: FlatStringDict | undefined;
let deLoading: Promise<FlatStringDict> | undefined;

export function loadLocaleDictionary(locale: SupportedLocale): Promise<FlatStringDict> {
  if (locale === "en") return Promise.resolve(enFlat);
  if (deFlat) return Promise.resolve(deFlat);
  if (!deLoading) {
    deLoading = import("./locales/de/index")
      .then((m) => {
        deFlat = flattenDictionary(m.deDictionary);
        return deFlat;
      })
      .finally(() => {
        deLoading = undefined;
      });
  }
  return deLoading;
}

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
const [activeDictionarySignal, setActiveDictionarySignal] = createSignal<FlatStringDict>(enFlat);

let languageListenerBound = false;

function syncDictionaryFor(resolved: SupportedLocale): Promise<void> {
  if (resolved === "en") {
    setActiveDictionarySignal(enFlat);
    return Promise.resolve();
  }
  if (deFlat) {
    setActiveDictionarySignal(deFlat);
    return Promise.resolve();
  }
  return loadLocaleDictionary("de").then((dict) => {
    if (resolvedLocale() === "de") setActiveDictionarySignal(dict);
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
    void syncDictionaryFor(nextResolved).catch(() => {});
  };
  syncSystem();
  window.addEventListener("languagechange", syncSystem);
}

if (typeof window !== "undefined") ensureSystemLocaleListener();
else if (initialResolved !== "en") void syncDictionaryFor(initialResolved).catch(() => {});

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

function createFallbackTranslator<
  TResolver extends typeof resolveTemplate | typeof resolveRichTemplate,
>(resolve: TResolver) {
  return translator(
    () => activeDictionarySignal(),
    resolve,
    (path, ...args) => {
      const fallback = enFlat[path];
      if (fallback === undefined) return path;
      const params = args[0] as Record<string, unknown> | undefined;
      return params ? resolve(fallback, params as never) : fallback;
    },
  );
}

const rawTranslator = createFallbackTranslator(resolveTemplate);
const rawRichTranslator = createFallbackTranslator(resolveRichTemplate);

export function t(key: TranslationKey, params?: TranslationParams): string {
  const resolved = params ? rawTranslator(key, params) : rawTranslator(key);
  return typeof resolved === "string" ? resolved : (enFlat[key] ?? key);
}

export function tRich(key: TranslationKey, params: RichTranslationParams): string | JSX.Element {
  return rawRichTranslator(key, params) ?? enFlat[key] ?? key;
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
