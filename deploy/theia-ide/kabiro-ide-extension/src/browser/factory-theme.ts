import everforestDark from "@shikijs/themes/everforest-dark";
import everforestLight from "@shikijs/themes/everforest-light";

const factoryLightColors: Record<string, string> = {
  ...(everforestLight.colors ?? {}),
  "editor.background": "#f7f5ef",
  "editor.foreground": "#1d211d",
  "editor.lineHighlightBackground": "#efede5",
  "editor.selectionBackground": "#cfdcd9",
  "editor.inactiveSelectionBackground": "#e2e7e2",
  "editorCursor.foreground": "#3f5e63",
  "editorLineNumber.foreground": "#616961",
  "editorLineNumber.activeForeground": "#1d211d",
  "editorBracketHighlight.foreground1": "#3f5e63",
  "editorBracketHighlight.foreground2": "#8c6d35",
  "editorBracketHighlight.foreground3": "#47735d",
  "editorBracketHighlight.foreground4": "#735b85",
  "editorBracketHighlight.foreground5": "#3f5e83",
  "editorBracketHighlight.foreground6": "#84453d",
  "editorIndentGuide.background1": "#e3e2da",
  "editorIndentGuide.activeBackground1": "#bcc5be",
  "editorStickyScroll.background": "#f1efe8",
  "editorStickyScrollHover.background": "#e8e7df",
  "breadcrumb.background": "#f7f5ef",
  "breadcrumb.foreground": "#616961",
  "breadcrumb.focusForeground": "#1d211d",
  "breadcrumb.activeSelectionForeground": "#3f5e63",
  "sideBar.background": "#efeee8",
  "sideBar.foreground": "#2a302a",
  "sideBar.border": "#deddd5",
  "sideBarSectionHeader.background": "#e9e8e1",
  "sideBarSectionHeader.foreground": "#1d211d",
  "activityBar.background": "#e9e8e1",
  "activityBar.foreground": "#3f5e63",
  "activityBar.inactiveForeground": "#616961",
  "activityBar.border": "#deddd5",
  "statusBar.background": "#e9e8e1",
  "statusBar.foreground": "#2a302a",
  "statusBar.border": "#deddd5",
  "statusBar.noFolderBackground": "#e9e8e1",
  "statusBar.noFolderForeground": "#2a302a",
  "panel.background": "#f7f5ef",
  "panel.border": "#deddd5",
  "panelTitle.activeForeground": "#1d211d",
  "panelTitle.inactiveForeground": "#616961",
  "panelTitle.activeBorder": "#3f5e63",
  "button.background": "#3f5e63",
  "button.foreground": "#f8f7f2",
  "button.hoverBackground": "#2e494d",
  "button.secondaryBackground": "#e7e6de",
  "button.secondaryForeground": "#1d211d",
  "input.background": "#fbfaf6",
  "input.foreground": "#1d211d",
  "input.border": "#d6d5cd",
  descriptionForeground: "#586058",
  "list.activeSelectionBackground": "#dce5e3",
  "list.activeSelectionForeground": "#183e44",
  "list.inactiveSelectionBackground": "#e6ebe9",
  "list.hoverBackground": "#e7e8e2",
  focusBorder: "#3f5e63",
  "terminal.background": "#f7f5ef",
  "terminal.foreground": "#1d211d",
  "terminalCursor.foreground": "#3f5e63",
  "terminal.selectionBackground": "#cfdcd9",
  "tab.activeBackground": "#f7f5ef",
  "tab.activeForeground": "#1d211d",
  "tab.inactiveBackground": "#efeee8",
  "tab.inactiveForeground": "#616961",
  "tab.border": "#deddd5",
  "editorGroupHeader.tabsBackground": "#efeee8",
  "editorGroupHeader.tabsBorder": "#deddd5",
  "menu.background": "#f7f5ef",
  "menu.foreground": "#1d211d",
  "menu.selectionBackground": "#dce5e3",
  "menu.border": "#d6d5cd",
  "dropdown.background": "#f7f5ef",
  "dropdown.border": "#d6d5cd",
};

