import { resolveRichTemplate, resolveTemplate, translator } from "@solid-primitives/i18n";
import type { JSX } from "@solidjs/web";
import { createSignal, untrack } from "solid-js";
import en from "./locales/en.json";

export type SupportedLocale = "en" | "de";
export type LocalePreference = "system" | SupportedLocale;
export type TranslationKey = keyof typeof en;
export type TranslationParams = Record<string, string | number | boolean | null | undefined>;
export type RichTranslationParams = Record<string, string | number | JSX.Element>;

type FlatStringDict = Record<string, string>;
const LOCALE_STORAGE_KEY = "kabiro:locale";
const enFlat: FlatStringDict = en;
let deFlat: FlatStringDict | undefined;
let deLoading: Promise<FlatStringDict> | undefined;

export function loadLocaleDictionary(locale: SupportedLocale): Promise<FlatStringDict> {
  if (locale === "en") return Promise.resolve(enFlat);
  if (deFlat) return Promise.resolve(deFlat);
  deLoading ??= import("./locales/de.json")
    .then((m) => (deFlat = m.default))
    .finally(() => {
      deLoading = undefined;
    });
  return deLoading;
}

export const isLocalePreference = (value: unknown): value is LocalePreference =>
  value === "system" || value === "en" || value === "de";
export const normalizeLocaleTag = (tag: string | undefined | null): SupportedLocale =>
  (tag ?? "").trim().toLowerCase().split(/[-_]/)[0] === "de" ? "de" : "en";
export const resolveLocalePreference = (
  preference: LocalePreference,
  systemLocale: SupportedLocale,
): SupportedLocale => (preference === "system" ? systemLocale : preference);

function readSystemLocale(): SupportedLocale {
  if (typeof navigator === "undefined") return "en";
  const candidates = navigator.languages?.length ? navigator.languages : [navigator.language];
  for (const c of candidates) {
    const base = (c ?? "").trim().toLowerCase().split(/[-_]/)[0];
    if (base === "de" || base === "en") return base;
  }
  return "en";
}

function readStoredLocalePreference(): LocalePreference {
  try {
    const raw =
      typeof window !== "undefined" ? window.localStorage.getItem(LOCALE_STORAGE_KEY) : null;
    return isLocalePreference(raw) ? raw : "system";
  } catch {
    return "system";
  }
}

function applyLocaleToDocument(resolved: SupportedLocale, preference: LocalePreference): void {
  if (typeof document === "undefined") return;
  document.documentElement.lang = resolved;
  document.documentElement.dataset["locale"] = resolved;
  document.documentElement.dataset["localePreference"] = preference;
}

type LocaleSignals = {
  readonly preference: ReturnType<typeof createSignal<LocalePreference>>;
  readonly system: ReturnType<typeof createSignal<SupportedLocale>>;
  readonly dictionary: ReturnType<typeof createSignal<FlatStringDict>>;
};
let localeSignals: LocaleSignals | undefined;
const getLocaleSignals = (): LocaleSignals =>
  (localeSignals ??= {
    preference: createSignal<LocalePreference>(readStoredLocalePreference()),
    system: createSignal<SupportedLocale>(readSystemLocale()),
    dictionary: createSignal<FlatStringDict>(enFlat),
  });

function syncDictionaryFor(resolved: SupportedLocale): Promise<void> {
  const { dictionary } = getLocaleSignals();
  if (resolved === "en" || deFlat) {
    dictionary[1](resolved === "en" ? enFlat : (deFlat ?? enFlat));
    return Promise.resolve();
  }
  return loadLocaleDictionary("de").then((dict) => {
    if (untrack(resolvedLocale) === "de") dictionary[1](dict);
  });
}

export function attachSystemLocaleListener(): () => void {
  if (typeof window === "undefined") return () => {};
  const signals = getLocaleSignals();
  const syncSystem = () => {
    const nextSystem = readSystemLocale();
    signals.system[1](nextSystem);
    const pref = untrack(signals.preference[0]);
    const nextResolved = resolveLocalePreference(pref, nextSystem);
    applyLocaleToDocument(nextResolved, pref);
    void syncDictionaryFor(nextResolved).catch(() => {});
  };
  syncSystem();
  window.addEventListener("languagechange", syncSystem);
  return () => window.removeEventListener("languagechange", syncSystem);
}

export const localePreference = (): LocalePreference =>
  typeof window === "undefined" && !localeSignals ? "system" : getLocaleSignals().preference[0]();

export function resolvedLocale(): SupportedLocale {
  if (typeof window === "undefined" && !localeSignals) return "en";
  const s = getLocaleSignals();
  return resolveLocalePreference(s.preference[0](), s.system[0]());
}

