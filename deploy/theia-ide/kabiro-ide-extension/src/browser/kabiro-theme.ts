import everforestDark from "@shikijs/themes/everforest-dark";
import everforestLight from "@shikijs/themes/everforest-light";

type ColorEntry = readonly [key: string, light: string, dark: string];

const UI_PALETTE: readonly ColorEntry[] = [
  ["editor.background", "#f7f5ef", "#151a17"],
  ["editor.foreground", "#1d211d", "#e7ece7"],
  ["editor.lineHighlightBackground", "#efede5", "#1c231f"],
  ["editor.selectionBackground", "#cfdcd9", "#284042"],
  ["editor.inactiveSelectionBackground", "#e2e7e2", "#1f2c2a"],
  ["editorCursor.foreground", "#3f5e63", "#7ec4cc"],
  ["editorLineNumber.foreground", "#616961", "#677269"],
  ["editorLineNumber.activeForeground", "#1d211d", "#d7dfd8"],
  ["editorBracketHighlight.foreground1", "#3f5e63", "#7ec4cc"],
  ["editorBracketHighlight.foreground2", "#8c6d35", "#d8ba7c"],
  ["editorBracketHighlight.foreground3", "#47735d", "#79c99e"],
  ["editorBracketHighlight.foreground4", "#735b85", "#c7a3c9"],
  ["editorBracketHighlight.foreground5", "#3f5e83", "#82b4d9"],
  ["editorBracketHighlight.foreground6", "#84453d", "#f28b7e"],
  ["editorIndentGuide.background1", "#e3e2da", "#232b26"],
  ["editorIndentGuide.activeBackground1", "#bcc5be", "#394842"],
  ["editorStickyScroll.background", "#f1efe8", "#181e1b"],
  ["editorStickyScrollHover.background", "#e8e7df", "#202824"],
  ["breadcrumb.background", "#f7f5ef", "#151a17"],
  ["breadcrumb.foreground", "#616961", "#929d93"],
  ["breadcrumb.focusForeground", "#1d211d", "#f3f5f1"],
  ["breadcrumb.activeSelectionForeground", "#3f5e63", "#7ec4cc"],
  ["sideBar.background", "#efeee8", "#111613"],
  ["sideBar.foreground", "#2a302a", "#d5ddd6"],
  ["sideBar.border", "#deddd5", "#222a25"],
  ["sideBarSectionHeader.background", "#e9e8e1", "#141a17"],
  ["sideBarSectionHeader.foreground", "#1d211d", "#f3f5f1"],
  ["activityBar.background", "#e9e8e1", "#0f1411"],
  ["activityBar.foreground", "#3f5e63", "#7ec4cc"],
  ["activityBar.inactiveForeground", "#616961", "#7c887e"],
  ["activityBar.border", "#deddd5", "#222a25"],
  ["statusBar.background", "#e9e8e1", "#101512"],
  ["statusBar.foreground", "#2a302a", "#c2cbc2"],
  ["statusBar.border", "#deddd5", "#222a25"],
  ["statusBar.noFolderBackground", "#e9e8e1", "#101512"],
  ["statusBar.noFolderForeground", "#2a302a", "#c2cbc2"],
  ["panel.background", "#f7f5ef", "#151a17"],
  ["panel.border", "#deddd5", "#222a25"],
  ["panelTitle.activeForeground", "#1d211d", "#f3f5f1"],
  ["panelTitle.inactiveForeground", "#616961", "#889489"],
  ["panelTitle.activeBorder", "#3f5e63", "#7ec4cc"],
  ["button.background", "#3f5e63", "#3b6b70"],
  ["button.foreground", "#f8f7f2", "#f3f5f1"],
  ["button.hoverBackground", "#2e494d", "#4a8288"],
  ["button.secondaryBackground", "#e7e6de", "#1e2622"],
  ["button.secondaryForeground", "#1d211d", "#e2e7e1"],
  ["input.background", "#fbfaf6", "#1a201d"],
  ["input.foreground", "#1d211d", "#f3f5f1"],
  ["input.border", "#d6d5cd", "#2b3530"],
  ["descriptionForeground", "#586058", "#929d93"],
  ["list.activeSelectionBackground", "#dce5e3", "#213334"],
  ["list.activeSelectionForeground", "#183e44", "#f3f5f1"],
  ["list.inactiveSelectionBackground", "#e6ebe9", "#1c2623"],
  ["list.hoverBackground", "#e7e8e2", "#1c2420"],
  ["focusBorder", "#3f5e63", "#7ec4cc"],
  ["terminal.background", "#f7f5ef", "#151a17"],
  ["terminal.foreground", "#1d211d", "#e7ece7"],
  ["terminalCursor.foreground", "#3f5e63", "#7ec4cc"],
  ["terminal.selectionBackground", "#cfdcd9", "#284042"],
  ["tab.activeBackground", "#f7f5ef", "#151a17"],
  ["tab.activeForeground", "#1d211d", "#f3f5f1"],
  ["tab.inactiveBackground", "#efeee8", "#111613"],
  ["tab.inactiveForeground", "#616961", "#8b968c"],
  ["tab.border", "#deddd5", "#222a25"],
  ["editorGroupHeader.tabsBackground", "#efeee8", "#111613"],
  ["editorGroupHeader.tabsBorder", "#deddd5", "#222a25"],
  ["menu.background", "#f7f5ef", "#171d1a"],
  ["menu.foreground", "#1d211d", "#e7ece7"],
  ["menu.selectionBackground", "#dce5e3", "#213334"],
  ["menu.border", "#d6d5cd", "#2b3530"],
  ["dropdown.background", "#f7f5ef", "#171d1a"],
  ["dropdown.border", "#d6d5cd", "#2b3530"],
];