const factoryDarkColors: Record<string, string> = {
  ...(everforestDark.colors ?? {}),
  "editor.background": "#151a17",
  "editor.foreground": "#e7ece7",
  "editor.lineHighlightBackground": "#1c231f",
  "editor.selectionBackground": "#284042",
  "editor.inactiveSelectionBackground": "#1f2c2a",
  "editorCursor.foreground": "#7ec4cc",
  "editorLineNumber.foreground": "#677269",
  "editorLineNumber.activeForeground": "#d7dfd8",
  "editorBracketHighlight.foreground1": "#7ec4cc",
  "editorBracketHighlight.foreground2": "#d8ba7c",
  "editorBracketHighlight.foreground3": "#79c99e",
  "editorBracketHighlight.foreground4": "#c7a3c9",
  "editorBracketHighlight.foreground5": "#82b4d9",
  "editorBracketHighlight.foreground6": "#f28b7e",
  "editorIndentGuide.background1": "#232b26",
  "editorIndentGuide.activeBackground1": "#394842",
  "editorStickyScroll.background": "#181e1b",
  "editorStickyScrollHover.background": "#202824",
  "breadcrumb.background": "#151a17",
  "breadcrumb.foreground": "#929d93",
  "breadcrumb.focusForeground": "#f3f5f1",
  "breadcrumb.activeSelectionForeground": "#7ec4cc",
  "sideBar.background": "#111613",
  "sideBar.foreground": "#d5ddd6",
  "sideBar.border": "#222a25",
  "sideBarSectionHeader.background": "#141a17",
  "sideBarSectionHeader.foreground": "#f3f5f1",
  "activityBar.background": "#0f1411",
  "activityBar.foreground": "#7ec4cc",
  "activityBar.inactiveForeground": "#7c887e",
  "activityBar.border": "#222a25",
  "statusBar.background": "#101512",
  "statusBar.foreground": "#c2cbc2",
  "statusBar.border": "#222a25",
  "statusBar.noFolderBackground": "#101512",
  "statusBar.noFolderForeground": "#c2cbc2",
  "panel.background": "#151a17",
  "panel.border": "#222a25",
  "panelTitle.activeForeground": "#f3f5f1",
  "panelTitle.inactiveForeground": "#889489",
  "panelTitle.activeBorder": "#7ec4cc",
  "button.background": "#3b6b70",
  "button.foreground": "#f3f5f1",
  "button.hoverBackground": "#4a8288",
  "button.secondaryBackground": "#1e2622",
  "button.secondaryForeground": "#e2e7e1",
  "input.background": "#1a201d",
  "input.foreground": "#f3f5f1",
  "input.border": "#2b3530",
  descriptionForeground: "#929d93",
  "list.activeSelectionBackground": "#213334",
  "list.activeSelectionForeground": "#f3f5f1",
  "list.inactiveSelectionBackground": "#1c2623",
  "list.hoverBackground": "#1c2420",
  focusBorder: "#7ec4cc",
  "terminal.background": "#151a17",
  "terminal.foreground": "#e7ece7",
  "terminalCursor.foreground": "#7ec4cc",
  "terminal.selectionBackground": "#284042",
  "tab.activeBackground": "#151a17",
  "tab.activeForeground": "#f3f5f1",
  "tab.inactiveBackground": "#111613",
  "tab.inactiveForeground": "#8b968c",
  "tab.border": "#222a25",
  "editorGroupHeader.tabsBackground": "#111613",
  "editorGroupHeader.tabsBorder": "#222a25",
  "menu.background": "#171d1a",
  "menu.foreground": "#e7ece7",
  "menu.selectionBackground": "#213334",
  "menu.border": "#2b3530",
  "dropdown.background": "#171d1a",
  "dropdown.border": "#2b3530",
  "editorWidget.background": "#171d1a",
  "editorWidget.border": "#2b3530",
};

// Warm Paper Factory Light paired with calm Everforest Light syntax tokens.
export const factoryTheme = {
  id: "factory-light",
  label: "Factory Light",
  uiTheme: "vs" as const,
  json: {
    semanticHighlighting: true,
    colors: factoryLightColors,
    tokenColors: everforestLight.tokenColors ?? [],
    semanticTokenColors: everforestLight.semanticTokenColors ?? {},
  },
};

// Deep Obsidian Factory Dark matching Factory's Liquid Glass tokens.css with calm syntax tokens.
export const factoryDarkTheme = {
  id: "factory-dark",
  label: "Factory Dark",
  uiTheme: "vs-dark" as const,
  json: {
    semanticHighlighting: true,
    colors: factoryDarkColors,
    tokenColors: everforestDark.tokenColors ?? [],
    semanticTokenColors: everforestDark.semanticTokenColors ?? {},
  },
};

// The minimal composition omits Theia's terminal extension and its CSS color registrations.
// xterm consumes the same palette directly, including readable ANSI colors on both canvases.
export const factoryTerminalTheme = {
  background: "#f7f5ef",
  foreground: "#1d211d",
  cursor: "#3f5e63",
  cursorAccent: "#f7f5ef",
  selectionBackground: "#cfdcd9",
  black: "#1d211d",
  red: "#84453d",
  green: "#47735d",
  yellow: "#7f6128",
  blue: "#3f5e83",
  magenta: "#735b85",
  cyan: "#3f5e63",
  white: "#616961",
  brightBlack: "#616961",
  brightRed: "#9a4f45",
  brightGreen: "#47735d",
  brightYellow: "#8c6d35",
  brightBlue: "#3f5e83",
  brightMagenta: "#735b85",
  brightCyan: "#315d64",
  brightWhite: "#1d211d",
};

