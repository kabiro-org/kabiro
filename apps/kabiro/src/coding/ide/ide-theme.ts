import type * as monaco from "monaco-editor";

export type IDEThemeMode = "light" | "dark";

const toHex = (nums: readonly number[]) =>
  `#${nums.map((n) => Math.max(0, Math.min(255, n)).toString(16).padStart(2, "0")).join("")}`;

function readCssHex(prop: string, mode: IDEThemeMode, fallback: string): string {
  if (typeof document === "undefined") return fallback;
  const host = document.querySelector("body [data-background]") ?? document.documentElement;
  const raw = getComputedStyle(host).getPropertyValue(prop).trim();
  const m = /^(?:rgba?\(\s*)?(\d+)[\s,]+(\d+)[\s,]+(\d+)/i.exec(raw);
  const hex = /^#[0-9a-f]{6}$/i.test(raw)
    ? raw
    : m
      ? toHex([Number(m[1] ?? 0), Number(m[2] ?? 0), Number(m[3] ?? 0)])
      : undefined;
  return hex && Number.parseInt(hex.slice(1, 3), 16) < 90 === (mode === "dark") ? hex : fallback;
}

export const monacoThemeName = (mode: IDEThemeMode) => `kabiro-${mode}`;

export const xtermBackgroundForMode = (mode: IDEThemeMode) =>
  readCssHex(
    "--terminal-background",
    mode,
    mode === "dark" ? readCssHex("--surface-rgb", "dark", "#161b18") : "#f5f6f2",
  );

const THEME_COLORS = {
  light:
    "#1b1f24 #868b86 #1b1f2408 #3f5e6328 #3f5e6314 #3f5e63 #fcfbf7 #dedbd2 #3f5e631c #1a7f371f #cf222e1f".split(
      " ",
    ),
  dark: "#e6ece8 #6c7872 #ffffff09 #7ec4cc2e #7ec4cc18 #7ec4cc #1e2420 #2e3832 #7ec4cc24 #3fb95026 #f8514926".split(
    " ",
  ),
};
const THEME_TOKENS = {
  light: "767c85 6b3fa0 1c7c54 b45309 0f6f8a 646a73".split(" "),
  dark: "7f8998 c4a7f7 7fd4a8 f0b974 7ec4cc 8c96a6".split(" "),
};

export function defineKabiroMonacoThemes(m: typeof monaco) {
  const bgs = { light: "#f7f5ef", dark: readCssHex("--surface-rgb", "dark", "#161b18") };
  for (const mode of ["light", "dark"] as const) {
    const [
      fg = "",
      ln = "",
      hl = "",
      sel = "",
      isel = "",
      cur = "",
      wbg = "",
      wb = "",
      wsel = "",
      ins = "",
      rem = "",
    ] = THEME_COLORS[mode];
    const [cmt = "", kw = "", str = "", num = "", typ = "", del = ""] = THEME_TOKENS[mode];
    const bg = bgs[mode];
    m.editor.defineTheme(monacoThemeName(mode), {
      base: mode === "dark" ? "vs-dark" : "vs",
      inherit: true,
      rules: [
        { token: "comment", foreground: cmt, fontStyle: "italic" },
        { token: "keyword", foreground: kw, fontStyle: "bold" },
        { token: "string", foreground: str },
        { token: "number", foreground: num },
        { token: "type", foreground: typ },
        { token: "tag", foreground: typ },
        { token: "attribute.name", foreground: kw },
        { token: "attribute.value", foreground: str },
        { token: "delimiter", foreground: del },
      ],
      colors: {
        "editor.background": bg,
        "editor.foreground": fg,
        "editorLineNumber.foreground": ln,
        "editorLineNumber.activeForeground": fg,
        "editor.lineHighlightBackground": hl,
        "editor.selectionBackground": sel,
        "editor.inactiveSelectionBackground": isel,
        "editorCursor.foreground": cur,
        "editorGutter.background": bg,
        "editorWidget.background": wbg,
        "editorWidget.border": wb,
        "editorSuggestWidget.background": wbg,
        "editorSuggestWidget.border": wb,
        "editorSuggestWidget.selectedBackground": wsel,
        "editorHoverWidget.background": wbg,
        "editorHoverWidget.border": wb,
        "diffEditor.insertedTextBackground": ins,
        "diffEditor.removedTextBackground": rem,
      },
    });
  }
}

const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
const ANSI_OTHER = new RegExp(
  `${ESC}(?:\\[[0-9;?]*[A-LN-Za-ln-z]|\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\))`,
  "g",
);
const ANSI_SGR = new RegExp(`${ESC}\\[([0-9;]*)m`, "g");
const ANSI_BASE = [
  "text-ink-muted",
  "text-danger",
  "text-success",
  "text-warning",
  "text-river-deep",
  "text-[#7c3aed] dark:text-[#c4a7f7]",
  "text-[#0f6f8a] dark:text-[#7ec4cc]",
  "text-ink",
];
const ansiFg = (c: number) =>
  c >= 30 && c <= 37
    ? ANSI_BASE[c - 30]
    : c === 90
      ? "text-ink-faint"
      : c >= 91 && c <= 97
        ? ANSI_BASE[c - 90]
        : undefined;

function applySgrCodes(state: { fg: string; bold: boolean; dim: boolean }, raw: string) {
  const codes = raw.split(";").map((s) => (s ? Number.parseInt(s, 10) : 0));
  for (let i = 0; i < codes.length; i++) {
    const c = codes[i] ?? 0;
    if (c === 38 || c === 48) {
      i += codes[i + 1] === 5 ? 2 : codes[i + 1] === 2 ? 4 : 0;
      continue;
    }
    const fg = ansiFg(c);
    if (c === 0) Object.assign(state, { fg: "", bold: false, dim: false });
    else if (c === 1) state.bold = true;
    else if (c === 2) state.dim = true;
    else if (c === 22) Object.assign(state, { bold: false, dim: false });
    else if (c === 39) state.fg = "";
    else if (fg) state.fg = fg;
  }
}

export function parseAnsiOutput(raw: string) {
  const clean = raw
    .replace(ANSI_OTHER, "")
    .replaceAll("\r\n", "\n")
    .replace(/[^\n]*\r/g, "");
  const out: Array<{ readonly text: string; readonly cls: string; readonly key: string }> = [];
  const state = { fg: "", bold: false, dim: false };
  let last = 0;
  const push = (text: string) => {
    if (!text) return;
    const cls = [state.fg, state.bold ? "font-semibold" : "", state.dim ? "opacity-65" : ""]
      .filter(Boolean)
      .join(" ");
    out.push({ text, cls, key: `${out.length}` });
  };
  for (const m of clean.matchAll(ANSI_SGR)) {
    push(clean.slice(last, m.index ?? 0));
    applySgrCodes(state, m[1] ?? "0");
    last = (m.index ?? 0) + m[0].length;
  }
  push(clean.slice(last));
  return out;
}

const XTERM_KEYS = [
  "foreground",
  "cursor",
  "selectionBackground",
  "black",
  "red",
  "green",
  "yellow",
  "blue",
  "magenta",
  "cyan",
  "white",
  "brightBlack",
  "brightRed",
  "brightGreen",
  "brightYellow",
  "brightBlue",
  "brightMagenta",
  "brightCyan",
  "brightWhite",
] as const;
type XtermKey = (typeof XTERM_KEYS)[number];
const XTERM_VALS: Record<IDEThemeMode, string[]> = {
  dark: "#e6ece8 #7ec4cc #7ec4cc38 #1e2420 #f87171 #6ee7b7 #fcd34d #7ec4cc #c4a7f7 #67e8f9 #e6ece8 #6c7872 #fca5a5 #a7f3d0 #fde68a #93c5fd #ddd6fe #a5f3fc #ffffff".split(
    " ",
  ),
  light:
    "#1b1f24 #3f5e63 #3f5e632a #24292f #cf222e #1a7f37 #9a6700 #0969da #6b3fa0 #3f5e63 #6e7781 #57606a #a40e26 #116329 #7d4e00 #218bff #8250df #1b7c83 #1b1f24".split(
      " ",
    ),
};

export function xtermThemeForMode(
  mode: IDEThemeMode,
): { background: string; cursorAccent: string } & Record<XtermKey, string> {
  const bg = xtermBackgroundForMode(mode);
  const vals = XTERM_VALS[mode];
  return {
    background: bg,
    cursorAccent: bg,
    ...(Object.fromEntries(XTERM_KEYS.map((k, i) => [k, vals[i] ?? bg])) as Record<
      XtermKey,
      string
    >),
  };
}
