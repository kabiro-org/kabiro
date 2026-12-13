import { describe, expect, test } from "bun:test";
import {
  ensureI18nNamespaces,
  formatCurrency,
  formatDate,
  formatNumber,
  formatPlural,
  isI18nNamespaceLoaded,
  type LazyI18nNamespace,
  loadLocaleDictionary,
  normalizeLocaleTag,
  resetI18nCacheForTest,
  resolveLocalePreference,
  setLocalePreference,
  type TranslationKey,
  t,
  translateErrorCode,
} from "./client";
import { commonDe } from "./locales/de/common";
import { desktopDe } from "./locales/de/desktop";
import { knowledgeDe } from "./locales/de/knowledge";
import { settingsCoreDe } from "./locales/de/settingsCore";
import { settingsOpsDe } from "./locales/de/settingsOps";
import { ticketsDe } from "./locales/de/tickets";
import { voiceDe } from "./locales/de/voice";
import { workspaceDe } from "./locales/de/workspace";
import { enDictionary } from "./locales/en/index";

const deDictionary = {
  common: commonDe,
  voice: voiceDe,
  desktop: desktopDe,
  tickets: ticketsDe,
  workspace: workspaceDe,
  knowledge: knowledgeDe,
  settingsCore: settingsCoreDe,
  settingsOps: settingsOpsDe,
} as const;

function extractPlaceholders(value: string): string[] {
  const matches = value.matchAll(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g);
  return [...new Set([...matches].map((m) => m[1] ?? ""))].sort();
}

describe("i18n catalogs (message linter)", () => {
  test("en and de have identical sections, keys, non-empty values, and matching placeholders", () => {
    const enSections = Object.keys(enDictionary).sort();
    const deSections = Object.keys(deDictionary).sort();
    expect(deSections).toEqual(enSections);

    for (const section of enSections) {
      const enEntries = enDictionary[section as keyof typeof enDictionary] as Record<
        string,
        string
      >;
      const deEntries = deDictionary[section as keyof typeof deDictionary] as Record<
        string,
        string
      >;

      const enKeys = Object.keys(enEntries).sort();
      const deKeys = Object.keys(deEntries).sort();
      expect(deKeys).toEqual(enKeys);

      for (const key of enKeys) {
        const enValue = enEntries[key] ?? "";
        const deValue = deEntries[key] ?? "";
        expect(enValue.trim().length, `Empty EN string for ${section}.${key}`).toBeGreaterThan(0);
        expect(deValue.trim().length, `Empty DE string for ${section}.${key}`).toBeGreaterThan(0);
        expect(
          extractPlaceholders(deValue),
          `Mismatched placeholders in ${section}.${key}`,
        ).toEqual(extractPlaceholders(enValue));
      }
    }
  });
});

