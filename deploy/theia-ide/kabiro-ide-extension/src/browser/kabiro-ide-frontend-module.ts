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
import { KabiroComputeStatusContribution } from "./kabiro-compute-status";
import { KabiroLanguageGrammars } from "./kabiro-language-grammars";
import { KabiroLanguageTools } from "./kabiro-language-tools";
import {
  KabiroRuntimeContribution,
  KabiroRuntimeWidget,
  kabiroRuntimeWidgetID,
} from "./kabiro-runtime-widget";
import { KabiroSourceClient } from "./kabiro-source-client";
import { KabiroStatusBar } from "./kabiro-status-bar";
import { KabiroWorkspaceFileSearch } from "./kabiro-workspace-file-search";
import { KabiroWorkspaceFileContribution, KabiroWorkspaceFiles } from "./kabiro-workspace-files";
import { KabiroWorkspaceLabels } from "./kabiro-workspace-labels";
import { KabiroWorkspaceNavigator, KabiroWorkspaceTree } from "./kabiro-workspace-navigator";
import { KabiroWorkspaceSearch } from "./kabiro-workspace-search";
import { KabiroWorkspaceSelection } from "./kabiro-workspace-selection";
import { KabiroWorkspaceWidget } from "./kabiro-workspace-widget";
import "./kabiro-ide.css";
import {
  KabiroGitResourceResolver,
  KabiroScmContribution,
  kabiroGitScheme,
} from "./kabiro-scm-provider";

const emptyEvent = new Emitter<never>().event;
const disabledLocalFileErr = (code: FileSystemProviderErrorCode) => async (): Promise<never> => {
  throw createFileSystemProviderError(
    "Local browser filesystem is disabled on the shared developer IDE",
    code,
  );
};
const disabledLocalFileProvider: FileSystemProvider = {
  capabilities:
    FileSystemProviderCapabilities.FileReadWrite | FileSystemProviderCapabilities.Readonly,
  onDidChangeCapabilities: emptyEvent,
  onDidChangeFile: emptyEvent,
  onFileWatchError: emptyEvent,
  watch: () => Disposable.NULL,
  stat: disabledLocalFileErr(FileSystemProviderErrorCode.FileNotFound),
  readdir: disabledLocalFileErr(FileSystemProviderErrorCode.FileNotFound),
  readFile: disabledLocalFileErr(FileSystemProviderErrorCode.FileNotFound),
  mkdir: disabledLocalFileErr(FileSystemProviderErrorCode.NoPermissions),
  delete: disabledLocalFileErr(FileSystemProviderErrorCode.NoPermissions),
  rename: disabledLocalFileErr(FileSystemProviderErrorCode.NoPermissions),
  writeFile: disabledLocalFileErr(FileSystemProviderErrorCode.NoPermissions),
};

