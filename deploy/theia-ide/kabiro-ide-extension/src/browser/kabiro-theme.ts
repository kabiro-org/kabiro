import everforestDark from "@shikijs/themes/everforest-dark";
import everforestLight from "@shikijs/themes/everforest-light";

type ColorGroup = readonly [light: string, dark: string, keys: string];

const expand = (groups: readonly ColorGroup[], idx: 0 | 1): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [light, dark, keys] of groups) {
    const color = idx === 0 ? light : dark;
    for (const k of keys.split(" ")) out[k] = color;
  }
  return out;
};

const UI_GROUPS: readonly ColorGroup[] = [
  ["#f7f5ef", "#151a17", "editor.background breadcrumb.background panel.background"],
  ["#f7f5ef", "#151a17", "terminal.background tab.activeBackground"],
  ["#f7f5ef", "#171d1a", "menu.background dropdown.background"],
  ["#1d211d", "#e7ece7", "editor.foreground terminal.foreground menu.foreground"],
  ["#1d211d", "#f3f5f1", "breadcrumb.focusForeground sideBarSectionHeader.foreground"],
  ["#1d211d", "#f3f5f1", "panelTitle.activeForeground input.foreground tab.activeForeground"],
  ["#efede5", "#1c231f", "editor.lineHighlightBackground"],
  ["#cfdcd9", "#284042", "editor.selectionBackground terminal.selectionBackground"],
  ["#e2e7e2", "#1f2c2a", "editor.inactiveSelectionBackground"],
  ["#3f5e63", "#7ec4cc", "editorCursor.foreground editorBracketHighlight.foreground1"],
  ["#3f5e63", "#7ec4cc", "breadcrumb.activeSelectionForeground activityBar.foreground"],
  ["#3f5e63", "#7ec4cc", "panelTitle.activeBorder focusBorder terminalCursor.foreground"],
  ["#616961", "#677269", "editorLineNumber.foreground"],
  ["#1d211d", "#d7dfd8", "editorLineNumber.activeForeground"],
  ["#8c6d35", "#d8ba7c", "editorBracketHighlight.foreground2"],
  ["#47735d", "#79c99e", "editorBracketHighlight.foreground3"],
  ["#735b85", "#c7a3c9", "editorBracketHighlight.foreground4"],
  ["#3f5e83", "#82b4d9", "editorBracketHighlight.foreground5"],
  ["#84453d", "#f28b7e", "editorBracketHighlight.foreground6"],
  ["#e3e2da", "#232b26", "editorIndentGuide.background1"],
  ["#bcc5be", "#394842", "editorIndentGuide.activeBackground1"],
  ["#f1efe8", "#181e1b", "editorStickyScroll.background"],
  ["#e8e7df", "#202824", "editorStickyScrollHover.background"],
  ["#616961", "#929d93", "breadcrumb.foreground"],
  ["#efeee8", "#111613", "sideBar.background tab.inactiveBackground"],
  ["#efeee8", "#111613", "editorGroupHeader.tabsBackground"],
  ["#2a302a", "#d5ddd6", "sideBar.foreground"],
  ["#deddd5", "#222a25", "sideBar.border activityBar.border statusBar.border"],
  ["#deddd5", "#222a25", "panel.border tab.border editorGroupHeader.tabsBorder"],
  ["#e9e8e1", "#141a17", "sideBarSectionHeader.background"],
  ["#e9e8e1", "#0f1411", "activityBar.background"],
  ["#616961", "#7c887e", "activityBar.inactiveForeground"],
  ["#e9e8e1", "#101512", "statusBar.background statusBar.noFolderBackground"],
  ["#2a302a", "#c2cbc2", "statusBar.foreground statusBar.noFolderForeground"],
  ["#616961", "#889489", "panelTitle.inactiveForeground"],
  ["#3f5e63", "#3b6b70", "button.background"],
  ["#f8f7f2", "#f3f5f1", "button.foreground"],
  ["#2e494d", "#4a8288", "button.hoverBackground"],
  ["#e7e6de", "#1e2622", "button.secondaryBackground"],
  ["#1d211d", "#e2e7e1", "button.secondaryForeground"],
  ["#fbfaf6", "#1a201d", "input.background"],
  ["#d6d5cd", "#2b3530", "input.border menu.border dropdown.border"],
  ["#586058", "#929d93", "descriptionForeground"],
  ["#dce5e3", "#213334", "list.activeSelectionBackground menu.selectionBackground"],
  ["#183e44", "#f3f5f1", "list.activeSelectionForeground"],
  ["#e6ebe9", "#1c2623", "list.inactiveSelectionBackground"],
  ["#e7e8e2", "#1c2420", "list.hoverBackground"],
  ["#616961", "#8b968c", "tab.inactiveForeground"],
];

