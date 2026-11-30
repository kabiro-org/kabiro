import { expect, test } from "bun:test";
import {
  factoryDarkTheme,
  factoryTheme,
  factoryThemeIDForMode,
  parseFactoryThemeMessage,
} from "../../../deploy/theia-ide/kabiro-ide-extension/src/browser/factory-theme";
import { luminance } from "../../../test/support/visual-contrast";

test("Factory's light IDE gives active and inactive navigation icons readable contrast", () => {
  const colors: Readonly<Record<string, string>> = factoryTheme.json.colors;
  const light = (key: string) => {
    const value = colors[key];
    expect(value).toMatch(/^#[a-f0-9]{6}$/i);
    if (!value) throw new Error(`Missing IDE color ${key}`);
    return luminance([1, 3, 5].map((start) => Number.parseInt(value.slice(start, start + 2), 16)));
  };
  const background = light("activityBar.background");
  for (const key of ["activityBar.foreground", "activityBar.inactiveForeground"]) {
    const foreground = light(key);
    expect(
      (Math.max(background, foreground) + 0.05) / (Math.min(background, foreground) + 0.05),
    ).toBeGreaterThanOrEqual(3);
  }
});

test("line numbers meet text contrast on the editor and its highlighted line", () => {
  const colors: Readonly<Record<string, string>> = factoryTheme.json.colors;
  const light = (key: string) => {
    const value = colors[key];
    expect(value).toMatch(/^#[a-f0-9]{6}$/i);
    if (!value) throw new Error(`Missing IDE color ${key}`);
    return luminance([1, 3, 5].map((start) => Number.parseInt(value.slice(start, start + 2), 16)));
  };
  const number = light("editorLineNumber.foreground");
  for (const surface of ["editor.background", "editor.lineHighlightBackground"]) {
    const background = light(surface);
    expect(
      (Math.max(background, number) + 0.05) / (Math.min(background, number) + 0.05),
    ).toBeGreaterThanOrEqual(4.5);
  }
});

test("Factory IDE themes use full upstream TextMate token palettes and semantic highlighting", () => {
  expect(factoryTheme.json.semanticHighlighting).toBe(true);
  expect(factoryTheme.json.tokenColors.length).toBeGreaterThan(100);
  expect(Object.keys(factoryTheme.json.semanticTokenColors).length).toBeGreaterThan(10);

  expect(factoryDarkTheme.uiTheme).toBe("vs-dark");
  expect(factoryDarkTheme.json.semanticHighlighting).toBe(true);
  expect(factoryDarkTheme.json.tokenColors.length).toBeGreaterThan(100);
});

test("Factory IDE theme sync parses valid host theme messages and maps light/dark theme IDs", () => {
  expect(parseFactoryThemeMessage({ type: "factory:set-theme", theme: "dark" })).toBe("dark");
  expect(parseFactoryThemeMessage({ type: "factory:set-theme", theme: "light" })).toBe("light");
  expect(parseFactoryThemeMessage({ type: "factory:set-theme", theme: "sepia" })).toBeUndefined();
  expect(parseFactoryThemeMessage({ type: "other", theme: "dark" })).toBeUndefined();
  expect(factoryThemeIDForMode("light")).toBe("factory-light");
  expect(factoryThemeIDForMode("dark")).toBe("factory-dark");
});
