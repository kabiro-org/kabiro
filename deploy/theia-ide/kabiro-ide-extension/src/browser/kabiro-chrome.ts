import type { FrontendApplicationContribution } from "@theia/core/lib/browser/frontend-application-contribution";
import { ApplicationShell } from "@theia/core/lib/browser/shell/application-shell";
import { StatusBar, StatusBarAlignment } from "@theia/core/lib/browser/status-bar/status-bar";
import { ThemeService } from "@theia/core/lib/browser/theming";
import { Disposable, DisposableCollection } from "@theia/core/lib/common/disposable";
import type URI from "@theia/core/lib/common/uri";
import { inject, injectable } from "@theia/core/shared/inversify";
import { EditorManager } from "@theia/editor/lib/browser/editor-manager";
import { FileService } from "@theia/filesystem/lib/browser/file-service";
import type { FileStat } from "@theia/filesystem/lib/common/files";
import { MonacoThemingService } from "@theia/monaco/lib/browser/monaco-theming-service";
import { FileNavigatorContribution } from "@theia/navigator/lib/browser/navigator-contribution";
import { WorkspaceService } from "@theia/workspace/lib/browser/workspace-service";
import { onParentMessage, postParentMessage } from "./kabiro-parent-context";
import { kabiroRuntimeContext, kabiroWriterLabel } from "./kabiro-runtime-context";
import { KabiroRuntimeContribution } from "./kabiro-runtime-widget";
import {
  applyKabiroThemeSurface,
  type KabiroThemeMode,
  kabiroDarkTheme,
  kabiroTheme,
  kabiroThemeIDForMode,
  parseKabiroThemeQuery,
  parseKabiroThemeSyncMessage,
} from "./kabiro-theme";
import { KabiroWorkspaceFiles, workspaceScheme } from "./kabiro-workspace-files";

const MANIFEST_RE =
  /^(package\.json|cargo\.toml|go\.mod|pyproject\.toml|gemfile|composer\.json|pom\.xml|build\.gradle(?:\.kts)?|makefile|justfile|flake\.nix|deno\.json|bunfig\.toml)$/i;
const SKIP_RE =
  /^(?:(?:package-lock|composer)\.json|(?:pnpm|yarn|bun|cargo|poetry|uv|gemfile)\.lockb?|go\.sum|\.ds_store)$|\.(png|jpe?g|gif|webp|ico|pdf|zip|tar|gz|woff2?|ttf|otf|mp4|webm|wasm|bin|exe|so|dylib)$/i;

const A11Y_REGIONS: ReadonlyArray<readonly [string, string, string]> = [
  ["#theia-left-content-panel", "region", "Sidebar"],
  ["#theia-main-content-panel", "main", "Editor"],
  ["#theia-bottom-content-panel", "region", "Panel"],
  ["#theia-statusBar", "region", "Status bar"],
  ["#quick-input-container", "region", "Quick input"],
  [".theia-notifications-container", "region", "Notifications"],
  [".lm-Menu", "region", "Menu"],
];
const A11Y_IGNORED =
  ".monaco-editor .view-lines, .monaco-editor .cursors-layer, .monaco-editor .view-overlays, .monaco-editor .margin-view-overlays, .xterm, .kabiro-runtime-output";

function installAccessibility(doc: Document): () => void {
  const view = doc.defaultView;
  if (!view) return () => {};
  const set = (el: Element, n: string, v: string) =>
    el.getAttribute(n) !== v && el.setAttribute(n, v);
  const harden = () => {
    for (const [sel, role, label] of A11Y_REGIONS)
      for (const el of doc.querySelectorAll(sel)) {
        set(el, "role", role);
        set(el, "aria-label", label);
      }
    for (const tab of doc.querySelectorAll("ul[role='tablist'] > li")) {
      set(tab, "role", "tab");
      set(tab, "aria-selected", String(tab.classList.contains("lm-mod-current")));
      if (tab.parentElement?.getAttribute("aria-orientation") === "vertical") {
        const label = tab.querySelector(".lm-TabBar-tabLabel")?.textContent?.trim();
        if (label) set(tab, "aria-label", label);
      }
    }
    for (const entry of doc.querySelectorAll("#theia-statusBar .element")) {
      const cmd = entry.classList.contains("hasCommand");
      set(entry, "role", cmd ? "button" : "group");
      if (cmd) set(entry, "tabindex", "0");
      else entry.removeAttribute("tabindex");
    }
    for (const el of doc.querySelectorAll(".lm-Menu-item[data-type='separator']")) {
      set(el, "role", "separator");
      el.removeAttribute("tabindex");
    }
  };
  harden();
  let raf = 0;
  const obs = new view.MutationObserver((recs) => {
    if (
      raf ||
      !recs.some(
        (r) =>
          !(r.target instanceof view.Element ? r.target : r.target?.parentElement)?.closest(
            A11Y_IGNORED,
          ),
      )
    )
      return;
    raf = view.requestAnimationFrame(() => {
      raf = 0;
      harden();
    });
  });
  obs.observe(doc.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["class"],
  });
  const activate = (e: KeyboardEvent) => {
    if (
      (e.key !== "Enter" && e.key !== " ") ||
      !(e.target instanceof view.Element) ||
      !e.target.matches("#theia-statusBar [role='button']")
    )
      return;
    e.preventDefault();
    (e.target as HTMLElement).click();
  };
  doc.addEventListener("keydown", activate);
  return () => {
    if (raf) view.cancelAnimationFrame(raf);
    obs.disconnect();
    doc.removeEventListener("keydown", activate);
  };
}

