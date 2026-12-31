import { formatShortcut } from "@ui-sdk/solid/shortcuts";
import { Show } from "solid-js";
import { t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Icon, type IconName } from "../../app/ui/icon";
import { readStorageJSON, writeStorageJSON } from "../../shared/browser-storage";
import {
  type DiffScope,
  type IDEPrefs,
  IDETinyBtn,
  type OpenEditorTab,
  useIDE,
} from "./ide-chrome";
import { baseName, type WorkspaceIDEClient } from "./ide-client";
import type { IDECommandAction } from "./ide-quick-open";

export type DiffPayload = {
  readonly original: string;
  readonly modified?: string;
  readonly readOnly: boolean;
  readonly label: string;
  readonly scope?: DiffScope | undefined;
};

export const DEFAULT_PREFS: IDEPrefs = {
  sidebarOpen: false,
  sidebarWidth: 264,
  consoleHeight: 230,
  wordWrap: false,
  autoSave: true,
  formatOnSave: false,
  fontSize: 13,
  tabSize: 2,
  insertSpaces: true,
};
export const PREFS_KEY = "kabiro:ide-prefs:v1";
export const TABS_PREFIX = "kabiro:ide-tabs:";
export const COMPANION_WIDTH_KEY = "kabiro:ide-companion-width:v1";

export const readJSON = <T,>(key: string, fallback: T): T =>
  readStorageJSON<T>(key, (raw) => (raw && typeof raw === "object" ? (raw as T) : undefined)) ??
  fallback;

export const writeJSON = (key: string, v: unknown) => writeStorageJSON(key, v);

export function clampPrefs(s: Partial<IDEPrefs>): IDEPrefs {
  const num = (v: unknown, min: number, max: number, d: number) =>
    typeof v === "number" ? Math.min(max, Math.max(min, v)) : d;
  const bool = (v: unknown, d: boolean) => (typeof v === "boolean" ? v : d);
  return {
    sidebarOpen: bool(s.sidebarOpen, DEFAULT_PREFS.sidebarOpen),
    sidebarWidth: num(s.sidebarWidth, 180, 440, DEFAULT_PREFS.sidebarWidth),
    consoleHeight: num(s.consoleHeight, 140, 540, DEFAULT_PREFS.consoleHeight),
    wordWrap: bool(s.wordWrap, DEFAULT_PREFS.wordWrap),
    autoSave: bool(s.autoSave, DEFAULT_PREFS.autoSave),
    formatOnSave: bool(s.formatOnSave, DEFAULT_PREFS.formatOnSave),
    fontSize: num(s.fontSize, 11, 20, DEFAULT_PREFS.fontSize),
    tabSize: s.tabSize === 4 ? 4 : 2,
    insertSpaces: bool(s.insertSpaces, DEFAULT_PREFS.insertSpaces),
  };
}

export async function resolveDiffPayload(
  c: WorkspaceIDEClient,
  path: string,
  scope: DiffScope,
  headCache: Map<string, string>,
  baseSha?: string,
  deleted = false,
  ownsScope: () => boolean = () => true,
): Promise<DiffPayload> {
  const originalRef = scope === "base" ? baseSha || "HEAD" : "HEAD";
  const show = async (ref: string) => {
    const cached = ref === "HEAD" ? headCache.get(path) : undefined;
    if (cached !== undefined) return cached;
    try {
      const r = await c.gitShow(path, ref);
      if (ref === "HEAD" && ownsScope()) headCache.set(path, r.content);
      return r.content;
    } catch {
      return "";
    }
  };
  const originalContent = async () => {
    if (scope !== "unstaged") return show(originalRef);
    const index = await c
      .gitShow(path, ":0:")
      .then((r) => (r.exists === false ? undefined : r.content))
      .catch(() => undefined);
    return index ?? show(originalRef);
  };
  if (deleted)
    return {
      original: await originalContent(),
      modified: "",
      readOnly: true,
      label: "Deleted",
      scope,
    };
  if (scope === "staged" || scope === "base") {
    const [original, modified] = await Promise.all([
      show(originalRef),
      show(scope === "staged" ? ":0:" : "HEAD"),
    ]);
    return {
      original,
      modified,
      readOnly: true,
      label: scope === "staged" ? "Staged" : "Branch",
      scope,
    };
  }
  if (scope === "unstaged") {
    return { original: await originalContent(), readOnly: false, label: "Diff", scope };
  }
  return { original: await show("HEAD"), readOnly: false, label: "Diff", scope };
}

export const applyDiff = (tab: OpenEditorTab, d: DiffPayload): OpenEditorTab => ({
  ...tab,
  diff: d,
});

