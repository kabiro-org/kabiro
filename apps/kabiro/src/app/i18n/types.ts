export type SupportedLocale = "en" | "de";
export type LocalePreference = "system" | SupportedLocale;

type TranslationLeaf = string;
type TranslationRecord = { readonly [key: string]: TranslationLeaf };
export type MatchingTranslations<T extends TranslationRecord> = {
  readonly [K in keyof T]: string;
};