function pickStarterFile(children: readonly FileStat[] | undefined): URI | undefined {
  const files = children?.filter((c) => !c.isDirectory);
  if (!files?.length) return undefined;
  return (
    files.find((c) => /^readme(?:\.[a-z0-9]+)?$/i.test(c.name)) ??
    files.find((c) => MANIFEST_RE.test(c.name)) ??
    files.find((c) => !c.name.startsWith(".") && !SKIP_RE.test(c.name))
  )?.resource;
}

@injectable()
export class KabiroChromeContribution implements FrontendApplicationContribution {
  readonly #toDispose = new DisposableCollection();
  #desiredThemeMode: KabiroThemeMode = "light";
  readonly #autoOpened = new Set<string>();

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
    @inject(KabiroRuntimeContribution) private readonly console: KabiroRuntimeContribution,
  ) {}

  onStart(): void {
    const embedded = window.parent !== window;
    this.#toDispose.pushAll([
      Disposable.create(
        onParentMessage("kabiro:set-theme", (d) => {
          const sync = parseKabiroThemeSyncMessage(d);
          if (!sync) return;
          this.#desiredThemeMode = sync.mode;
          applyKabiroThemeSurface(document, sync, embedded);
          this.#persistTheme(kabiroThemeIDForMode(sync.mode), true);
        }),
      ),
      Disposable.create(
        onParentMessage("kabiro:focus-service-logs", (d) => {
          const raw = (d as { process?: unknown } | null)?.process;
          const proc = typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
          void this.console
            .openView({ activate: true, reveal: true })
            .then((w) => w.focusService(proc));
        }),
      ),
      Disposable.create(
        onParentMessage("kabiro:refresh-runtime", () => void kabiroRuntimeContext.observe()),
      ),
    ]);
  }

  onDidInitializeLayout(): void {
    const ac = new AbortController();
    const { signal } = ac;
    const onUse = (e: Event) => e.isTrusted && !document.hidden && void kabiroRuntimeContext.use();
    const onVisible = () =>
      document.visibilityState === "visible" && void kabiroRuntimeContext.observe();
    for (const ev of ["pointerdown", "wheel", "keydown"] as const)
      document.addEventListener(ev, onUse, { passive: true, capture: true, signal });
    document.addEventListener("visibilitychange", onVisible, { signal });
    window.addEventListener("focus", onVisible, { signal });
    window.addEventListener(
      "keydown",
      (e) => {
        if (e.ctrlKey && !e.altKey && !e.metaKey && e.key === "`") {
          e.preventDefault();
          void this.console
            .openView({ activate: true, reveal: true })
            .then((w) => w.openOrCreateTerminal());
        }
      },
      { capture: true, signal },
    );

    const initialSync = parseKabiroThemeQuery(window.location.search);
    this.#desiredThemeMode = initialSync.mode;
    applyKabiroThemeSurface(document, initialSync, window.parent !== window);
    const applyDesiredTheme = () =>
      this.#persistTheme(kabiroThemeIDForMode(this.#desiredThemeMode), false);
    const ro = new ResizeObserver(() => {
      if (this.editors.currentEditor) this.#collapseExplorerWhenNarrow();
      this.shell.update();
    });
    ro.observe(this.shell.node);

    this.#toDispose.pushAll([
      Disposable.create(() => ac.abort()),
      Disposable.create(() => ro.disconnect()),
      Disposable.create(installAccessibility(document)),
      kabiroRuntimeContext.subscribe((state) => {
        if (state?.writerState && typeof state.canWrite === "boolean") {
          const text = kabiroWriterLabel({ state: state.writerState, canWrite: state.canWrite });
          void this.statusBar.setElement("kabiro-writing", {
            text,
            tooltip: text,
            alignment: StatusBarAlignment.LEFT,
            priority: 97,
          });
        } else void this.statusBar.removeElement("kabiro-writing");
      }),
      this.editors.onActiveEditorChanged((w) => {
        const u = w?.editor.uri;
        const isWs = u?.scheme === workspaceScheme;
        const wsID = isWs
          ? u.authority
          : (kabiroRuntimeContext.value?.workspaceID ??
            (this.workspaces.workspace?.resource.scheme === workspaceScheme
              ? this.workspaces.workspace.resource.authority
              : undefined));
        void postParentMessage({
          type: "kabiro:active-file",
          workspaceID: wsID,
          path: (isWs ? u.path.toString().replace(/^\/+/, "") : undefined) || undefined,
        });
      }),
      this.editors.onCurrentEditorChanged(() => {
        if (this.editors.currentEditor?.editor.uri.scheme === workspaceScheme)
          this.#collapseExplorerWhenNarrow();
      }),
      this.files.onWatchConnectionChanged((disconnected) => {
        void kabiroRuntimeContext.observe();
        if (!disconnected.size)
          return void this.statusBar.removeElement("kabiro-source-connection");
        const unavailable = [...disconnected.values()].some((r) => !r);
        void this.statusBar.setElement("kabiro-source-connection", {
          text: unavailable ? "Source unavailable" : "Source reconnecting",
          tooltip: unavailable
            ? "Source access was rejected. Keep unsaved edits and reopen the Workspace."
            : "Source updates are reconnecting.",
          alignment: StatusBarAlignment.LEFT,
          priority: 90,
        });
      }),
      this.monacoThemes.registerParsedTheme(kabiroTheme),
      this.monacoThemes.registerParsedTheme(kabiroDarkTheme),
      this.themes.onDidColorThemeChange((e) => {
        if (e.newTheme.id !== kabiroThemeIDForMode(this.#desiredThemeMode))
          queueMicrotask(applyDesiredTheme);
      }),
      this.workspaces.onWorkspaceChanged(() => void this.#prepareWorkspaceLayout()),
    ]);

    applyDesiredTheme();
    void this.themes.initialized.then(applyDesiredTheme);
    this.shell.rightPanelHandler.container.hide();
    if (this.workspaces.workspace?.resource.scheme === workspaceScheme)
      void this.#prepareWorkspaceLayout();
  }

  #hasWorkspaceEditor = (wsID: string) =>
    this.editors.all.some(
      (w) => w.editor.uri.scheme === workspaceScheme && w.editor.uri.authority === wsID,
    );

  async #prepareWorkspaceLayout() {
    const resource = this.workspaces.workspace?.resource;
    if (!resource || resource.scheme !== workspaceScheme) return;
    const wsID = resource.authority;
    const width = this.shell.node.clientWidth;
    if (width === 0 || width >= 600)
      await this.navigator.openView({ activate: false, reveal: true }).catch(() => {});
    await this.console.openView({ activate: false, reveal: true }).catch(() => {});
    if (this.#autoOpened.has(wsID) || this.#hasWorkspaceEditor(wsID)) return;
    this.#autoOpened.add(wsID);
    try {
      const children =
        this.workspaces.workspace?.children ?? (await this.fileService.resolve(resource)).children;
      const starter = pickStarterFile(children);
      if (
        starter &&
        this.workspaces.workspace?.resource.authority === wsID &&
        !this.#hasWorkspaceEditor(wsID)
      )
        await this.editors.open(starter, { mode: "reveal" });
    } catch {}
  }

  #persistTheme(themeID: string, force: boolean) {
    try {
      window.localStorage.setItem(ThemeService.STORAGE_KEY, themeID);
    } catch {}
    if (force || this.themes.getCurrentTheme()?.id !== themeID)
      this.themes.setCurrentTheme(themeID, false);
  }

  #collapseExplorerWhenNarrow() {
    const w = this.shell.node.clientWidth;
    if (w > 0 && w < 600 && this.shell.leftPanelHandler.dockPanel.isVisible)
      void this.shell.collapsePanel("left");
  }

  onStop(): void {
    this.#toDispose.dispose();
    void this.statusBar.removeElement("kabiro-source-connection");
    void this.statusBar.removeElement("kabiro-writing");
  }
}