export function setLocalePreference(preference: LocalePreference): Promise<void> {
  const signals = getLocaleSignals();
  signals.preference[1](preference);
  try {
    if (typeof window !== "undefined") {
      if (preference === "system") window.localStorage.removeItem(LOCALE_STORAGE_KEY);
      else window.localStorage.setItem(LOCALE_STORAGE_KEY, preference);
    }
  } catch {
    /* Ignore storage failures. */
  }
  const nextResolved = resolveLocalePreference(preference, untrack(signals.system[0]));
  applyLocaleToDocument(nextResolved, preference);
  return syncDictionaryFor(nextResolved);
}

const createFallbackTranslator = <
  TResolver extends typeof resolveTemplate | typeof resolveRichTemplate,
>(
  resolve: TResolver,
) =>
  translator(
    () =>
      typeof window === "undefined" && !localeSignals ? enFlat : getLocaleSignals().dictionary[0](),
    resolve,
    (path, ...args) => {
      const fallback = enFlat[path];
      if (fallback === undefined) return path;
      const params = args[0] as Record<string, unknown> | undefined;
      return params ? resolve(fallback, params as never) : fallback;
    },
  );

const rawTranslator = createFallbackTranslator(resolveTemplate);
const rawRichTranslator = createFallbackTranslator(resolveRichTemplate);

export function t(key: TranslationKey, params?: TranslationParams): string {
  const resolved = params ? rawTranslator(key, params) : rawTranslator(key);
  return typeof resolved === "string" ? resolved : (enFlat[key] ?? key);
}

export const tRich = (key: TranslationKey, params: RichTranslationParams): string | JSX.Element =>
  rawRichTranslator(key, params) ?? enFlat[key] ?? key;

const createLocaleFormatters = (locale: SupportedLocale) => ({
  plural: new Intl.PluralRules(locale),
  date: new Intl.DateTimeFormat(locale),
  time: new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" }),
  dateTime: new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }),
  number: new Intl.NumberFormat(locale),
});
const localeFormatters: Partial<
  Record<SupportedLocale, ReturnType<typeof createLocaleFormatters>>
> = {};
const formattersFor = (locale: SupportedLocale) =>
  (localeFormatters[locale] ??= createLocaleFormatters(locale));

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
      : formattersFor(resolvedLocale()).plural.select(count) === "one"
        ? forms.one
        : forms.other;
  return t(key, { count, ...params });
}

const makeDateFormatter =
  (kind: "date" | "time" | "dateTime") =>
  (value: string | number | Date, options?: Intl.DateTimeFormatOptions): string => {
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) return "";
    const locale = resolvedLocale();
    return (
      options ? new Intl.DateTimeFormat(locale, options) : formattersFor(locale)[kind]
    ).format(date);
  };

export const formatDate = makeDateFormatter("date");
export const formatTime = makeDateFormatter("time");
export const formatDateTime = makeDateFormatter("dateTime");

export const formatNumber = (value: number, options?: Intl.NumberFormatOptions) => {
  const locale = resolvedLocale();
  return (options ? new Intl.NumberFormat(locale, options) : formattersFor(locale).number).format(
    value,
  );
};

export const formatCurrency = (
  value: number,
  currency = "USD",
  options?: Intl.NumberFormatOptions,
) =>
  new Intl.NumberFormat(resolvedLocale(), { style: "currency", currency, ...options }).format(
    value,
  );

const VOICE_ERROR_CODE_TO_KEY: Readonly<Record<string, TranslationKey>> = {
  "voice.not_configured": "voice.errNotConfigured",
  "voice.clip_too_large": "voice.errClipTooLarge",
  "voice.invalid_audio": "voice.errInvalidAudio",
  "voice.queue_timeout": "voice.errQueueTimeout",
  "voice.queue_full": "voice.errQueueFull",
  "voice.service_unreachable": "voice.errServiceUnreachable",
};

export const translateErrorCode = (code: string | undefined, fallbackMessage?: string): string => {
  const mapped = code ? VOICE_ERROR_CODE_TO_KEY[code] : undefined;
  return mapped ? t(mapped) : fallbackMessage || t("common.unexpectedError");
};

export const PREPAINT_LOCALE_SCRIPT = `(function(){try{var p=localStorage.getItem(${JSON.stringify(LOCALE_STORAGE_KEY)});if(p!=="en"&&p!=="de")p="system";var l=p;if(l==="system"){var langs=(navigator.languages&&navigator.languages.length)?navigator.languages:[navigator.language||"en"];l="en";for(var i=0;i<langs.length;i++){var b=String(langs[i]||"").toLowerCase().split(/[-_]/)[0];if(b==="de"){l="de";break;}if(b==="en"){l="en";break;}}}document.documentElement.lang=l;document.documentElement.dataset.locale=l;document.documentElement.dataset.localePreference=p;}catch(e){}})();`;
