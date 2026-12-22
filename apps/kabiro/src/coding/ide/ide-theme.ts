import type * as monaco from "monaco-editor";

export type IDEThemeMode = "light" | "dark";

const KABIRO_LIGHT_THEME = "kabiro-light";
const KABIRO_DARK_THEME = "kabiro-dark";

function surfaceHex(mode: IDEThemeMode, fallback: string): string {
  if (typeof document === "undefined") return fallback;
  const host = document.querySelector("body [data-background]") ?? document.documentElement;
  const raw = getComputedStyle(host).getPropertyValue("--surface-rgb").trim();
  const parts = raw.split(/\s+/).map((n) => Number.parseInt(n, 10));
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return fallback;
  const isDark = (parts[0] ?? 0) < 90 && (parts[1] ?? 0) < 90 && (parts[2] ?? 0) < 90;
  if ((mode === "dark") !== isDark) return fallback;
  return `#${parts.map((n) => Math.max(0, Math.min(255, n)).toString(16).padStart(2, "0")).join("")}`;
}

export function defineKabiroMonacoThemes(m: typeof monaco) {
  const darkBg = surfaceHex("dark", "#1a1d24");
  m.editor.defineTheme(KABIRO_LIGHT_THEME, {
    base: "vs",
    inherit: true,
    rules: [
      { token: "comment", foreground: "767c85", fontStyle: "italic" },
      { token: "keyword", foreground: "6b3fa0", fontStyle: "bold" },
      { token: "string", foreground: "1c7c54" },
      { token: "number", foreground: "b45309" },
      { token: "type", foreground: "0f6f8a" },
      { token: "tag", foreground: "0f6f8a" },
      { token: "attribute.name", foreground: "6b3fa0" },
      { token: "attribute.value", foreground: "1c7c54" },
      { token: "delimiter", foreground: "646a73" },
    ],
    colors: {
      "editor.background": "#f7f5ef",
      "editor.foreground": "#1b1f24",
      "editorLineNumber.foreground": "#868b86",
      "editorLineNumber.activeForeground": "#1b1f24",
      "editor.lineHighlightBackground": "#1b1f2408",
      "editor.selectionBackground": "#3f5e6328",
      "editor.inactiveSelectionBackground": "#3f5e6314",
      "editorCursor.foreground": "#3f5e63",
      "editorGutter.background": "#f7f5ef",
      "editorWidget.background": "#fcfbf7",
      "editorWidget.border": "#dedbd2",
      "editorSuggestWidget.background": "#fcfbf7",
      "editorSuggestWidget.border": "#dedbd2",
      "editorSuggestWidget.selectedBackground": "#3f5e631c",
      "editorHoverWidget.background": "#fcfbf7",
      "editorHoverWidget.border": "#dedbd2",
      "diffEditor.insertedTextBackground": "#1a7f371f",
      "diffEditor.removedTextBackground": "#cf222e1f",
    },
  });

  m.editor.defineTheme(KABIRO_DARK_THEME, {
    base: "vs-dark",
    inherit: true,
    rules: [
      { token: "comment", foreground: "7f8998", fontStyle: "italic" },
      { token: "keyword", foreground: "c4a7f7", fontStyle: "bold" },
      { token: "string", foreground: "7fd4a8" },
      { token: "number", foreground: "f0b974" },
      { token: "type", foreground: "7ec4cc" },
      { token: "tag", foreground: "7ec4cc" },
      { token: "attribute.name", foreground: "c4a7f7" },
      { token: "attribute.value", foreground: "7fd4a8" },
      { token: "delimiter", foreground: "8c96a6" },
    ],
    colors: {
      "editor.background": darkBg,
      "editor.foreground": "#e6ece8",
      "editorLineNumber.foreground": "#6c7872",
      "editorLineNumber.activeForeground": "#e6ece8",
      "editor.lineHighlightBackground": "#ffffff09",
      "editor.selectionBackground": "#7ec4cc2e",
      "editor.inactiveSelectionBackground": "#7ec4cc18",
      "editorCursor.foreground": "#7ec4cc",
      "editorGutter.background": darkBg,
      "editorWidget.background": "#1e2420",
      "editorWidget.border": "#2e3832",
      "editorSuggestWidget.background": "#1e2420",
      "editorSuggestWidget.border": "#2e3832",
      "editorSuggestWidget.selectedBackground": "#7ec4cc24",
      "editorHoverWidget.background": "#1e2420",
      "editorHoverWidget.border": "#2e3832",
      "diffEditor.insertedTextBackground": "#3fb95026",
      "diffEditor.removedTextBackground": "#f8514926",
    },
  });
}

export function monacoThemeName(mode: IDEThemeMode): string {
  return mode === "dark" ? KABIRO_DARK_THEME : KABIRO_LIGHT_THEME;
}

export function xtermThemeForMode(mode: IDEThemeMode) {
  const darkBg = mode === "dark" ? surfaceHex("dark", "#1a1d24") : "#f5f6f2";
  return mode === "dark"
    ? {
        background: darkBg,
        foreground: "#e6ece8",
        cursor: "#7ec4cc",
        cursorAccent: darkBg,
        selectionBackground: "#7ec4cc38",
        black: "#1e2420",
        red: "#f87171",
        green: "#6ee7b7",
        yellow: "#fcd34d",
        blue: "#7ec4cc",
        magenta: "#c4a7f7",
        cyan: "#67e8f9",
        white: "#e6ece8",
        brightBlack: "#6c7872",
        brightRed: "#fca5a5",
        brightGreen: "#a7f3d0",
        brightYellow: "#fde68a",
        brightBlue: "#93c5fd",
        brightMagenta: "#ddd6fe",
        brightCyan: "#a5f3fc",
        brightWhite: "#ffffff",
      }
    : {
        background: "#f5f6f2",
        foreground: "#1b1f24",
        cursor: "#3f5e63",
        cursorAccent: "#f5f6f2",
        selectionBackground: "#3f5e632a",
        black: "#24292f",
        red: "#cf222e",
        green: "#1a7f37",
        yellow: "#9a6700",
        blue: "#0969da",
        magenta: "#6b3fa0",
        cyan: "#3f5e63",
        white: "#6e7781",
        brightBlack: "#57606a",
        brightRed: "#a40e26",
        brightGreen: "#116329",
        brightYellow: "#7d4e00",
        brightBlue: "#218bff",
        brightMagenta: "#8250df",
        brightCyan: "#1b7c83",
        brightWhite: "#1b1f24",
      };
}
