import type { FrontendApplicationContribution } from "@theia/core/lib/browser/frontend-application-contribution";
import { ApplicationShell } from "@theia/core/lib/browser/shell/application-shell";
import { StatusBar, StatusBarAlignment } from "@theia/core/lib/browser/status-bar/status-bar";
import { ThemeService } from "@theia/core/lib/browser/theming";
import { ViewContainer } from "@theia/core/lib/browser/view-container";
import { Disposable, DisposableCollection } from "@theia/core/lib/common/disposable";
import type URI from "@theia/core/lib/common/uri";
import { inject, injectable } from "@theia/core/shared/inversify";
import { EditorManager } from "@theia/editor/lib/browser/editor-manager";
import { FileService } from "@theia/filesystem/lib/browser/file-service";
import type { FileStat } from "@theia/filesystem/lib/common/files";
import { MonacoThemingService } from "@theia/monaco/lib/browser/monaco-theming-service";
import { FileNavigatorContribution } from "@theia/navigator/lib/browser/navigator-contribution";
import { FILE_NAVIGATOR_ID } from "@theia/navigator/lib/browser/navigator-widget";
import { EXPLORER_VIEW_CONTAINER_ID } from "@theia/navigator/lib/browser/navigator-widget-factory";
import { WorkspaceService } from "@theia/workspace/lib/browser/workspace-service";
import { installAccessibility } from "./kabiro-accessibility";
import { listenKabiroParentMessages } from "./kabiro-parent-context";
import { kabiroProcessHub } from "./kabiro-runtime-context";
import { KabiroRuntimeContribution } from "./kabiro-runtime-widget";
import {
  applyKabiroThemeSurface,
  type KabiroThemeMode,
  type KabiroThemeSync,
  kabiroDarkTheme,
  kabiroTheme,
  kabiroThemeIDForMode,
  parseKabiroThemeQuery,
  parseKabiroThemeSyncMessage,
} from "./kabiro-theme";
import { KabiroWorkspaceFiles, workspaceScheme } from "./kabiro-workspace-files";

const STARTER_MANIFESTS = new Set([
  "package.json",
  "cargo.toml",
  "go.mod",
  "pyproject.toml",
  "gemfile",
  "composer.json",
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
  "makefile",
  "justfile",
  "flake.nix",
  "deno.json",
  "bunfig.toml",
]);

const SKIP_STARTER_FILES = new Set([
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "cargo.lock",
  "go.sum",
  "poetry.lock",
  "uv.lock",
  "gemfile.lock",
  "composer.lock",
  ".ds_store",
]);

function pickStarterFile(children: readonly FileStat[] | undefined): URI | undefined {
  if (!children?.length) return undefined;
  const files = children.filter((child) => !child.isDirectory);
  const readme = files.find((child) => /^readme(?:\.[a-z0-9]+)?$/i.test(child.name));
  if (readme) return readme.resource;
  const manifest = files.find((child) => STARTER_MANIFESTS.has(child.name.toLowerCase()));
  if (manifest) return manifest.resource;
  const readable = files.find(
    (child) =>
      !child.name.startsWith(".") &&
      !SKIP_STARTER_FILES.has(child.name.toLowerCase()) &&
      !/\.(png|jpe?g|gif|webp|ico|pdf|zip|tar|gz|woff2?|ttf|otf|mp4|webm|wasm|bin|exe|so|dylib)$/i.test(
        child.name,
      ),
  );
  return readable?.resource;
}

function parseFocusServiceLogsMessage(value: unknown): { process?: string } | undefined {
  if (
    typeof value !== "object" ||
    value === null ||
    !("type" in value) ||
    value.type !== "kabiro:focus-service-logs"
  )
    return undefined;
  const process =
    "process" in value && typeof value.process === "string" && value.process.trim().length > 0
      ? value.process.trim()
      : undefined;
  return { ...(process ? { process } : {}) };
}

/** Restore focus inside this IDE document when Kabiro returns focus to its iframe. */
function bindKabiroFrameFocus(view: Window) {
  const doc = view.document;
  let lastFocused: HTMLElement | undefined;
  const remember = (event: FocusEvent) => {
    if (
      event.target instanceof HTMLElement &&
      event.target !== doc.body &&
      event.target !== doc.documentElement
    ) {
      lastFocused = event.target;
    }
  };
  const restore = () => {
    if (
      doc.activeElement === doc.body &&
      doc.hasFocus() &&
      lastFocused?.isConnected &&
      lastFocused.getClientRects().length > 0 &&
      !lastFocused.closest("[inert]") &&
      !lastFocused.matches(":disabled")
    ) {
      lastFocused.focus({ preventScroll: true });
    }
  };
  doc.addEventListener("focusin", remember);
  view.addEventListener("focus", restore);
  return () => {
    doc.removeEventListener("focusin", remember);
    view.removeEventListener("focus", restore);
    lastFocused = undefined;
  };
}