export const clearDiff = (tab: OpenEditorTab): OpenEditorTab => ({
  ...tab,
  diff: undefined,
});

export function buildIDECommands(opts: {
  prefs: IDEPrefs;
  splitOpen: boolean;
  hasActiveFile: boolean;
  hasLocalIDE: boolean;
  patchPrefs: (patch: Partial<IDEPrefs>) => void;
  addActiveFileToChat: () => void;
  formatDocument: () => void;
  openWorkspaceSymbols: () => void;
  cycleIndent: () => void;
  toggleSplit: () => void;
  toggleDiff: () => void;
  toggleConsole: () => void;
  gitFetch: () => void;
  reloadActiveFile: () => void;
  restartLsp: () => void;
  openLocalIDE?: (() => void) | undefined;
}): IDECommandAction[] {
  const { prefs, patchPrefs } = opts;
  const rows: Array<readonly [string, string, string, IconName, () => void, string?]> = [
    ...(opts.hasActiveFile
      ? [
          [
            "add-file-to-chat",
            "Agent",
            t("workspace.ideAgentAddFileToChat"),
            "agent",
            opts.addActiveFileToChat,
            formatShortcut("mod+l"),
          ] as const,
        ]
      : []),
    ["format", "Editor", t("workspace.ideFormatDocument"), "code", opts.formatDocument],
    [
      "workspace-symbols",
      "Navigation",
      t("workspace.ideGoToWorkspaceSymbolPlaceholder"),
      "search",
      opts.openWorkspaceSymbols,
      formatShortcut("mod+t"),
    ],
    [
      "toggle-format-on-save",
      "Editor",
      `${t("workspace.ideFormatOnSave")}: ${prefs.formatOnSave ? "On" : "Off"}`,
      "check",
      () => patchPrefs({ formatOnSave: !prefs.formatOnSave }),
    ],
    [
      "toggle-wrap",
      "Editor",
      t("workspace.ideWordWrap"),
      "divider",
      () => patchPrefs({ wordWrap: !prefs.wordWrap }),
    ],
    [
      "cycle-indent",
      "Editor",
      `Indentation (${prefs.insertSpaces ? `Spaces: ${prefs.tabSize}` : `Tabs: ${prefs.tabSize}`})`,
      "code",
      opts.cycleIndent,
    ],
    [
      "font-inc",
      "Editor",
      "Zoom In (Increase Font Size)",
      "plus",
      () => patchPrefs({ fontSize: Math.min(20, prefs.fontSize + 1) }),
    ],
    [
      "font-dec",
      "Editor",
      "Zoom Out (Decrease Font Size)",
      "minus",
      () => patchPrefs({ fontSize: Math.max(11, prefs.fontSize - 1) }),
    ],
    [
      "font-reset",
      "Editor",
      "Reset Font Size (13px)",
      "refresh",
      () => patchPrefs({ fontSize: 13 }),
    ],
    [
      "toggle-split",
      "View",
      t(opts.splitOpen ? "workspace.ideCloseSplit" : "workspace.ideSplitEditor"),
      "columns",
      opts.toggleSplit,
    ],
    ["toggle-diff", "Git", t("workspace.ideCompareWithHead"), "git-diff", opts.toggleDiff],
    [
      "toggle-terminal",
      "Terminal",
      t("workspace.ideToggleConsole"),
      "terminal",
      opts.toggleConsole,
      formatShortcut("ctrl+`"),
    ],
    ["git-fetch", "Git", "Fetch from origin", "git-branch", opts.gitFetch],
    ["reload-file", "File", "Reload active file from disk", "refresh", opts.reloadActiveFile],
    ["restart-lsp", "LSP", "Restart language servers", "refresh", opts.restartLsp],
    ...(opts.hasLocalIDE && opts.openLocalIDE
      ? [
          [
            "open-local-ide",
            "Remote",
            t("workspace.localAgentTitle"),
            "monitor",
            opts.openLocalIDE,
          ] as const,
        ]
      : []),
  ];
  return rows.map(([id, category, label, icon, run, shortcut]) => ({
    id,
    category,
    label,
    icon,
    ...(shortcut ? { shortcut } : {}),
    run,
  }));
}

