import {
  flatten,
  type RichTextTags,
  resolveRichTemplate,
  resolveTemplate,
  richText,
  translator,
} from "@solid-primitives/i18n";
import type { JSX } from "@solidjs/web";
import { createSignal } from "solid-js";
import { enDictionary, type FactoryDictionary } from "./locales/en/index";
import type { DictationLanguagePreference, LocalePreference, SupportedLocale } from "./types";

export { SUPPORTED_LOCALES } from "./types";
export type { DictationLanguagePreference, LocalePreference, SupportedLocale };
export { type RichTextTags, richText };

export const LOCALE_STORAGE_KEY = "kabiro:locale";
export const DICTATION_LANGUAGE_STORAGE_KEY = "kabiro:voice-language";

type SectionKey<S extends keyof FactoryDictionary> =
  `${S & string}.${keyof FactoryDictionary[S] & string}`;

export type TranslationKey = {
  [S in keyof FactoryDictionary]: SectionKey<S>;
}[keyof FactoryDictionary];

export type TranslationParams = Record<string, string | number | boolean | null | undefined>;
export type RichTranslationParams = Record<string, string | number | JSX.Element>;

type FlatStringDict = Record<string, string>;

function flattenStrings(dict: Record<string, Record<string, string>>): FlatStringDict {
  const flat = flatten(dict) as Record<string, unknown>;
  const out: FlatStringDict = {};
  for (const [key, value] of Object.entries(flat)) {
    if (typeof value === "string") out[key] = value;
  }
  return out;
}

const enFlat: FlatStringDict = flattenStrings(
  enDictionary as unknown as Record<string, Record<string, string>>,
);

const loadedDictionaries = new Map<SupportedLocale, FlatStringDict>([["en", enFlat]]);
let pendingDeLoad: Promise<FlatStringDict> | undefined;

export function isSupportedLocale(value: unknown): value is SupportedLocale {
  return value === "en" || value === "de";
}

export function isLocalePreference(value: unknown): value is LocalePreference {
  return value === "system" || isSupportedLocale(value);
}

export function isDictationLanguagePreference(
  value: unknown,
): value is DictationLanguagePreference {
  return value === "auto" || isSupportedLocale(value);
}

export function normalizeLocaleTag(tag: string | undefined | null): SupportedLocale {
  const base = (tag ?? "").trim().toLowerCase().split(/[-_]/)[0];
  return base === "de" ? "de" : "en";
}

export function readSystemLocale(): SupportedLocale {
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

export function readStoredLocalePreference(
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

export function writeStoredLocalePreference(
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

export function readStoredDictationLanguage(
  storage: Pick<Storage, "getItem"> | undefined = typeof window !== "undefined"
    ? window.localStorage
    : undefined,
): DictationLanguagePreference {
  if (!storage) return "auto";
  try {
    const raw = storage.getItem(DICTATION_LANGUAGE_STORAGE_KEY);
    return isDictationLanguagePreference(raw) ? raw : "auto";
  } catch {
    return "auto";
  }
}

export function writeStoredDictationLanguage(
  preference: DictationLanguagePreference,
  storage: Pick<Storage, "setItem" | "removeItem"> | undefined = typeof window !== "undefined"
    ? window.localStorage
    : undefined,
): void {
  if (!storage) return;
  try {
    if (preference === "auto") storage.removeItem(DICTATION_LANGUAGE_STORAGE_KEY);
    else storage.setItem(DICTATION_LANGUAGE_STORAGE_KEY, preference);
  } catch {
    /* Ignore storage quota or private browsing failures. */
  }
}

export function applyLocaleToDocument(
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
const [activeDictionarySignal, setActiveDictionarySignal] = createSignal<FlatStringDict>(enFlat);
const [dictationLanguageSignal, setDictationLanguageSignal] =
  createSignal<DictationLanguagePreference>(readStoredDictationLanguage());

export async function loadLocaleDictionary(locale: SupportedLocale): Promise<FlatStringDict> {
  const cached = loadedDictionaries.get(locale);
  if (cached) return cached;
  if (locale === "de") {
    if (!pendingDeLoad) {
      pendingDeLoad = import("./locales/de/index").then((mod) => {
        const flat = flattenStrings(
          mod.deDictionary as unknown as Record<string, Record<string, string>>,
        );
        loadedDictionaries.set("de", flat);
        return flat;
      });
    }
    return pendingDeLoad;
  }
  return enFlat;
}

let languageListenerBound = false;

function syncDictionaryFor(resolved: SupportedLocale): Promise<void> {
  const cached = loadedDictionaries.get(resolved);
  if (cached) {
    setActiveDictionarySignal(cached);
    return Promise.resolve();
  }
  return loadLocaleDictionary(resolved).then((dict) => {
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

export function dictationLanguagePreference(): DictationLanguagePreference {
  return dictationLanguageSignal();
}

export function setDictationLanguagePreference(preference: DictationLanguagePreference): void {
  setDictationLanguageSignal(preference);
  writeStoredDictationLanguage(preference);
}

const rawTranslator = translator(
  () => activeDictionarySignal(),
  resolveTemplate,
  (path, ...args) => {
    const fallback = enFlat[path];
    if (fallback === undefined) return path;
    const params = args[0] as Record<string, unknown> | undefined;
    return params ? resolveTemplate(fallback, params) : fallback;
  },
);

const rawRichTranslator = translator(
  () => activeDictionarySignal(),
  resolveRichTemplate,
  (path, ...args) => {
    const fallback = enFlat[path];
    if (fallback === undefined) return path;
    const params = args[0] as Record<string, unknown> | undefined;
    return params ? resolveRichTemplate(fallback, params) : fallback;
  },
);

export function t(key: TranslationKey, params?: TranslationParams): string {
  const resolved = params ? rawTranslator(key, params) : rawTranslator(key);
  return typeof resolved === "string" ? resolved : (enFlat[key] ?? key);
}

export function tRich(key: TranslationKey, params: RichTranslationParams): string | JSX.Element {
  return rawRichTranslator(key, params) ?? enFlat[key] ?? key;
}

export function tTags(
  key: TranslationKey,
  tags: RichTextTags,
  params?: TranslationParams,
): JSX.Element {
  return richText(t(key, params), tags);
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

export function formatRelativeTime(
  value: number,
  unit: Intl.RelativeTimeFormatUnit,
  options: Intl.RelativeTimeFormatOptions = { numeric: "auto" },
): string {
  return new Intl.RelativeTimeFormat(resolvedLocale(), options).format(value, unit);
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