const TERMINAL_GROUPS: readonly ColorGroup[] = [
  ["#f7f5ef", "#151a17", "background cursorAccent"],
  ["#1d211d", "#e7ece7", "foreground"],
  ["#3f5e63", "#7ec4cc", "cursor cyan"],
  ["#cfdcd9", "#284042", "selectionBackground"],
  ["#1d211d", "#1c231f", "black"],
  ["#84453d", "#f28b7e", "red"],
  ["#47735d", "#79c99e", "green"],
  ["#7f6128", "#e7bc6c", "yellow"],
  ["#3f5e83", "#82b4d9", "blue"],
  ["#735b85", "#d699b6", "magenta"],
  ["#616961", "#c2cbc2", "white"],
  ["#616961", "#7c887e", "brightBlack"],
  ["#9a4f45", "#f5a398", "brightRed"],
  ["#47735d", "#95d8b3", "brightGreen"],
  ["#8c6d35", "#f0cc88", "brightYellow"],
  ["#3f5e83", "#9cc7e6", "brightBlue"],
  ["#735b85", "#e2b2c8", "brightMagenta"],
  ["#315d64", "#9dd5dc", "brightCyan"],
  ["#1d211d", "#f3f5f1", "brightWhite"],
];

const buildTheme = <T extends "vs" | "vs-dark">(
  id: string,
  label: string,
  uiTheme: T,
  base: typeof everforestLight,
  idx: 0 | 1,
  extra?: Record<string, string>,
) => ({
  id,
  label,
  uiTheme,
  json: {
    semanticHighlighting: true,
    colors: { ...(base.colors ?? {}), ...expand(UI_GROUPS, idx), ...extra },
    tokenColors: base.tokenColors ?? [],
    semanticTokenColors: base.semanticTokenColors ?? {},
  },
});

export const kabiroTheme = buildTheme("kabiro-light", "Kabiro Light", "vs", everforestLight, 0);
export const kabiroDarkTheme = buildTheme(
  "kabiro-dark",
  "Kabiro Dark",
  "vs-dark",
  everforestDark,
  1,
  { "editorWidget.background": "#171d1a", "editorWidget.border": "#2b3530" },
);

const kabiroTerminalTheme = expand(TERMINAL_GROUPS, 0);
const kabiroDarkTerminalTheme = expand(TERMINAL_GROUPS, 1);

export type KabiroThemeMode = "light" | "dark";
export interface KabiroThemeSync {
  readonly mode: KabiroThemeMode;
  readonly accent?: string;
  readonly surfaceRGB?: string;
}

const matchTrimmed = (v: unknown, re: RegExp) =>
  typeof v === "string" && re.test(v.trim()) ? v.trim() : undefined;
const buildSync = (
  mode: KabiroThemeMode,
  rawAccent: unknown,
  rawSurface: unknown,
): KabiroThemeSync => {
  const accent = matchTrimmed(rawAccent, /^#[0-9a-f]{3,8}$/i);
  const surfaceRGB = matchTrimmed(rawSurface, /^\d{1,3}\s+\d{1,3}\s+\d{1,3}$/);
  return { mode, ...(accent ? { accent } : {}), ...(surfaceRGB ? { surfaceRGB } : {}) };
};

export const kabiroTerminalThemeForMode = (
  mode: KabiroThemeMode,
  opts?: { accent?: string; transparent?: boolean },
) => ({
  ...(mode === "dark" ? kabiroDarkTerminalTheme : kabiroTerminalTheme),
  ...(opts?.accent ? { cursor: opts.accent } : {}),
  ...(opts?.transparent ? { background: "rgba(0, 0, 0, 0)" } : {}),
});

export const kabiroThemeIDForMode = (mode: KabiroThemeMode): string =>
  mode === "dark" ? kabiroDarkTheme.id : kabiroTheme.id;

export function parseKabiroThemeQuery(search: string): KabiroThemeSync {
  const p = new URLSearchParams(search);
  const q = p.get("theme");
  const mode: KabiroThemeMode =
    q === "dark" || q === "light"
      ? q
      : typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: dark)").matches
        ? "dark"
        : "light";
  return buildSync(mode, p.get("accent"), p.get("surface"));
}

export function parseKabiroThemeSyncMessage(v: unknown): KabiroThemeSync | undefined {
  if (!v || typeof v !== "object") return undefined;
  const r = v as { type?: unknown; theme?: unknown; accent?: unknown; surfaceRGB?: unknown };
  return r.type === "kabiro:set-theme" && (r.theme === "dark" || r.theme === "light")
    ? buildSync(r.theme, r.accent, r.surfaceRGB)
    : undefined;
}

export function applyKabiroThemeSurface(
  doc: Document,
  sync: KabiroThemeSync,
  embedded: boolean,
): void {
  const [root, dark] = [doc.documentElement, sync.mode === "dark"];
  root.dataset["kabiroTheme"] = sync.mode;
  root.dataset["kabiroEmbedded"] = embedded ? "true" : "false";
  root.style.setProperty("--kabiro-accent", sync.accent ?? (dark ? "#7ec4cc" : "#3f5e63"));
  root.style.setProperty(
    "--kabiro-surface-rgb",
    sync.surfaceRGB ?? (dark ? "20 27 25" : "250 250 247"),
  );
  root.style.setProperty("--kabiro-editor-rgb", dark ? "21 26 23" : "247 245 239");
}