export default new ContainerModule((bind, _unbind, isBound, rebind) => {
  const bindOrRebind = <T>(id: Parameters<typeof bind<T>>[0], value: T) =>
    (isBound(id) ? rebind(id) : bind(id)).toConstantValue(value);
  bindOrRebind(CliPreferences, {
    getPreferences: async () => [],
    getSessionPreferences: async () => [],
  });
  bindOrRebind(WorkspaceServer, {
    getMostRecentlyUsedWorkspace: async () => undefined,
    setMostRecentlyUsedWorkspace: async () => {},
    removeRecentWorkspace: async () => {},
    getRecentWorkspaces: async () => [],
  });
  bindOrRebind(FileSystemProvider, disabledLocalFileProvider);
  bind(KabiroLanguageGrammars).toSelf().inSingletonScope();
  bind(LanguageGrammarDefinitionContribution).toService(KabiroLanguageGrammars);
  rebind(ApplicationShellOptions).toConstantValue({
    leftPanel: { initialSizeRatio: 0.24 },
    bottomPanel: { initialSizeRatio: 0.28 },
  });
  bind(KabiroStatusBar).toSelf().inSingletonScope();
  rebind(StatusBarImpl).toService(KabiroStatusBar);
  rebind(StatusBar).toService(KabiroStatusBar);
  bind(KabiroWorkspaceLabels).toSelf().inSingletonScope();
  bind(LabelProviderContribution).toService(KabiroWorkspaceLabels);
  rebind(WorkspaceService).to(KabiroWorkspaceSelection).inSingletonScope();
  rebind(FileNavigatorWidget).toDynamicValue(({ container }) => {
    const navigator = createFileNavigatorContainer(container);
    navigator.rebind(FileNavigatorTree).to(KabiroWorkspaceTree).inSingletonScope();
    navigator.rebind(FileNavigatorModel).to(KabiroWorkspaceNavigator).inSingletonScope();
    navigator.rebind(FileNavigatorWidget).to(KabiroWorkspaceWidget).inSingletonScope();
    return navigator.get(FileNavigatorWidget);
  });
  bind(KabiroSourceClient)
    .toDynamicValue(() => new KabiroSourceClient(new URL("./", window.location.href)))
    .inSingletonScope();
  bind(KabiroWorkspaceFiles)
    .toDynamicValue(
      (context) => new KabiroWorkspaceFiles(context.container.get(KabiroSourceClient)),
    )
    .inSingletonScope();
  rebind(FileSearchService)
    .toDynamicValue(
      (context) => new KabiroWorkspaceFileSearch(context.container.get(KabiroSourceClient)),
    )
    .inSingletonScope();
  rebind(SearchInWorkspaceServer)
    .toDynamicValue(
      (context) =>
        new KabiroWorkspaceSearch(
          context.container.get(KabiroSourceClient),
          context.container.get(SearchInWorkspaceClientImpl),
        ),
    )
    .inSingletonScope();
  bind(FileServiceContribution)
    .toDynamicValue(
      (context) => new KabiroWorkspaceFileContribution(context.container.get(KabiroWorkspaceFiles)),
    )
    .inSingletonScope();

  bind(KabiroChromeContribution).toSelf().inSingletonScope();
  bind(FrontendApplicationContribution).toService(KabiroChromeContribution);
  bind(KabiroActivityNavigation).toSelf().inSingletonScope();
  bind(FrontendApplicationContribution).toService(KabiroActivityNavigation);
  bind<ResourceResolver>(ResourceResolver).toDynamicValue(({ container }) => ({
    resolve(uri) {
      if (uri.scheme !== "kabiro-activity") throw new Error("Not a recorded activity diff");
      return container.get(KabiroActivityNavigation).resolve(uri);
    },
  }));

  bind(KabiroLanguageTools).toSelf().inSingletonScope();
  bind(FrontendApplicationContribution).toService(KabiroLanguageTools);
  // Resolving ResourceProvider builds EditorManager itself. Defer the language
  // contribution lookup until an actual dependency document is opened.
  bind<ResourceResolver>(ResourceResolver).toDynamicValue(({ container }) => ({
    resolve(uri) {
      if (uri.scheme !== "kabiro-language") throw new Error("Not a project dependency document");
      return container.get(KabiroLanguageTools).resolve(uri);
    },
  }));

  bind(KabiroRuntimeWidget).toSelf();
  bind(WidgetFactory)
    .toDynamicValue((context) => ({
      id: kabiroRuntimeWidgetID,
      createWidget: () => context.container.get(KabiroRuntimeWidget),
    }))
    .inSingletonScope();
  bindViewContribution(bind, KabiroRuntimeContribution);
  bind(FrontendApplicationContribution).toService(KabiroRuntimeContribution);

  bind(KabiroComputeStatusContribution).toSelf().inSingletonScope();
  bind(FrontendApplicationContribution).toService(KabiroComputeStatusContribution);

  bind(KabiroGitResourceResolver).toSelf().inSingletonScope();
  bind<ResourceResolver>(ResourceResolver).toDynamicValue(({ container }) => ({
    resolve(uri) {
      if (uri.scheme !== kabiroGitScheme) throw new Error("Not a Kabiro Git resource");
      return container.get(KabiroGitResourceResolver).resolve(uri);
    },
  }));
  bind(KabiroScmContribution).toSelf().inSingletonScope();
  bind(FrontendApplicationContribution).toService(KabiroScmContribution);
  bind(CommandContribution).toService(KabiroScmContribution);
  bind(MenuContribution).toService(KabiroScmContribution);
});
