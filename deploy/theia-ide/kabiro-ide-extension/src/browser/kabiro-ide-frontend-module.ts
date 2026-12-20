import { FrontendApplicationContribution } from "@theia/core/lib/browser/frontend-application-contribution";
import { LabelProviderContribution } from "@theia/core/lib/browser/label-provider";
import { ApplicationShellOptions } from "@theia/core/lib/browser/shell/application-shell";
import { bindViewContribution } from "@theia/core/lib/browser/shell/view-contribution";
import { StatusBar, StatusBarImpl } from "@theia/core/lib/browser/status-bar/status-bar";
import { WidgetFactory } from "@theia/core/lib/browser/widget-manager";
import { CommandContribution, Disposable, Emitter, MenuContribution } from "@theia/core/lib/common";
import { ResourceResolver } from "@theia/core/lib/common/resource";
import { ContainerModule } from "@theia/core/shared/inversify";
import { FileSearchService } from "@theia/file-search/lib/common/file-search-service";
import { FileServiceContribution } from "@theia/filesystem/lib/browser/file-service";
import {
  createFileSystemProviderError,
  FileSystemProvider,
  FileSystemProviderCapabilities,
  FileSystemProviderErrorCode,
} from "@theia/filesystem/lib/common/files";
import { LanguageGrammarDefinitionContribution } from "@theia/monaco/lib/browser/textmate/textmate-contribution";
import { createFileNavigatorContainer } from "@theia/navigator/lib/browser/navigator-container";
import { FileNavigatorModel } from "@theia/navigator/lib/browser/navigator-model";
import { FileNavigatorTree } from "@theia/navigator/lib/browser/navigator-tree";
import { FileNavigatorWidget } from "@theia/navigator/lib/browser/navigator-widget";
import { CliPreferences } from "@theia/preferences/lib/common/cli-preferences";
import { SearchInWorkspaceClientImpl } from "@theia/search-in-workspace/lib/browser/search-in-workspace-service";
import { SearchInWorkspaceServer } from "@theia/search-in-workspace/lib/common/search-in-workspace-interface";
import { WorkspaceService } from "@theia/workspace/lib/browser/workspace-service";
import { WorkspaceServer } from "@theia/workspace/lib/common/workspace-protocol";
import { KabiroActivityNavigation } from "./kabiro-activity-navigation";
import { KabiroChromeContribution } from "./kabiro-chrome";
import { KabiroLanguageGrammars } from "./kabiro-language-grammars";
import { KabiroLanguageTools } from "./kabiro-language-tools";
import {
  KabiroRuntimeContribution,
  KabiroRuntimeWidget,
  kabiroRuntimeWidgetID,
} from "./kabiro-runtime-widget";
import {
  KabiroGitResourceResolver,
  KabiroScmContribution,
  kabiroGitScheme,
} from "./kabiro-scm-provider";
import { KabiroSourceClient } from "./kabiro-source-client";
import { KabiroStatusBar } from "./kabiro-status-bar";
import { KabiroWorkspaceFileContribution, KabiroWorkspaceFiles } from "./kabiro-workspace-files";
import {
  KabiroWorkspaceLabels,
  KabiroWorkspaceNavigator,
  KabiroWorkspaceTree,
  KabiroWorkspaceWidget,
} from "./kabiro-workspace-integration";
import { KabiroWorkspaceFileSearch, KabiroWorkspaceSearch } from "./kabiro-workspace-search";
import { KabiroWorkspaceSelection } from "./kabiro-workspace-selection";
import "./kabiro-ide.css";

const emptyEvent = new Emitter<never>().event;
const deny = (code: FileSystemProviderErrorCode) => async (): Promise<never> => {
  throw createFileSystemProviderError(
    "Local browser filesystem is disabled on the shared developer IDE",
    code,
  );
};
const [notFound, noPerm] = [
  deny(FileSystemProviderErrorCode.FileNotFound),
  deny(FileSystemProviderErrorCode.NoPermissions),
];
const disabledLocalFileProvider: FileSystemProvider = {
  capabilities:
    FileSystemProviderCapabilities.FileReadWrite | FileSystemProviderCapabilities.Readonly,
  onDidChangeCapabilities: emptyEvent,
  onDidChangeFile: emptyEvent,
  onFileWatchError: emptyEvent,
  watch: () => Disposable.NULL,
  stat: notFound,
  readdir: notFound,
  readFile: notFound,
  mkdir: noPerm,
  delete: noPerm,
  rename: noPerm,
  writeFile: noPerm,
};

