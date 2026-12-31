import type { JSX } from "@solidjs/web";
import { formatShortcut } from "@ui-sdk/solid/shortcuts";
import type * as MonacoNS from "monaco-editor";
import { createContext, For, Show, useContext } from "solid-js";
import type { ContextItem } from "#domain/conversation";
import { t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { KBD_CLASS } from "../../app/ui/client";
import { Icon, type IconName } from "../../app/ui/icon";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../../app/ui/menu";
import type {
  GitGutterHunks,
  RuntimeProcess,
  SourceEntry,
  WorkspaceGitStatus,
  WorkspaceIDEClient,
} from "./ide-client";
import type { ConsoleTab } from "./ide-console";
import type { IDEDiagnostic } from "./ide-lsp";
import type { QuickOpenMode } from "./ide-quick-open";
import type { IDEThemeMode } from "./ide-theme";
import type { DiffPayload } from "./ide-workspace-ui";

export type IDEPrefs = {
  sidebarOpen: boolean;
  sidebarWidth: number;
  consoleHeight: number;
  wordWrap: boolean;
  autoSave: boolean;
  formatOnSave: boolean;
  fontSize: number;
  tabSize: number;
  insertSpaces: boolean;
};

export type OpenEditorTab = {
  readonly id: string;
  readonly kind: "file" | "diff";
  readonly path: string;
  readonly version: string;
  readonly dirty: boolean;
  readonly binary: boolean;
  readonly loadState: "unloaded" | "loading" | "ready" | "failed";
  readonly saving: boolean;
  readonly conflict: boolean;
  readonly autoOpened?: boolean | undefined;
  readonly previewOpen?: boolean | undefined;
  readonly error?: string | undefined;
  readonly diff?: DiffPayload | undefined;
};

export type EditorHandle = {
  readonly format: () => Promise<void>;
  readonly goToLine: () => void;
  readonly jumpTo: (tabId: string, line: number, column?: number) => void;
  readonly navigateDiff: (dir: "next" | "previous") => void;
  readonly getCursor: () => { line: number; column: number } | undefined;
  readonly evictViewState: (tabId: string) => void;
};

export type DiffScope = "staged" | "unstaged" | "working" | "base";

export type IDEWorkspaceState = {
  tabs: OpenEditorTab[];
  primaryTabIds: string[];
  secondaryTabIds: string[];
  primaryTabId: string | undefined;
  secondaryTabId: string | undefined;
  focusedPane: "primary" | "secondary";
  splitOpen: boolean;
  splitRatio: number;
  pendingDiscardTabId: string | undefined;
  navHistory: Array<{ readonly path: string; readonly line: number; readonly column: number }>;
  navIndex: number;
  mruPaths: string[];
  gutterHunks: Record<string, GitGutterHunks>;
  packageScripts: Record<string, string>;
  directoryEntries: Record<string, SourceEntry[]>;
  cursor: {
    readonly line: number;
    readonly column: number;
  };
  processes: RuntimeProcess[];
  processStatus: string | null;
  diagnostics: IDEDiagnostic[];
  lspStatuses: Record<string, "connecting" | "ready" | "unavailable">;
  consoleOpen: boolean;
  consoleTab: ConsoleTab;
  consoleMaximized: boolean;
  focusedService: string | undefined;
  quickOpenVisible: boolean;
  quickOpenMode: QuickOpenMode;
  searchFocusNonce: number;
  searchSeed: string;
  themeRevision: number;
  refreshToken: number;
  dirtyDirs?: { readonly seq: number; readonly dirs: readonly string[] } | undefined;
  revealRequest: { readonly seq: number; readonly path: string } | undefined;
  agentDraftRequest:
    | {
        readonly seq: number;
        readonly text: string;
        readonly contextItem?: ContextItem | undefined;
      }
    | undefined;
};

export type IDEContextValue = {
  readonly client: WorkspaceIDEClient;
  readonly monaco: () => typeof MonacoNS | undefined;
  readonly state: IDEWorkspaceState;
  readonly patchState: (partial: Partial<IDEWorkspaceState>) => void;
  readonly prefs: IDEPrefs;
  readonly patchPrefs: (partial: Partial<IDEPrefs>) => void;
  readonly theme: () => IDEThemeMode;
  readonly canWrite: () => boolean;
  readonly runtimeReady: () => boolean;
  readonly gitStatus: () => WorkspaceGitStatus | undefined;
  readonly refreshGit: () => Promise<void>;
  readonly mutateGit: WorkspaceIDEClient["gitMutate"];
  readonly ensureModel: (path: string) => MonacoNS.editor.ITextModel | undefined;
  readonly loadDirectory: (path: string) => Promise<SourceEntry[]>;
  readonly gitModifiedPaths: () => ReadonlySet<string>;
  readonly dirtyPaths: () => ReadonlySet<string>;
  readonly activePath: () => string | undefined;
  readonly getContent: (path: string) => string;
  readonly registerHandle: (pane: "primary" | "secondary", h: EditorHandle | undefined) => void;
  readonly selectPaneTab: (pane: "primary" | "secondary", tabId: string) => void;
  readonly openFile: (
    path: string,
    beside?: boolean,
    opts?: {
      line?: number;
      column?: number;
      openDiff?: boolean;
      diffScope?: DiffScope;
      deleted?: boolean;
      skipRecord?: boolean;
      autoOpened?: boolean;
      previewOpen?: boolean;
    },
  ) => Promise<void>;
  readonly openTabBeside: (tabId: string) => void;
  readonly openCommitFileDiff: (
    path: string,
    parentSha: string,
    commitSha: string,
    status: string,
    oldPath?: string,
  ) => Promise<void>;
  readonly navigateHistory: (delta: -1 | 1) => void;
  readonly closeTab: (tabId: string, pane?: "primary" | "secondary") => void;
  readonly saveAndCloseTab: (tabId: string, pane: "primary" | "secondary") => void;
  readonly forceCloseTab: (tabId: string, pane?: "primary" | "secondary") => void;
  readonly closeTabs: (pane: "primary" | "secondary", ids: readonly string[]) => void;
  readonly reorderTab: (pane: "primary" | "secondary", fromTabId: string, toTabId: string) => void;
  readonly toggleSplit: () => void;
  readonly toggleSidebar: () => void;
  readonly toggleTabPreview: (tabId: string) => void;
  readonly toggleDiff: (tabId: string) => Promise<void>;
  readonly saveFile: (path: string, forceOverwrite?: boolean) => Promise<boolean>;
  readonly reloadFile: (path: string) => Promise<void>;
  readonly setSelectionText: (text: string) => void;
  readonly askCoding: (path: string, startLine: number, endLine: number, snippet: string) => void;
  readonly addFileToChat: (path: string) => void;
  readonly openQuickOpen: (mode?: QuickOpenMode) => void;
  readonly revealInExplorer: (path: string) => void;
  readonly copyPath: (path: string) => void;
  readonly onFileMutated: (
    kind: "rename" | "delete" | "create",
    path: string,
    nextPath?: string,
  ) => void;
  readonly onFilesReplaced: (paths: readonly string[]) => void;
  readonly showNotice: (msg: string, tone?: "info" | "success" | "error") => void;
  readonly openAgentWithPrompt: (prompt?: string) => void;
  readonly openPreview: (process: string, label: string) => void;
};

export const IDEContext = createContext<IDEContextValue>();
export const useIDE = () => useContext(IDEContext);

export function IDEIconBtn(props: {
  icon: IconName;
  label: string;
  tip?: string | undefined;
  kbd?: string | undefined;
  size?: "2xs" | "xs" | "sm" | undefined;
  active?: boolean | undefined;
  pressed?: boolean | undefined;
  disabled?: boolean | undefined;
  class?: string | undefined;
  type?: "button" | "submit" | undefined;
  onClick?: ((e: MouseEvent) => void) | undefined;
}) {
  return (
    <Button
      type={props.type ?? "button"}
      variant="icon"
      size={props.size ?? "xs"}
      disabled={Boolean(props.disabled)}
      aria-label={props.label}
      aria-pressed={props.pressed !== undefined ? (props.pressed ? "true" : "false") : undefined}
      data-tip={props.tip ?? props.label}
      data-tip-kbd={props.kbd}
      data-tip-speed="quick"
      class={`${props.active ? "bg-accent text-river-deep" : ""} ${props.class ?? ""}`.trim()}
      {...(props.onClick ? { onClick: props.onClick } : {})}
    >
      <Icon name={props.icon} />
    </Button>
  );
}

export function IDETinyBtn(props: {
  tip?: string | undefined;
  kbd?: string | undefined;
  active?: boolean | undefined;
  pressed?: boolean | undefined;
  disabled?: boolean | undefined;
  class?: string | undefined;
  onClick: () => void;
  children: JSX.Element;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="2xs"
      disabled={Boolean(props.disabled)}
      aria-pressed={props.pressed !== undefined ? (props.pressed ? "true" : "false") : undefined}
      data-tip={props.tip}
      data-tip-kbd={props.kbd}
      data-tip-speed="quick"
      class={`h-5 rounded-xs px-1.5 font-mono text-3xs font-normal ${props.active ? "bg-accent text-river-deep" : ""} ${props.class ?? ""}`}
      onClick={props.onClick}
    >
      {props.children}
    </Button>
  );
}

export function IDEPanelHeader(props: { title: string; actions?: JSX.Element }) {
  return (
    <div class="flex h-9 flex-none items-center justify-between gap-2 border-b border-line-subtle px-2.5">
      <span class="min-w-0 truncate font-mono text-2xs font-semibold uppercase tracking-[var(--tracking-wide)] text-ink-faint">
        {props.title}
      </span>
      <div class="flex flex-none items-center gap-0.5">{props.actions}</div>
    </div>
  );
}

export function InlineConfirm(props: {
  confirmLabel: string;
  cancelLabel?: string | undefined;
  disabled?: boolean | undefined;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <span class="inline-flex flex-none items-center gap-0.5">
      <Button
        variant="danger"
        size="2xs"
        disabled={Boolean(props.disabled)}
        class="h-5 px-1.5 text-3xs"
        onClick={(e) => {
          e.stopPropagation();
          props.onConfirm();
        }}
      >
        {props.confirmLabel}
      </Button>
      <Button
        variant="icon"
        size="2xs"
        aria-label={props.cancelLabel ?? t("common.cancel")}
        onClick={(e) => {
          e.stopPropagation();
          props.onCancel();
        }}
      >
        <Icon name="close" />
      </Button>
    </span>
  );
}

export type IDEChromeState = {
  readonly ready: boolean;
  readonly activeFile: string | undefined;
  readonly livePreviewLabel?: string | undefined;
  readonly livePreviewTargets?: readonly { label: string; open: () => void }[] | undefined;
  readonly failedServiceLabel?: string | undefined;
  readonly sidebarOpen: boolean;
  readonly consoleOpen: boolean;
  readonly openQuickOpen: () => void;
  readonly openLivePreview?: (() => void) | undefined;
  readonly openFailedServiceLogs?: (() => void) | undefined;
  readonly openLocalIDE?: (() => void) | undefined;
  readonly toggleSidebar: () => void;
  readonly toggleConsole: () => void;
};

export function IDEChromeCenterPill(props: {
  chrome: IDEChromeState | undefined;
  maxWidthClass?: string | undefined;
}) {
  return (
    <Show when={props.chrome?.ready ? props.chrome : undefined}>
      {(c) => (
        <Button
          variant="pill"
          size="xs"
          aria-label={t("workspace.ideQuickOpen")}
          data-tip={t("workspace.ideQuickOpen")}
          data-tip-kbd={formatShortcut("mod+p")}
          data-tip-speed="quick"
          class={`h-7 min-w-0 ${props.maxWidthClass ?? "max-w-[min(320px,38vw)]"} gap-2 px-2.5 font-mono text-2xs font-normal text-ink-muted @max-[680px]/chrome:gap-0 @max-[680px]/chrome:px-2 [&_svg]:size-3.5 [&_svg]:flex-none [&_svg]:text-ink-faint`}
          onClick={() => c().openQuickOpen()}
        >
          <Icon name="search" />
          <span class="min-w-0 truncate @max-[680px]/chrome:hidden">
            {t("workspace.ideSearchFilesPlaceholder")}
          </span>
          <kbd class={`${KBD_CLASS} ms-0.5 max-sm:hidden @max-[860px]/chrome:hidden`}>
            {formatShortcut("mod+p")}
          </kbd>
        </Button>
      )}
    </Show>
  );
}

export function IDEChromeLayoutToggles(props: { chrome: IDEChromeState | undefined }) {
  return (
    <Show when={props.chrome?.ready ? props.chrome : undefined}>
      {(c) => (
        <div class="flex flex-none items-center gap-0.5">
          <Show when={c().livePreviewLabel && c().openLivePreview}>
            <Show
              when={(c().livePreviewTargets?.length ?? 0) > 1}
              fallback={
                <Button
                  variant="pill"
                  size="xs"
                  aria-label={t("workspace.ideLivePreview")}
                  data-tip={t("workspace.ideLivePreview")}
                  data-tip-speed="quick"
                  class="me-1 h-6 min-h-6 gap-1.5 px-2 text-2xs font-medium text-ink"
                  onClick={() => c().openLivePreview?.()}
                >
                  <span class="size-1.5 flex-none rounded-full bg-success" aria-hidden="true" />
                  <span>{t("common.preview")}</span>
                </Button>
              }
            >
              <Menu>
                <MenuTrigger
                  aria-label={t("workspace.ideLivePreview")}
                  class="me-1 inline-flex h-6 min-h-6 items-center gap-1.5 rounded-pill border border-line-subtle bg-transparent px-2 text-2xs font-medium text-ink hover:bg-row-hover [&_svg]:size-3.5"
                >
                  <span class="size-1.5 flex-none rounded-full bg-success" aria-hidden="true" />
                  <span>{t("common.preview")}</span>
                  <Icon name="chevron" />
                </MenuTrigger>
                <MenuContent>
                  <For each={c().livePreviewTargets}>
                    {(target) => <MenuItem onSelect={target.open}>{target.label}</MenuItem>}
                  </For>
                </MenuContent>
              </Menu>
            </Show>
          </Show>
          <Show when={!c().livePreviewLabel && c().failedServiceLabel && c().openFailedServiceLogs}>
            <Button
              variant="pill"
              size="xs"
              data-tip={`View logs for ${c().failedServiceLabel}`}
              data-tip-speed="quick"
              class="me-1 h-6 min-h-6 gap-1.5 border-line-danger/50 bg-danger-surface/60 px-2 text-2xs font-medium text-danger"
              onClick={() => c().openFailedServiceLogs?.()}
            >
              <span class="size-1.5 flex-none rounded-full bg-danger" aria-hidden="true" />
              <span>{c().failedServiceLabel} failed</span>
            </Button>
          </Show>
          <Show when={c().openLocalIDE}>
            <IDEIconBtn
              size="sm"
              icon="monitor"
              label={t("workspace.localAgentTitle")}
              onClick={() => c().openLocalIDE?.()}
            />
          </Show>
          <IDEIconBtn
            size="sm"
            icon="sidebar-left"
            label={t("workspace.ideToggleSidebar")}
            kbd={formatShortcut("mod+b")}
            pressed={c().sidebarOpen}
            class={c().sidebarOpen ? "text-ink" : undefined}
            onClick={() => c().toggleSidebar()}
          />
          <IDEIconBtn
            size="sm"
            icon="terminal"
            label={t("workspace.ideToggleConsole")}
            kbd={formatShortcut("ctrl+`")}
            pressed={c().consoleOpen}
            class={c().consoleOpen ? "text-ink" : undefined}
            onClick={() => c().toggleConsole()}
          />
        </div>
      )}
    </Show>
  );
}