export function ResizeHandle(props: {
  orientation: "vertical" | "horizontal";
  label: string;
  hidden?: boolean | undefined;
  tinted?: boolean | undefined;
  class?: string | undefined;
  onPointerDown: (e: PointerEvent) => void;
  onDblClick: () => void;
  onStep?: ((delta: -1 | 1) => void) | undefined;
}) {
  const isVert = () => props.orientation === "vertical";
  return (
    <hr
      tabindex={props.hidden ? -1 : 0}
      hidden={props.hidden}
      aria-orientation={props.orientation}
      aria-label={props.label}
      class={
        isVert()
          ? `relative m-0 grid h-auto w-1.5 flex-none touch-none cursor-col-resize place-items-center border-0 outline-none after:h-9 after:w-0.5 after:rounded-pill after:transition-[background-color,height] hover:after:h-14 focus-visible:after:h-14 focus-visible:after:bg-river-deep [&[hidden]]:hidden ${props.tinted ? "bg-line-subtle/40 after:bg-line-strong/50 hover:after:bg-river-deep" : "bg-transparent after:bg-transparent hover:after:bg-river-deep/70"} ${props.class ?? ""}`
          : `relative m-0 grid h-1.5 w-full flex-none touch-none cursor-row-resize place-items-center border-0 bg-transparent outline-none after:h-0.5 after:w-10 after:rounded-pill after:bg-transparent after:transition-[background-color,width] hover:after:w-16 hover:after:bg-river-deep/70 focus-visible:after:w-16 focus-visible:after:bg-river-deep [&[hidden]]:hidden ${props.class ?? ""}`
      }
      onPointerDown={(e) => props.onPointerDown(e)}
      onDblClick={() => props.onDblClick()}
      onKeyDown={(e) => {
        if (!props.onStep) return;
        if (e.key === (isVert() ? "ArrowLeft" : "ArrowDown")) {
          e.preventDefault();
          props.onStep(-1);
        } else if (e.key === (isVert() ? "ArrowRight" : "ArrowUp")) {
          e.preventDefault();
          props.onStep(1);
        }
      }}
    />
  );
}

export function EmptyIDEState(props: {
  message: string;
  subtext?: string | undefined;
  loading?: boolean | undefined;
  error: string;
  onConfigureRuntime?: (() => void) | undefined;
  onRetry?: (() => void) | undefined;
}) {
  return (
    <div
      class="empty-workspace flex min-h-0 flex-1 flex-col items-center justify-center gap-3 bg-subpane p-6 text-center text-ink-muted"
      role="status"
    >
      <Show when={props.loading && !props.error}>
        <span
          class="size-5 animate-spin rounded-full border-2 border-line-strong border-t-river-deep"
          aria-hidden="true"
        />
      </Show>
      <p class="m-0 max-w-md text-sm font-medium text-ink [overflow-wrap:anywhere]">
        {props.error || props.message}
      </p>
      <Show when={props.subtext && !props.error}>
        <p class="m-0 max-w-md font-mono text-2xs text-ink-faint">{props.subtext}</p>
      </Show>
      <Show when={props.error}>
        <div class="flex flex-wrap items-center justify-center gap-2">
          <Show
            when={
              props.onConfigureRuntime &&
              /system\.json|actor-template\.json|workspace start|workspace could not start/i.test(
                props.error,
              )
            }
          >
            <Button variant="primary" size="md" onClick={() => props.onConfigureRuntime?.()}>
              {t("workspace.ideConfigureWithAssistant")}
            </Button>
          </Show>
          <Show when={props.onRetry}>
            <Button variant="quiet" size="md" onClick={() => props.onRetry?.()}>
              {t("common.retry")}
            </Button>
          </Show>
        </div>
      </Show>
    </div>
  );
}