@injectable()
export class KabiroChromeContribution implements FrontendApplicationContribution {
  readonly #toDispose = new DisposableCollection();
  #desiredThemeMode: KabiroThemeMode = "light";
  #wideExplorerWidth: number | undefined;
  readonly #autoOpenedWorkspaces = new Set<string>();

  constructor(
    @inject(ApplicationShell) private readonly shell: ApplicationShell,
    @inject(MonacoThemingService) private readonly monacoThemes: MonacoThemingService,
    @inject(ThemeService) private readonly themes: ThemeService,
    @inject(StatusBar) private readonly statusBar: StatusBar,
    @inject(KabiroWorkspaceFiles) private readonly files: KabiroWorkspaceFiles,
    @inject(EditorManager) private readonly editors: EditorManager,
    @inject(WorkspaceService) private readonly workspaces: WorkspaceService,
    @inject(FileService) private readonly fileService: FileService,
    @inject(FileNavigatorContribution) private readonly navigator: FileNavigatorContribution,
    @inject(KabiroRuntimeContribution)
    private readonly consoleContribution: KabiroRuntimeContribution,
  ) {}

  onStart(): void {
    // Bind parent theme/logs message listener early so messages posted right after kabiro:ide-ready
    // are never dropped while layout initialization finishes.
    this.#bindParentMessages(window.parent !== window);
  }