export const factoryDarkTerminalTheme = {
  background: "#151a17",
  foreground: "#e7ece7",
  cursor: "#7ec4cc",
  cursorAccent: "#151a17",
  selectionBackground: "#284042",
  black: "#1c231f",
  red: "#f28b7e",
  green: "#79c99e",
  yellow: "#e7bc6c",
  blue: "#82b4d9",
  magenta: "#d699b6",
  cyan: "#7ec4cc",
  white: "#c2cbc2",
  brightBlack: "#7c887e",
  brightRed: "#f5a398",
  brightGreen: "#95d8b3",
  brightYellow: "#f0cc88",
  brightBlue: "#9cc7e6",
  brightMagenta: "#e2b2c8",
  brightCyan: "#9dd5dc",
  brightWhite: "#f3f5f1",
};

export type FactoryThemeMode = "light" | "dark";

export interface FactoryThemeSync {
  readonly mode: FactoryThemeMode;
  readonly accent?: string;
  readonly surfaceRGB?: string;
}

const HEX_COLOR = /^#[0-9a-f]{3,8}$/i;
const RGB_TRIPLET = /^\d{1,3}\s+\d{1,3}\s+\d{1,3}$/;

function validHex(value: unknown): string | undefined {
  return typeof value === "string" && HEX_COLOR.test(value.trim()) ? value.trim() : undefined;
}

function validRGBTriplet(value: unknown): string | undefined {
  return typeof value === "string" && RGB_TRIPLET.test(value.trim()) ? value.trim() : undefined;
}

export function factoryTerminalThemeForMode(
  mode: FactoryThemeMode,
  options?: { accent?: string; transparent?: boolean },
) {
  const base = mode === "dark" ? factoryDarkTerminalTheme : factoryTerminalTheme;
  return {
    ...base,
    ...(options?.accent ? { cursor: options.accent } : {}),
    ...(options?.transparent ? { background: "rgba(0, 0, 0, 0)" } : {}),
  };
}

export function factoryThemeIDForMode(mode: FactoryThemeMode): string {
  return mode === "dark" ? factoryDarkTheme.id : factoryTheme.id;
}

export function parseFactoryThemeQuery(search: string): FactoryThemeSync {
  const params = new URLSearchParams(search);
  const queryTheme = params.get("theme");
  const mode: FactoryThemeMode =
    queryTheme === "dark" || queryTheme === "light"
      ? queryTheme
      : typeof window !== "undefined" &&
          typeof window.matchMedia === "function" &&
          window.matchMedia("(prefers-color-scheme: dark)").matches
        ? "dark"
        : "light";
  const accent = validHex(params.get("accent"));
  const surfaceRGB = validRGBTriplet(params.get("surface"));
  return {
    mode,
    ...(accent ? { accent } : {}),
    ...(surfaceRGB ? { surfaceRGB } : {}),
  };
}

export function parseFactoryThemeMessage(value: unknown): FactoryThemeMode | undefined {
  return parseFactoryThemeSyncMessage(value)?.mode;
}

export function parseFactoryThemeSyncMessage(value: unknown): FactoryThemeSync | undefined {
  if (
    typeof value !== "object" ||
    value === null ||
    !("type" in value) ||
    value.type !== "factory:set-theme" ||
    !("theme" in value)
  )
    return undefined;
  const mode = value.theme === "dark" ? "dark" : value.theme === "light" ? "light" : undefined;
  if (!mode) return undefined;
  const record = value as { accent?: unknown; surfaceRGB?: unknown };
  const accent = validHex(record.accent);
  const surfaceRGB = validRGBTriplet(record.surfaceRGB);
  return {
    mode,
    ...(accent ? { accent } : {}),
    ...(surfaceRGB ? { surfaceRGB } : {}),
  };
}

export function applyFactoryThemeSurface(
  doc: Document,
  sync: FactoryThemeSync,
  embedded: boolean,
): void {
  const root = doc.documentElement;
  root.dataset["factoryTheme"] = sync.mode;
  root.dataset["factoryEmbedded"] = embedded ? "true" : "false";
  const defaultAccent = sync.mode === "dark" ? "#7ec4cc" : "#3f5e63";
  const defaultSurfaceRGB = sync.mode === "dark" ? "20 27 25" : "250 250 247";
  const defaultEditorRGB = sync.mode === "dark" ? "21 26 23" : "247 245 239";
  root.style.setProperty("--factory-accent", sync.accent ?? defaultAccent);
  root.style.setProperty("--factory-surface-rgb", sync.surfaceRGB ?? defaultSurfaceRGB);
  root.style.setProperty("--kabiro-editor-rgb", defaultEditorRGB);
}
