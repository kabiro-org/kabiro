import { describe, expect, test } from "bun:test";
import {
  formatDate,
  formatNumber,
  formatPlural,
  loadLocaleDictionary,
  normalizeLocaleTag,
  resolveLocalePreference,
  setLocalePreference,
  t,
  translateErrorCode,
} from "./client";
import deDictionary from "./locales/de.json";
import enDictionary from "./locales/en.json";

function extractPlaceholders(value: string): string[] {
  const matches = value.matchAll(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g);
  return [...new Set([...matches].map((m) => m[1] ?? ""))].sort();
}

describe("i18n catalogs (message linter)", () => {
  test.each(["en", "de"] as const)(
    "ADE model and quota strings interpolate in %s",
    async (locale) => {
      try {
        await setLocalePreference(locale);
        expect(t("settingsCore.modelsRoleSubagent")).not.toContain("settingsCore.");
        expect(t("settingsCore.usageComputeTierXlarge")).not.toContain("settingsCore.");
        expect(t("settingsCore.usageComputeTierXlargeSpec")).toContain("8 vCPU");
        expect(t("workspace.ideAgentModelAria")).not.toContain("workspace.");
        expect(t("mcpLibrary.title")).not.toContain("mcpLibrary.");
        expect(t("mcpLibrary.tools", { count: 3 })).toContain("3");
        expect(t("settingsCore.usageTokenQuotaProgress", { used: "10", cap: "50" })).toContain(
          "10 / 50",
        );
      } finally {
        await setLocalePreference("en");
      }
    },
  );
  test("en and de have identical keys, non-empty values, and matching placeholders", () => {
    const enEntries = enDictionary as Record<string, string>;
    const deEntries = deDictionary as Record<string, string>;

    const enKeys = Object.keys(enEntries).sort();
    const deKeys = Object.keys(deEntries).sort();
    expect(deKeys).toEqual(enKeys);
    expect(enKeys.length).toBeGreaterThan(0);

    for (const key of enKeys) {
      const enValue = enEntries[key] ?? "";
      const deValue = deEntries[key] ?? "";
      expect(enValue.trim().length, `Empty EN string for ${key}`).toBeGreaterThan(0);
      expect(deValue.trim().length, `Empty DE string for ${key}`).toBeGreaterThan(0);
      expect(extractPlaceholders(deValue), `Mismatched placeholders in ${key}`).toEqual(
        extractPlaceholders(enValue),
      );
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
    expect(t("workspace.feedbackAriaThreadBy", { author: "Ada" })).toContain("Ada");
    expect(formatNumber(1234.5)).toBe("1,234.5");
    expect(formatDate("2026-05-15T12:00:00Z", { year: "numeric", timeZone: "UTC" })).toBe("2026");

    await loadLocaleDictionary("de");
    await setLocalePreference("de");
    expect(t("common.cancel")).toBe("Abbrechen");
    expect(t("voice.transcribing")).toBe("Transkribiert…");
    expect(formatNumber(1234.5)).toBe("1.234,5");
    expect(translateErrorCode("voice.queue_full")).toBe(t("voice.errQueueFull"));
    expect(formatPlural(1, { one: "common.close", other: "common.projects" })).toBe("Schließen");
    expect(formatPlural(2, { one: "common.close", other: "common.projects" })).toBe("Projekte");

    // Reset back to English so other tests in the process see default locale
    await setLocalePreference("en");
  });

  test("switches cleanly between eager English and single-chunk German across all namespaces", async () => {
    try {
      await setLocalePreference("de");
      expect(t("settingsCore.navEnvironments")).toBe(deDictionary["settingsCore.navEnvironments"]);
      expect(t("settingsOps.backToLibrary")).toBe(deDictionary["settingsOps.backToLibrary"]);
      expect(t("tickets.blockBulletList")).toBe(deDictionary["tickets.blockBulletList"]);
      expect(t("knowledge.wikiBrowsePages")).toBe(deDictionary["knowledge.wikiBrowsePages"]);
      expect(t("workspace.ideOpeningYourWorkspace")).toBe(
        deDictionary["workspace.ideOpeningYourWorkspace"],
      );

      await setLocalePreference("en");
      expect(t("settingsCore.navEnvironments")).toBe(enDictionary["settingsCore.navEnvironments"]);
      expect(t("workspace.ideOpeningYourWorkspace")).toBe(
        enDictionary["workspace.ideOpeningYourWorkspace"],
      );
    } finally {
      await setLocalePreference("en");
    }
  });
});