const TERMINAL_PALETTE: readonly ColorEntry[] = [
  ["background", "#f7f5ef", "#151a17"],
  ["foreground", "#1d211d", "#e7ece7"],
  ["cursor", "#3f5e63", "#7ec4cc"],
  ["cursorAccent", "#f7f5ef", "#151a17"],
  ["selectionBackground", "#cfdcd9", "#284042"],
  ["black", "#1d211d", "#1c231f"],
  ["red", "#84453d", "#f28b7e"],
  ["green", "#47735d", "#79c99e"],
  ["yellow", "#7f6128", "#e7bc6c"],
  ["blue", "#3f5e83", "#82b4d9"],
  ["magenta", "#735b85", "#d699b6"],
  ["cyan", "#3f5e63", "#7ec4cc"],
  ["white", "#616961", "#c2cbc2"],
  ["brightBlack", "#616961", "#7c887e"],
  ["brightRed", "#9a4f45", "#f5a398"],
  ["brightGreen", "#47735d", "#95d8b3"],
  ["brightYellow", "#8c6d35", "#f0cc88"],
  ["brightBlue", "#3f5e83", "#9cc7e6"],
  ["brightMagenta", "#735b85", "#e2b2c8"],
  ["brightCyan", "#315d64", "#9dd5dc"],
  ["brightWhite", "#1d211d", "#f3f5f1"],
];

const pickPalette = (entries: readonly ColorEntry[], idx: 1 | 2): Record<string, string> =>
  Object.fromEntries(entries.map((entry) => [entry[0], entry[idx]]));

const buildTheme = <T extends "vs" | "vs-dark">(
  id: string,
  label: string,
  uiTheme: T,
  base: typeof everforestLight,
  idx: 1 | 2,
  extra?: Record<string, string>,
) => ({
  id,
  label,
  uiTheme,
  json: {
    semanticHighlighting: true,
    colors: { ...(base.colors ?? {}), ...pickPalette(UI_PALETTE, idx), ...extra },
    tokenColors: base.tokenColors ?? [],
    semanticTokenColors: base.semanticTokenColors ?? {},
  },
});

