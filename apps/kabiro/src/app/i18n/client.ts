import { resolveRichTemplate, resolveTemplate, translator } from "@solid-primitives/i18n";
import type { JSX } from "@solidjs/web";
import { createRoot, createSignal, runWithOwner, untrack } from "solid-js";
import { readStorageText, removeStorageKey, writeStorageText } from "../../shared/browser-storage";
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
  const nav = globalThis.navigator;
  if (!nav) return "en";
  const candidates = nav.languages?.length ? nav.languages : [nav.language];
  for (const c of candidates) {
    const base = (c ?? "").trim().toLowerCase().split(/[-_]/)[0];
    if (base === "de" || base === "en") return base;
  }
  return "en";
}

function readStoredLocalePreference(): LocalePreference {
  try {
    const raw = readStorageText(LOCALE_STORAGE_KEY);
    return isLocalePreference(raw) ? raw : "system";
  } catch {
    return "system";
  }
}

function applyLocaleToDocument(resolved: SupportedLocale, preference: LocalePreference): void {
  const root = globalThis.document?.documentElement;
  if (!root) return;
  root.lang = resolved;
  root.dataset["locale"] = resolved;
  root.dataset["localePreference"] = preference;
}

type LocaleSignals = {
  readonly preference: ReturnType<typeof createSignal<LocalePreference>>;
  readonly system: ReturnType<typeof createSignal<SupportedLocale>>;
  readonly dictionary: ReturnType<typeof createSignal<FlatStringDict>>;
};
let localeSignals: LocaleSignals | undefined;
const getLocaleSignals = (): LocaleSignals =>
  (localeSignals ??= runWithOwner(null, () =>
    createRoot(() => ({
      preference: createSignal<LocalePreference>(readStoredLocalePreference()),
      system: createSignal<SupportedLocale>(readSystemLocale()),
      dictionary: createSignal<FlatStringDict>(enFlat),
    })),
  ));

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

export const localePreference = (): LocalePreference => getLocaleSignals().preference[0]();

export function resolvedLocale(): SupportedLocale {
  const s = getLocaleSignals();
  return resolveLocalePreference(s.preference[0](), s.system[0]());
}

export function setLocalePreference(preference: LocalePreference): Promise<void> {
  const signals = getLocaleSignals();
  signals.preference[1](preference);
  try {
    if (preference === "system") removeStorageKey(LOCALE_STORAGE_KEY);
    else writeStorageText(LOCALE_STORAGE_KEY, preference);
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
    () => getLocaleSignals().dictionary[0](),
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
  relativeTime: new Intl.RelativeTimeFormat(locale, { numeric: "auto", style: "narrow" }),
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

export function formatRelativeTime(value: string | number | Date): string {
  const date = value instanceof Date ? value : new Date(value);
  const ms = date.getTime();
  if (Number.isNaN(ms)) return "";
  const diffSec = Math.round((Date.now() - ms) / 1000);
  const rtf = formattersFor(resolvedLocale()).relativeTime;
  if (diffSec < 60) return rtf.format(0, "second");
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return rtf.format(-diffMin, "minute");
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return rtf.format(-diffHour, "hour");
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 7) return rtf.format(-diffDay, "day");
  return formatDate(date, { month: "short", day: "numeric" });
}

export const formatNumber = (value: number, options?: Intl.NumberFormatOptions) => {
  const locale = resolvedLocale();
  return (options ? new Intl.NumberFormat(locale, options) : formattersFor(locale).number).format(
    value,
  );
};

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
