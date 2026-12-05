import { expect, test } from "bun:test";
import {
  kabiroDarkTheme,
  kabiroTheme,
  kabiroThemeIDForMode,
  parseKabiroThemeMessage,
} from "../../../deploy/theia-ide/kabiro-ide-extension/src/browser/kabiro-theme";
import { luminance } from "../../../test/support/visual-contrast";

test("Kabiro's light IDE gives active and inactive navigation icons readable contrast", () => {
  const colors: Readonly<Record<string, string>> = kabiroTheme.json.colors;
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
  const colors: Readonly<Record<string, string>> = kabiroTheme.json.colors;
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

test("Kabiro IDE themes use full upstream TextMate token palettes and semantic highlighting", () => {
  expect(kabiroTheme.json.semanticHighlighting).toBe(true);
  expect(kabiroTheme.json.tokenColors.length).toBeGreaterThan(100);
  expect(Object.keys(kabiroTheme.json.semanticTokenColors).length).toBeGreaterThan(10);

  expect(kabiroDarkTheme.uiTheme).toBe("vs-dark");
  expect(kabiroDarkTheme.json.semanticHighlighting).toBe(true);
  expect(kabiroDarkTheme.json.tokenColors.length).toBeGreaterThan(100);
});

test("Kabiro IDE theme sync parses valid host theme messages and maps light/dark theme IDs", () => {
  expect(parseKabiroThemeMessage({ type: "kabiro:set-theme", theme: "dark" })).toBe("dark");
  expect(parseKabiroThemeMessage({ type: "kabiro:set-theme", theme: "light" })).toBe("light");
  expect(parseKabiroThemeMessage({ type: "kabiro:set-theme", theme: "sepia" })).toBeUndefined();
  expect(parseKabiroThemeMessage({ type: "other", theme: "dark" })).toBeUndefined();
  expect(kabiroThemeIDForMode("light")).toBe("kabiro-light");
  expect(kabiroThemeIDForMode("dark")).toBe("kabiro-dark");
});