describe("i18n runtime", () => {
  test("resolves locale preferences and normalizes BCP-47 tags", () => {
    expect(normalizeLocaleTag("de-DE")).toBe("de");
    expect(normalizeLocaleTag("de_AT")).toBe("de");
    expect(normalizeLocaleTag("en-GB")).toBe("en");
    expect(normalizeLocaleTag("fr-FR")).toBe("en");
    expect(resolveLocalePreference("system", "de")).toBe("de");
    expect(resolveLocalePreference("en", "de")).toBe("en");
    expect(resolveLocalePreference("de", "en")).toBe("de");
  });

  test("switches locales live, interpolates placeholders, and formats Intl values", async () => {
    await setLocalePreference("en");
    expect(t("common.cancel")).toBe("Cancel");
    expect(t("voice.contextHintProject", { project: "Billing" })).toContain("Billing");
    expect(formatNumber(1234.5)).toBe("1,234.5");
    expect(formatCurrency(12.5, "USD")).toContain("12.50");
    expect(formatDate("2026-05-15T12:00:00Z", { year: "numeric", timeZone: "UTC" })).toBe("2026");

    await loadLocaleDictionary("de");
    await setLocalePreference("de");
    expect(t("common.cancel")).toBe("Abbrechen");
    expect(t("voice.transcribing")).toBe("Transkribiert…");
    expect(formatNumber(1234.5)).toBe("1.234,5");
    expect(translateErrorCode("voice.stream_busy")).toBe(t("voice.errStreamBusy"));
    expect(formatPlural(1, { one: "common.close", other: "common.projects" })).toBe("Schließen");
    expect(formatPlural(2, { one: "common.close", other: "common.projects" })).toBe("Projekte");

    // Reset back to English so other tests in the process see default locale
    await setLocalePreference("en");
  });

  const LAZY_NAMESPACE_CASES: ReadonlyArray<{
    readonly ns: LazyI18nNamespace;
    readonly key: TranslationKey;
    readonly enExpected: string;
    readonly deExpected: string;
    readonly untouched: LazyI18nNamespace;
  }> = [
    {
      ns: "settingsCore",
      key: "settingsCore.navEnvironments",
      enExpected: enDictionary.settingsCore.navEnvironments,
      deExpected: deDictionary.settingsCore.navEnvironments,
      untouched: "workspace",
    },
    {
      ns: "settingsOps",
      key: "settingsOps.backToLibrary",
      enExpected: enDictionary.settingsOps.backToLibrary,
      deExpected: deDictionary.settingsOps.backToLibrary,
      untouched: "knowledge",
    },
    {
      ns: "tickets",
      key: "tickets.blockBulletList",
      enExpected: enDictionary.tickets.blockBulletList,
      deExpected: deDictionary.tickets.blockBulletList,
      untouched: "settingsOps",
    },
    {
      ns: "knowledge",
      key: "knowledge.wikiBrowsePages",
      enExpected: enDictionary.knowledge.wikiBrowsePages,
      deExpected: deDictionary.knowledge.wikiBrowsePages,
      untouched: "settingsCore",
    },
    {
      ns: "workspace",
      key: "workspace.ideOpeningYourWorkspace",
      enExpected: enDictionary.workspace.ideOpeningYourWorkspace,
      deExpected: deDictionary.workspace.ideOpeningYourWorkspace,
      untouched: "tickets",
    },
  ];

  test.each(LAZY_NAMESPACE_CASES)(
    "lazily loads $ns on demand and reloads it across en ↔ de switches without pulling $untouched",
    async ({ ns, key, enExpected, deExpected, untouched }) => {
      resetI18nCacheForTest("core");
      try {
        expect(isI18nNamespaceLoaded("en", "common")).toBe(true);
        expect(isI18nNamespaceLoaded("en", "desktop")).toBe(true);
        expect(isI18nNamespaceLoaded("en", "voice")).toBe(true);
        expect(isI18nNamespaceLoaded("en", ns)).toBe(false);
        expect(isI18nNamespaceLoaded("de", ns)).toBe(false);

        await ensureI18nNamespaces(ns);
        expect(isI18nNamespaceLoaded("en", ns)).toBe(true);
        expect(isI18nNamespaceLoaded("en", untouched)).toBe(false);
        expect(t(key)).toBe(enExpected);

        // Switching EN -> DE reloads active namespaces for DE while leaving unrequested ones unloaded.
        await setLocalePreference("de");
        expect(isI18nNamespaceLoaded("de", "common")).toBe(true);
        expect(isI18nNamespaceLoaded("de", ns)).toBe(true);
        expect(isI18nNamespaceLoaded("de", untouched)).toBe(false);
        expect(t(key)).toBe(deExpected);
        expect(deExpected).not.toBe(enExpected);

        // Switching DE -> EN restores EN immediately from cache.
        await setLocalePreference("en");
        expect(t(key)).toBe(enExpected);
      } finally {
        resetI18nCacheForTest("full");
      }
    },
  );

  test.each([
    {
      label: "settings bundle",
      namespaces: ["settingsCore", "settingsOps"] as const,
      checks: [
        [
          "settingsCore.navEnvironments",
          enDictionary.settingsCore.navEnvironments,
          deDictionary.settingsCore.navEnvironments,
        ],
        [
          "settingsOps.backToLibrary",
          enDictionary.settingsOps.backToLibrary,
          deDictionary.settingsOps.backToLibrary,
        ],
      ] as ReadonlyArray<readonly [TranslationKey, string, string]>,
    },
    {
      label: "wiki + tickets bundle",
      namespaces: ["knowledge", "tickets"] as const,
      checks: [
        [
          "knowledge.wikiBrowsePages",
          enDictionary.knowledge.wikiBrowsePages,
          deDictionary.knowledge.wikiBrowsePages,
        ],
        [
          "tickets.blockBulletList",
          enDictionary.tickets.blockBulletList,
          deDictionary.tickets.blockBulletList,
        ],
      ] as ReadonlyArray<readonly [TranslationKey, string, string]>,
    },
  ])(
    "loads $label directly when already in German and keeps parity when switching back to English",
    async ({ namespaces, checks }) => {
      resetI18nCacheForTest("core");
      try {
        await setLocalePreference("de");
        for (const ns of namespaces) {
          expect(isI18nNamespaceLoaded("de", ns)).toBe(false);
          expect(isI18nNamespaceLoaded("en", ns)).toBe(false);
        }

        await ensureI18nNamespaces(...namespaces);
        for (const ns of namespaces) {
          expect(isI18nNamespaceLoaded("de", ns)).toBe(true);
          expect(isI18nNamespaceLoaded("en", ns)).toBe(false);
        }
        for (const [key, , deExpected] of checks) {
          expect(t(key)).toBe(deExpected);
        }

        await setLocalePreference("en");
        for (const ns of namespaces) {
          expect(isI18nNamespaceLoaded("en", ns)).toBe(true);
        }
        for (const [key, enExpected] of checks) {
          expect(t(key)).toBe(enExpected);
        }
      } finally {
        resetI18nCacheForTest("full");
      }
    },
  );
});