export default new ContainerModule((bind, _unbind, isBound, rebind) => {
  const setConst = <T>(id: Parameters<typeof bind<T>>[0], value: T) =>
    (isBound(id) ? rebind(id) : bind(id)).toConstantValue(value);
  const bindScheme = (
    scheme: string,
    error: string,
    service: new (...args: never[]) => ResourceResolver,
  ) =>
    bind<ResourceResolver>(ResourceResolver).toDynamicValue(({ container }) => ({
      resolve(uri) {
        if (uri.scheme !== scheme) throw new Error(error);
        return container.get(service).resolve(uri);
      },
    }));

  setConst(CliPreferences, {
    getPreferences: async () => [],
    getSessionPreferences: async () => [],
  });
  setConst(WorkspaceServer, {
    getMostRecentlyUsedWorkspace: async () => undefined,
    setMostRecentlyUsedWorkspace: async () => {},
    removeRecentWorkspace: async () => {},
    getRecentWorkspaces: async () => [],
  });
  setConst(FileSystemProvider, disabledLocalFileProvider);

  rebind(ApplicationShellOptions).toConstantValue({
    leftPanel: { initialSizeRatio: 0.24 },
    bottomPanel: { initialSizeRatio: 0.28 },
  });
  for (const [impl, iface] of [
    [KabiroLanguageGrammars, LanguageGrammarDefinitionContribution],
    [KabiroWorkspaceLabels, LabelProviderContribution],
  ] as const) {
    bind(impl).toSelf().inSingletonScope();
    bind(iface).toService(impl);
  }
  bind(KabiroStatusBar).toSelf().inSingletonScope();
  rebind(StatusBarImpl).toService(KabiroStatusBar);
  rebind(StatusBar).toService(KabiroStatusBar);
  rebind(WorkspaceService).to(KabiroWorkspaceSelection).inSingletonScope();
  rebind(FileNavigatorWidget).toDynamicValue(({ container }) => {
    const nav = createFileNavigatorContainer(container);
    nav.rebind(FileNavigatorTree).to(KabiroWorkspaceTree).inSingletonScope();
    nav.rebind(FileNavigatorModel).to(KabiroWorkspaceNavigator).inSingletonScope();
    nav.rebind(FileNavigatorWidget).to(KabiroWorkspaceWidget).inSingletonScope();
    return nav.get(FileNavigatorWidget);
  });

  bind(KabiroSourceClient)
    .toDynamicValue(() => new KabiroSourceClient(new URL("./", window.location.href)))
    .inSingletonScope();
  bind(KabiroWorkspaceFiles)
    .toDynamicValue(({ container }) => new KabiroWorkspaceFiles(container.get(KabiroSourceClient)))
    .inSingletonScope();
  rebind(FileSearchService)
    .toDynamicValue(
      ({ container }) => new KabiroWorkspaceFileSearch(container.get(KabiroSourceClient)),
    )
    .inSingletonScope();
  rebind(SearchInWorkspaceServer)
    .toDynamicValue(
      ({ container }) =>
        new KabiroWorkspaceSearch(
          container.get(KabiroSourceClient),
          container.get(SearchInWorkspaceClientImpl),
        ),
    )
    .inSingletonScope();
  bind(FileServiceContribution)
    .toDynamicValue(
      ({ container }) => new KabiroWorkspaceFileContribution(container.get(KabiroWorkspaceFiles)),
    )
    .inSingletonScope();

  for (const contrib of [
    KabiroChromeContribution,
    KabiroActivityNavigation,
    KabiroLanguageTools,
    KabiroScmContribution,
  ] as const) {
    bind(contrib).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(contrib);
  }
  bind(KabiroGitResourceResolver).toSelf().inSingletonScope();
  bindScheme("kabiro-activity", "Not a recorded activity diff", KabiroActivityNavigation);
  bindScheme(kabiroGitScheme, "Not a Kabiro Git resource", KabiroGitResourceResolver);

  bind(KabiroRuntimeWidget).toSelf();
  bind(WidgetFactory)
    .toDynamicValue(({ container }) => ({
      id: kabiroRuntimeWidgetID,
      createWidget: () => container.get(KabiroRuntimeWidget),
    }))
    .inSingletonScope();
  bindViewContribution(bind, KabiroRuntimeContribution);
  bind(FrontendApplicationContribution).toService(KabiroRuntimeContribution);
  bind(CommandContribution).toService(KabiroScmContribution);
  bind(MenuContribution).toService(KabiroScmContribution);
});
