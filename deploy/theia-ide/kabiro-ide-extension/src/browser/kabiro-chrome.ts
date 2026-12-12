import type { FrontendApplicationContribution } from "@theia/core/lib/browser/frontend-application-contribution";
import { ApplicationShell } from "@theia/core/lib/browser/shell/application-shell";
import { StatusBar, StatusBarAlignment } from "@theia/core/lib/browser/status-bar/status-bar";
import { ThemeService } from "@theia/core/lib/browser/theming";
import { ViewContainer } from "@theia/core/lib/browser/view-container";
import type { Disposable } from "@theia/core/lib/common/disposable";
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
import { bindKabiroFrameFocus } from "./kabiro-frame-focus";
import { authorizedKabiroOrigin } from "./kabiro-parent-context";
import { KabiroRuntimeContribution, kabiroProcessHub } from "./kabiro-runtime-widget";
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

@injectable()
export class KabiroChromeContribution implements FrontendApplicationContribution {
  #resizeObserver: ResizeObserver | undefined;
  #stopAccessibility: (() => void) | undefined;
  #themeRegistration: Disposable | undefined;
  #darkThemeRegistration: Disposable | undefined;
  #unbindFrameFocus: (() => void) | undefined;
  #unbindParentMessages: (() => void) | undefined;
  #unbindShortcuts: (() => void) | undefined;
  #sourceSubscription: Disposable | undefined;
  #editorSubscription: Disposable | undefined;
  #workspaceSubscription: Disposable | undefined;
  #themeSubscription: Disposable | undefined;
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
    const editorSubscription = this.editors.onCurrentEditorChanged(() => {
      if (this.editors.currentEditor?.editor.uri.scheme === workspaceScheme)
        this.#collapseExplorerWhenNarrow();
    });
    // A phone cannot show the Explorer beside a file. Opening a file gives the editor the width.
    const narrowSubscription = this.editors.onCreated(() => this.#collapseExplorerWhenNarrow());
    this.#editorSubscription = {
      dispose: () => {
        editorSubscription.dispose();
        narrowSubscription.dispose();
      },
    };
    this.#sourceSubscription = this.files.onWatchConnectionChanged((disconnected) => {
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
    });
    this.#unbindFrameFocus = bindKabiroFrameFocus(window);
    this.#stopAccessibility = installAccessibility(document);
    this.#themeRegistration = this.monacoThemes.registerParsedTheme(kabiroTheme);
    this.#darkThemeRegistration = this.monacoThemes.registerParsedTheme(kabiroDarkTheme);

    const embedded = window.parent !== window;
    const initialSync = parseKabiroThemeQuery(window.location.search);
    this.#desiredThemeMode = initialSync.mode;
    applyKabiroThemeSurface(document, initialSync, embedded);
    const applyDesiredTheme = () => {
      const expectedID = kabiroThemeIDForMode(this.#desiredThemeMode);
      try {
        window.localStorage.setItem(ThemeService.STORAGE_KEY, expectedID);
      } catch {
        /* Storage may be unavailable in restricted iframe contexts. */
      }
      if (this.themes.getCurrentTheme()?.id !== expectedID) {
        this.themes.setCurrentTheme(expectedID, false);
      }
    };
    applyDesiredTheme();
    void this.themes.initialized.then(applyDesiredTheme);
    this.#themeSubscription = this.themes.onDidColorThemeChange((event) => {
      const expectedID = kabiroThemeIDForMode(this.#desiredThemeMode);
      if (event.newTheme.id !== expectedID) {
        // Defer re-assertion out of the synchronous themeChange emitter so all
        // listeners (including MonacoThemingService.updateBodyUiTheme) receive
        // Kabiro's desired theme as the final state instead of the reverted theme.
        queueMicrotask(applyDesiredTheme);
      }
    });

    this.#bindKeyboardShortcuts();

    this.shell.rightPanelHandler.container.hide();

    // Ensure Explorer is expanded, bottom panel is open, and a starter file opens when entering a workspace.
    this.#workspaceSubscription = this.workspaces.onWorkspaceChanged(() => {
      void this.#prepareWorkspaceLayout();
    });
    if (this.workspaces.workspace?.resource.scheme === workspaceScheme) {
      void this.#prepareWorkspaceLayout();
    }

    // Embedded frames can resize before Theia installs its window listener, or while hidden.
    this.#resizeObserver = new ResizeObserver(() => {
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
    this.#resizeObserver.observe(this.shell.node);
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

    const hasWorkspaceEditor = this.editors.all.some(
      (widget) =>
        widget.editor.uri.scheme === workspaceScheme && widget.editor.uri.authority === workspaceID,
    );
    if (hasWorkspaceEditor) return;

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
      if (this.workspaces.workspace?.resource.authority !== workspaceID) return;
      if (
        this.editors.all.some(
          (widget) =>
            widget.editor.uri.scheme === workspaceScheme &&
            widget.editor.uri.authority === workspaceID,
        )
      )
        return;
      await this.editors.open(starterURI, { mode: "reveal" });
      const navWidget = await this.navigator.widget.catch(() => undefined);
      await navWidget?.model.revealFile(starterURI).catch(() => {});
    } catch {
      /* Auto-opening a starter file is strictly best-effort. */
    }
  }

  #applyThemeSync(sync: KabiroThemeSync, embedded: boolean): void {
    this.#desiredThemeMode = sync.mode;
    applyKabiroThemeSurface(document, sync, embedded);
    const expectedID = kabiroThemeIDForMode(sync.mode);
    try {
      window.localStorage.setItem(ThemeService.STORAGE_KEY, expectedID);
    } catch {
      /* Storage may be unavailable in restricted iframe contexts. */
    }
    this.themes.setCurrentTheme(expectedID, false);
  }

  #bindKeyboardShortcuts(): void {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.ctrlKey && !event.altKey && !event.metaKey && event.key === "`") {
        event.preventDefault();
        void this.consoleContribution.openView({ activate: true, reveal: true }).then(() => {
          kabiroProcessHub.openTerminal();
        });
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    this.#unbindShortcuts = () => window.removeEventListener("keydown", onKeyDown, true);
  }

  #bindParentMessages(embedded: boolean): void {
    let kabiroOrigin: string | undefined;
    let pendingTheme: { origin: string; sync: KabiroThemeSync } | undefined;
    let pendingFocus: { origin: string; process?: string } | undefined;
    let disposed = false;
    void authorizedKabiroOrigin(window.location.href, document.referrer)
      .then((origin) => {
        if (disposed) return;
        kabiroOrigin = origin;
        if (pendingTheme && pendingTheme.origin === origin) {
          this.#applyThemeSync(pendingTheme.sync, embedded);
          pendingTheme = undefined;
        }
        if (pendingFocus && pendingFocus.origin === origin) {
          const target = pendingFocus.process;
          pendingFocus = undefined;
          void this.consoleContribution.openView({ activate: true, reveal: true }).then(() => {
            kabiroProcessHub.focusService(target);
          });
        }
      })
      .catch(() => {
        /* Ignore standalone/unauthorized contexts; initial theme remains active. */
      });
    const onMessage = (event: MessageEvent<unknown>) => {
      if (window.parent === window || event.source !== window.parent) return;
      const sync = parseKabiroThemeSyncMessage(event.data);
      if (sync) {
        if (!kabiroOrigin) {
          pendingTheme = { origin: event.origin, sync };
          return;
        }
        if (event.origin !== kabiroOrigin) return;
        this.#applyThemeSync(sync, embedded);
        return;
      }
      const focus = parseFocusServiceLogsMessage(event.data);
      if (focus) {
        if (!kabiroOrigin) {
          pendingFocus = {
            origin: event.origin,
            ...(focus.process ? { process: focus.process } : {}),
          };
          return;
        }
        if (event.origin !== kabiroOrigin) return;
        void this.consoleContribution.openView({ activate: true, reveal: true }).then(() => {
          kabiroProcessHub.focusService(focus.process);
        });
      }
    };
    window.addEventListener("message", onMessage);
    this.#unbindParentMessages = () => {
      disposed = true;
      window.removeEventListener("message", onMessage);
    };
  }

  #collapseExplorerWhenNarrow() {
    const width = this.shell.node.clientWidth;
    if (width > 0 && width < 600 && this.shell.leftPanelHandler.dockPanel.isVisible)
      void this.shell.collapsePanel("left");
  }

  onStop(): void {
    this.#themeSubscription?.dispose();
    this.#workspaceSubscription?.dispose();
    this.#sourceSubscription?.dispose();
    this.#editorSubscription?.dispose();
    void this.statusBar.removeElement("kabiro-source-connection");
    this.#unbindFrameFocus?.();
    this.#unbindParentMessages?.();
    this.#unbindShortcuts?.();
    this.#stopAccessibility?.();
    this.#resizeObserver?.disconnect();
    this.#themeRegistration?.dispose();
    this.#darkThemeRegistration?.dispose();
  }
}