  onDidInitializeLayout(): void {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.ctrlKey && !event.altKey && !event.metaKey && event.key === "`") {
        event.preventDefault();
        void this.consoleContribution
          .openView({ activate: true, reveal: true })
          .then(() => kabiroProcessHub.openTerminal());
      }
    };
    window.addEventListener("keydown", onKeyDown, true);

    const embedded = window.parent !== window;
    const initialSync = parseKabiroThemeQuery(window.location.search);
    this.#desiredThemeMode = initialSync.mode;
    applyKabiroThemeSurface(document, initialSync, embedded);
    const applyDesiredTheme = () => {
      const expectedID = kabiroThemeIDForMode(this.#desiredThemeMode);
      this.#persistTheme(expectedID, false);
    };

    const resizeObserver = new ResizeObserver(() => {
      const width = this.shell.node.clientWidth;
      const panel = this.shell.leftPanelHandler;
      if (width > 0 && width < 600 && this.editors.currentEditor)
        this.#collapseExplorerWhenNarrow();
      if (width > 0 && width < 1000 && panel.dockPanel.isVisible) {
        const maximum = Math.max(140, Math.floor(width * 0.32));
        const current = panel.container.node.clientWidth;
        if (current > maximum) {
          this.#wideExplorerWidth ??= current;
          this.shell.resize(maximum, "left");
        }
      } else if (width >= 1000 && this.#wideExplorerWidth !== undefined) {
        this.shell.resize(this.#wideExplorerWidth, "left");
        this.#wideExplorerWidth = undefined;
      }
      this.shell.update();
    });
    resizeObserver.observe(this.shell.node);

    this.#toDispose.pushAll([
      this.editors.onCurrentEditorChanged(() => {
        if (this.editors.currentEditor?.editor.uri.scheme === workspaceScheme)
          this.#collapseExplorerWhenNarrow();
      }),
      // A phone cannot show the Explorer beside a file. Opening a file gives the editor the width.
      this.editors.onCreated(() => this.#collapseExplorerWhenNarrow()),
      this.files.onWatchConnectionChanged((disconnected) => {
        if (!disconnected.size) {
          this.statusBar.removeElement("kabiro-source-connection");
          return;
        }
        const unavailable = [...disconnected.values()].some((retrying) => !retrying);
        void this.statusBar.setElement("kabiro-source-connection", {
          text: unavailable ? "Source unavailable" : "Source reconnecting",
          tooltip: unavailable
            ? "Source access or its watch was rejected. Keep unsaved edits and reopen the Workspace."
            : "Source updates are reconnecting. Existing files and unsaved edits are retained.",
          alignment: StatusBarAlignment.LEFT,
          priority: 90,
        });
      }),
      Disposable.create(bindKabiroFrameFocus(window)),
      Disposable.create(installAccessibility(document)),
      Disposable.create(() => window.removeEventListener("keydown", onKeyDown, true)),
      Disposable.create(() => resizeObserver.disconnect()),
      this.monacoThemes.registerParsedTheme(kabiroTheme),
      this.monacoThemes.registerParsedTheme(kabiroDarkTheme),
      this.themes.onDidColorThemeChange((event) => {
        if (event.newTheme.id !== kabiroThemeIDForMode(this.#desiredThemeMode)) {
          // Defer re-assertion out of the synchronous themeChange emitter so all
          // listeners (including MonacoThemingService.updateBodyUiTheme) receive
          // Kabiro's desired theme as the final state instead of the reverted theme.
          queueMicrotask(applyDesiredTheme);
        }
      }),
      // Ensure Explorer is expanded, bottom panel is open, and a starter file opens when entering a workspace.
      this.workspaces.onWorkspaceChanged(() => void this.#prepareWorkspaceLayout()),
    ]);

    applyDesiredTheme();
    void this.themes.initialized.then(applyDesiredTheme);
    this.shell.rightPanelHandler.container.hide();
    if (this.workspaces.workspace?.resource.scheme === workspaceScheme) {
      void this.#prepareWorkspaceLayout();
    }
  }

  #hasWorkspaceEditor(workspaceID: string): boolean {
    return this.editors.all.some(
      (widget) =>
        widget.editor.uri.scheme === workspaceScheme && widget.editor.uri.authority === workspaceID,
    );
  }

  async #prepareWorkspaceLayout(): Promise<void> {
    const resource = this.workspaces.workspace?.resource;
    if (!resource || resource.scheme !== workspaceScheme) return;
    const workspaceID = resource.authority;
    const width = this.shell.node.clientWidth;

    if (width === 0 || width >= 600) {
      await this.navigator.openView({ activate: false, reveal: true }).catch(() => {});
      const explorer = this.shell
        .getWidgets("left")
        .find((widget) => widget.id === EXPLORER_VIEW_CONTAINER_ID);
      if (explorer instanceof ViewContainer) {
        const filesPart = explorer.getParts().find((part) => part.wrapped.id === FILE_NAVIGATOR_ID);
        if (filesPart?.collapsed) filesPart.collapsed = false;
      }
    }
    await this.consoleContribution.openView({ activate: false, reveal: true }).catch(() => {});

    if (this.#autoOpenedWorkspaces.has(workspaceID)) return;
    this.#autoOpenedWorkspaces.add(workspaceID);
    if (this.#hasWorkspaceEditor(workspaceID)) return;

    try {
      const rootStat = await this.fileService.resolve(resource);
      let starterURI = pickStarterFile(rootStat.children);
      if (!starterURI && rootStat.children?.length) {
        const candidateDir =
          rootStat.children.find(
            (child) => child.isDirectory && /^(src|apps|packages|lib)$/i.test(child.name),
          ) ?? rootStat.children.find((child) => child.isDirectory && !child.name.startsWith("."));
        if (candidateDir) {
          const nested = await this.fileService.resolve(candidateDir.resource);
          starterURI = pickStarterFile(nested.children);
        }
      }
      if (!starterURI) return;
      // Only open if still on the same workspace and the user has not opened another file in the meantime.
      if (
        this.workspaces.workspace?.resource.authority !== workspaceID ||
        this.#hasWorkspaceEditor(workspaceID)
      )
        return;
      await this.editors.open(starterURI, { mode: "reveal" });
      const navWidget = await this.navigator.widget.catch(() => undefined);
      await navWidget?.model.revealFile(starterURI).catch(() => {});
    } catch {
      /* Auto-opening a starter file is strictly best-effort. */
    }
  }

  #persistTheme(themeID: string, force: boolean): void {
    try {
      window.localStorage.setItem(ThemeService.STORAGE_KEY, themeID);
    } catch {
      /* Storage may be unavailable in restricted iframe contexts. */
    }
    if (force || this.themes.getCurrentTheme()?.id !== themeID) {
      this.themes.setCurrentTheme(themeID, false);
    }
  }

  #applyThemeSync(sync: KabiroThemeSync, embedded: boolean): void {
    this.#desiredThemeMode = sync.mode;
    applyKabiroThemeSurface(document, sync, embedded);
    this.#persistTheme(kabiroThemeIDForMode(sync.mode), true);
  }

  #bindParentMessages(embedded: boolean): void {
    this.#toDispose.push(
      Disposable.create(
        listenKabiroParentMessages(
          (data) => {
            const sync = parseKabiroThemeSyncMessage(data);
            if (sync) {
              this.#applyThemeSync(sync, embedded);
              return;
            }
            const focus = parseFocusServiceLogsMessage(data);
            if (focus) {
              void this.consoleContribution
                .openView({ activate: true, reveal: true })
                .then(() => kabiroProcessHub.focusService(focus.process));
            }
          },
          { bufferEarly: true },
        ),
      ),
    );
  }

  #collapseExplorerWhenNarrow() {
    const width = this.shell.node.clientWidth;
    if (width > 0 && width < 600 && this.shell.leftPanelHandler.dockPanel.isVisible)
      void this.shell.collapsePanel("left");
  }

  onStop(): void {
    this.#toDispose.dispose();
    void this.statusBar.removeElement("kabiro-source-connection");
  }
}