// Warm Paper Kabiro Light and Deep Obsidian Kabiro Dark paired with calm Everforest syntax tokens.
export const kabiroTheme = buildTheme("kabiro-light", "Kabiro Light", "vs", everforestLight, 1);
export const kabiroDarkTheme = buildTheme(
  "kabiro-dark",
  "Kabiro Dark",
  "vs-dark",
  everforestDark,
  2,
  {
    "editorWidget.background": "#171d1a",
    "editorWidget.border": "#2b3530",
  },
);

// The minimal composition omits Theia's terminal extension and its CSS color registrations.
// xterm consumes the same palette directly, including readable ANSI colors on both canvases.
export const kabiroTerminalTheme = pickPalette(TERMINAL_PALETTE, 1);
export const kabiroDarkTerminalTheme = pickPalette(TERMINAL_PALETTE, 2);

export type KabiroThemeMode = "light" | "dark";

export interface KabiroThemeSync {
  readonly mode: KabiroThemeMode;
  readonly accent?: string;
  readonly surfaceRGB?: string;
}

const matchTrimmed = (value: unknown, pattern: RegExp) =>
  typeof value === "string" && pattern.test(value.trim()) ? value.trim() : undefined;
const HEX_COLOR = /^#[0-9a-f]{3,8}$/i;
const RGB_TRIPLET = /^\d{1,3}\s+\d{1,3}\s+\d{1,3}$/;

const buildSync = (
  mode: KabiroThemeMode,
  rawAccent: unknown,
  rawSurface: unknown,
): KabiroThemeSync => {
  const accent = matchTrimmed(rawAccent, HEX_COLOR);
  const surfaceRGB = matchTrimmed(rawSurface, RGB_TRIPLET);
  return { mode, ...(accent ? { accent } : {}), ...(surfaceRGB ? { surfaceRGB } : {}) };
};

export function kabiroTerminalThemeForMode(
  mode: KabiroThemeMode,
  options?: { accent?: string; transparent?: boolean },
) {
  return {
    ...(mode === "dark" ? kabiroDarkTerminalTheme : kabiroTerminalTheme),
    ...(options?.accent ? { cursor: options.accent } : {}),
    ...(options?.transparent ? { background: "rgba(0, 0, 0, 0)" } : {}),
  };
}

export const kabiroThemeIDForMode = (mode: KabiroThemeMode): string =>
  mode === "dark" ? kabiroDarkTheme.id : kabiroTheme.id;

export function parseKabiroThemeQuery(search: string): KabiroThemeSync {
  const params = new URLSearchParams(search);
  const q = params.get("theme");
  const mode: KabiroThemeMode =
    q === "dark" || q === "light"
      ? q
      : typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: dark)").matches
        ? "dark"
        : "light";
  return buildSync(mode, params.get("accent"), params.get("surface"));
}

export const parseKabiroThemeMessage = (value: unknown): KabiroThemeMode | undefined =>
  parseKabiroThemeSyncMessage(value)?.mode;

export function parseKabiroThemeSyncMessage(value: unknown): KabiroThemeSync | undefined {
  if (
    typeof value !== "object" ||
    value === null ||
    !("type" in value) ||
    value.type !== "kabiro:set-theme" ||
    !("theme" in value)
  )
    return undefined;
  if (value.theme !== "dark" && value.theme !== "light") return undefined;
  const record = value as { accent?: unknown; surfaceRGB?: unknown };
  return buildSync(value.theme, record.accent, record.surfaceRGB);
}

export function applyKabiroThemeSurface(
  doc: Document,
  sync: KabiroThemeSync,
  embedded: boolean,
): void {
  const root = doc.documentElement;
  const dark = sync.mode === "dark";
  root.dataset["kabiroTheme"] = sync.mode;
  root.dataset["kabiroEmbedded"] = embedded ? "true" : "false";
  root.style.setProperty("--kabiro-accent", sync.accent ?? (dark ? "#7ec4cc" : "#3f5e63"));
  root.style.setProperty(
    "--kabiro-surface-rgb",
    sync.surfaceRGB ?? (dark ? "20 27 25" : "250 250 247"),
  );
  root.style.setProperty("--kabiro-editor-rgb", dark ? "21 26 23" : "247 245 239");
}