export function IDEStatusBar(props: {
  writerBadge: { dot: string; label: string };
  errorCount: number;
  warningCount: number;
  failedProcessCount: number;
  activeLang: { label: string; lspId?: string | undefined } | undefined;
  onOpenGit: () => void;
  onOpenProblems: () => void;
  onOpenServices: () => void;
  onGoToLine: () => void;
  onCycleIndent: () => void;
  onRestartLsp: (lspId: string) => void;
}) {
  const ide = useIDE();
  const lspSuffix = (id?: string) => {
    const st = id ? ide.state.lspStatuses[id] : undefined;
    return st === "ready"
      ? " · LSP"
      : st === "connecting"
        ? " · LSP…"
        : st === "unavailable"
          ? " · LSP ⚠"
          : "";
  };

  return (
    <footer class="flex h-6 flex-none items-center justify-between gap-2 overflow-hidden border-t border-line-subtle bg-subpane px-2 font-mono text-2xs text-ink-muted">
      <div class="flex min-w-0 items-center gap-1.5 overflow-hidden">
        <span class="flex flex-none items-center gap-1.5 px-1">
          <span class={`size-1.5 rounded-full ${props.writerBadge.dot}`} />
          <span class="hidden sm:inline">{props.writerBadge.label}</span>
        </span>
        <Show when={ide.gitStatus()?.branch}>
          {(br) => (
            <IDETinyBtn
              tip={t("workspace.ideSourceControl")}
              class="max-w-[160px] gap-1 tabular-nums [&_svg]:size-3"
              onClick={() => props.onOpenGit()}
            >
              <Icon name="git-branch" />
              <span class="truncate">{br()}</span>
              <Show when={(ide.gitStatus()?.ahead ?? 0) > 0}>
                <span class="text-river-deep">↑{ide.gitStatus()?.ahead}</span>
              </Show>
              <Show when={(ide.gitStatus()?.behind ?? 0) > 0}>
                <span class="text-warning">↓{ide.gitStatus()?.behind}</span>
              </Show>
            </IDETinyBtn>
          )}
        </Show>
        <IDETinyBtn
          tip={t("workspace.ideProblems")}
          class="flex-none gap-1.5 tabular-nums [&_svg]:size-3"
          onClick={() => props.onOpenProblems()}
        >
          <span
            class={["inline-flex items-center gap-0.5", props.errorCount > 0 ? "text-danger" : ""]}
          >
            <Icon name="x-circle" />
            <span>{props.errorCount}</span>
          </span>
          <span
            class={[
              "inline-flex items-center gap-0.5",
              props.warningCount > 0 ? "text-warning" : "",
            ]}
          >
            <Icon name="warning" />
            <span>{props.warningCount}</span>
          </span>
        </IDETinyBtn>
      </div>
      <div class="flex min-w-0 flex-none items-center gap-1 tabular-nums">
        <Show when={ide.activePath()}>
          <IDETinyBtn tip="Go to line" onClick={() => props.onGoToLine()}>
            Ln {ide.state.cursor.line}, Col {ide.state.cursor.column}
          </IDETinyBtn>
        </Show>
        <IDETinyBtn
          tip="Cycle indentation"
          class="hidden md:inline-flex"
          onClick={() => props.onCycleIndent()}
        >
          {ide.prefs.insertSpaces
            ? t("workspace.ideIndentSpaces", { count: ide.prefs.tabSize })
            : t("workspace.ideIndentTabs", { count: ide.prefs.tabSize })}
        </IDETinyBtn>
        <Show when={ide.canWrite()}>
          <IDETinyBtn
            tip={t(ide.prefs.autoSave ? "workspace.ideAutoSaveOn" : "workspace.ideAutoSaveOff")}
            class={`hidden sm:inline-flex ${ide.prefs.autoSave ? "" : "text-warning"}`}
            onClick={() => {
              const next = !ide.prefs.autoSave;
              ide.patchPrefs({ autoSave: next });
              if (next)
                for (const tab of ide.state.tabs)
                  if (tab.kind === "file" && tab.dirty) void ide.saveFile(tab.path);
            }}
          >
            {t(ide.prefs.autoSave ? "workspace.ideAutoSaveOn" : "workspace.ideAutoSaveOff")}
          </IDETinyBtn>
        </Show>
        <Show when={props.activeLang}>
          {(lang) => {
            const unavail = () =>
              Boolean(lang().lspId && ide.state.lspStatuses[lang().lspId ?? ""] === "unavailable");
            return (
              <IDETinyBtn
                tip={
                  lang().lspId
                    ? unavail()
                      ? "Language server unavailable — click to restart"
                      : "Click to restart language server"
                    : baseName(ide.activePath() ?? "")
                }
                class={`hidden sm:inline-flex ${unavail() ? "text-warning" : ""}`}
                onClick={() => lang().lspId && props.onRestartLsp(lang().lspId as string)}
              >
                {lang().label}
                {lspSuffix(lang().lspId)}
              </IDETinyBtn>
            );
          }}
        </Show>
        <IDETinyBtn
          tip={
            props.failedProcessCount > 0
              ? `${props.failedProcessCount} service(s) failed — view logs`
              : t("workspace.ideServices")
          }
          class={`gap-1 ${props.failedProcessCount > 0 ? "text-danger" : ""}`}
          onClick={() => props.onOpenServices()}
        >
          <Show when={props.failedProcessCount > 0}>
            <span class="size-1.5 rounded-full bg-danger" aria-hidden="true" />
          </Show>
          <span>
            {t("workspace.ideServices")} (
            {ide.state.processes.filter((p) => p.state === "running").length}/
            {ide.state.processes.length})
          </span>
        </IDETinyBtn>
      </div>
    </footer>
  );
}
