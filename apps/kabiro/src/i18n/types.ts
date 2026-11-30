export type SupportedLocale = "en" | "de";
export type LocalePreference = "system" | SupportedLocale;
export type DictationLanguagePreference = "auto" | SupportedLocale;

export const SUPPORTED_LOCALES = ["en", "de"] as const satisfies readonly SupportedLocale[];

export type TranslationLeaf = string;
export type TranslationRecord = { readonly [key: string]: TranslationLeaf };
export type MatchingTranslations<T extends TranslationRecord> = {
  readonly [K in keyof T]: string;
};
