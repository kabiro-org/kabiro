import type * as monaco from "monaco-editor";

export type IDEThemeMode = "light" | "dark";

const KABIRO_LIGHT_THEME = "kabiro-light";
const KABIRO_DARK_THEME = "kabiro-dark";
const LIGHT_TERM_BG = "#f5f6f2";
const LIGHT_EDITOR_BG = "#f7f5ef";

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

function cssColorToHex(raw: string): string | undefined {
  const s = raw.trim();
  if (/^#[0-9a-f]{6}$/i.test(s)) return s;
  const m = /^rgba?\(\s*(\d+)\s*[,\s]\s*(\d+)\s*[,\s]\s*(\d+)/i.exec(s);
  if (!m) return undefined;
  return `#${[m[1], m[2], m[3]]
    .map((v) =>
      Math.max(0, Math.min(255, Number.parseInt(v ?? "0", 10)))
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}

export function xtermBackgroundForMode(mode: IDEThemeMode): string {
  if (typeof document !== "undefined") {
    const host = document.querySelector("body [data-background]") ?? document.documentElement;
    const raw = getComputedStyle(host).getPropertyValue("--terminal-background").trim();
    const hex = cssColorToHex(raw);
    if (hex) {
      const r = Number.parseInt(hex.slice(1, 3), 16);
      const isDark = r < 90;
      if ((mode === "dark") === isDark) return hex;
    }
  }
  return mode === "dark" ? surfaceHex("dark", "#161b18") : LIGHT_TERM_BG;
}

export function defineKabiroMonacoThemes(m: typeof monaco) {
  const darkBg = surfaceHex("dark", "#161b18");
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
      "editor.background": LIGHT_EDITOR_BG,
      "editor.foreground": "#1b1f24",
      "editorLineNumber.foreground": "#868b86",
      "editorLineNumber.activeForeground": "#1b1f24",
      "editor.lineHighlightBackground": "#1b1f2408",
      "editor.selectionBackground": "#3f5e6328",
      "editor.inactiveSelectionBackground": "#3f5e6314",
      "editorCursor.foreground": "#3f5e63",
      "editorGutter.background": LIGHT_EDITOR_BG,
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

const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
const ANSI_SGR_RE = new RegExp(`${ESC}\\[([0-9;]*)m`, "g");
const ANSI_OTHER_RE = new RegExp(
  `${ESC}(?:\\[[0-9;?]*[A-LN-Za-ln-z]|\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\))`,
  "g",
);
const ANSI_FG: Readonly<Record<number, string>> = {
  30: "text-ink-muted",
  31: "text-danger",
  32: "text-success",
  33: "text-warning",
  34: "text-river-deep",
  35: "text-[#7c3aed] dark:text-[#c4a7f7]",
  36: "text-[#0f6f8a] dark:text-[#7ec4cc]",
  37: "text-ink",
  90: "text-ink-faint",
  91: "text-danger",
  92: "text-success",
  93: "text-warning",
  94: "text-river-deep",
  95: "text-[#7c3aed] dark:text-[#c4a7f7]",
  96: "text-[#0f6f8a] dark:text-[#7ec4cc]",
  97: "text-ink",
};

type AnsiSpan = { readonly text: string; readonly cls: string; readonly key: string };
type AnsiStyle = { fg: string; bold: boolean; dim: boolean };

function normalizeCarriageReturns(raw: string): string {
  return raw
    .replaceAll("\r\n", "\n")
    .split("\n")
    .map((line) => {
      const idx = line.lastIndexOf("\r");
      return idx >= 0 ? line.slice(idx + 1) : line;
    })
    .join("\n");
}

function applySgr(style: AnsiStyle, rawCodes: string) {
  const parts = rawCodes.split(";").map((s) => (s === "" ? 0 : Number.parseInt(s, 10)));
  for (let i = 0; i < parts.length; i++) {
    const c = parts[i] ?? 0;
    if (c === 38 || c === 48) {
      const mode = parts[i + 1];
      if (mode === 5) i += 2;
      else if (mode === 2) i += 4;
      continue;
    }
    if (c === 0) {
      style.fg = "";
      style.bold = false;
      style.dim = false;
    } else if (c === 1) style.bold = true;
    else if (c === 2) style.dim = true;
    else if (c === 22) {
      style.bold = false;
      style.dim = false;
    } else if (c === 39) style.fg = "";
    else if (ANSI_FG[c]) style.fg = ANSI_FG[c];
  }
}

const styleClass = (s: AnsiStyle) =>
  [s.fg, s.bold ? "font-semibold" : "", s.dim ? "opacity-65" : ""].filter(Boolean).join(" ");

export function parseAnsiOutput(raw: string): AnsiSpan[] {
  const cleaned = normalizeCarriageReturns(raw.replace(ANSI_OTHER_RE, ""));
  const out: AnsiSpan[] = [];
  const style: AnsiStyle = { fg: "", bold: false, dim: false };
  let last = 0;
  let idx = 0;
  for (const match of cleaned.matchAll(ANSI_SGR_RE)) {
    const start = match.index ?? 0;
    if (start > last) {
      out.push({ text: cleaned.slice(last, start), cls: styleClass(style), key: `${idx++}` });
    }
    applySgr(style, match[1] ?? "0");
    last = start + match[0].length;
  }
  if (last < cleaned.length) {
    out.push({ text: cleaned.slice(last), cls: styleClass(style), key: `${idx++}` });
  }
  return out;
}

export function xtermThemeForMode(mode: IDEThemeMode) {
  const bg = xtermBackgroundForMode(mode);
  return mode === "dark"
    ? {
        background: bg,
        foreground: "#e6ece8",
        cursor: "#7ec4cc",
        cursorAccent: bg,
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
        background: bg,
        foreground: "#1b1f24",
        cursor: "#3f5e63",
        cursorAccent: bg,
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
