import { Disposable, Emitter } from "@theia/core/lib/common";
import { EnvVariablesServer } from "@theia/core/lib/common/env-variables";
import { KeyStoreService } from "@theia/core/lib/common/key-store";
import { SettingService } from "@theia/core/lib/node/setting-service";
import { ContainerModule } from "@theia/core/shared/inversify";
import { FileSearchService } from "@theia/file-search/lib/common/file-search-service";
import {
  createFileSystemProviderError,
  FileSystemProvider,
  FileSystemProviderCapabilities,
  FileSystemProviderErrorCode,
} from "@theia/filesystem/lib/common/files";
import {
  FileSystemWatcherServer,
  FileSystemWatcherService,
} from "@theia/filesystem/lib/common/filesystem-watcher-protocol";
import {
  FileSystemProviderServer,
  RemoteFileSystemServer,
} from "@theia/filesystem/lib/common/remote-file-system-provider";
import { DiskFileSystemProvider } from "@theia/filesystem/lib/node/disk-file-system-provider";
import { FileDownloadEndpoint } from "@theia/filesystem/lib/node/download/file-download-endpoint";
import { NodeFileUploadService } from "@theia/filesystem/lib/node/upload/node-file-upload-service";
import {
  type PreferenceStorage,
  PreferenceStorageFactory,
} from "@theia/preferences/lib/common/abstract-resource-preference-provider";
import {
  type SearchInWorkspaceClient,
  SearchInWorkspaceServer,
} from "@theia/search-in-workspace/lib/common/search-in-workspace-interface";
import { WorkspaceServer } from "@theia/workspace/lib/common/workspace-protocol";
import { DefaultWorkspaceServer } from "@theia/workspace/lib/node/default-workspace-server";

const noop = () => {};
const noopAsync = async () => {};
const emptyArray = async () => [];
const undef = async () => undefined;
const failRead = async (): Promise<never> => {
  throw createFileSystemProviderError(
    "Local backend filesystem is disabled on the shared developer IDE",
    FileSystemProviderErrorCode.FileNotFound,
  );
};
const failWrite = async (): Promise<never> => {
  throw createFileSystemProviderError(
    "Local backend filesystem is read-only and disabled on the shared developer IDE",
    FileSystemProviderErrorCode.NoPermissions,
  );
};

const statelessRemoteFs: RemoteFileSystemServer = {
  setClient: noop,
  dispose: noop,
  getCapabilities: async () => FileSystemProviderCapabilities.Readonly,
  getReadOnlyMessage: undef,
  stat: failRead,
  access: failRead,
  fsPath: failRead,
  open: failRead,
  close: noopAsync,
  read: failRead,
  readFileStream: failRead,
  readFile: failRead,
  write: failWrite,
  writeFile: failWrite,
  delete: failWrite,
  mkdir: failWrite,
  readdir: failRead,
  rename: failWrite,
  copy: failWrite,
  watch: noopAsync,
  unwatch: noopAsync,
  updateFile: failWrite,
};

const statelessDiskFs: FileSystemProvider & Disposable = {
  capabilities: FileSystemProviderCapabilities.Readonly,
  onDidChangeCapabilities: new Emitter<void>().event,
  onDidChangeFile: new Emitter<never>().event,
  onFileWatchError: new Emitter<void>().event,
  watch: () => Disposable.NULL,
  stat: failRead,
  mkdir: failWrite,
  readdir: failRead,
  delete: failWrite,
  rename: failWrite,
  readFile: failRead,
  writeFile: failWrite,
  dispose: noop,
};

const statelessWorkspace: WorkspaceServer = {
  getMostRecentlyUsedWorkspace: undef,
  setMostRecentlyUsedWorkspace: noopAsync,
  removeRecentWorkspace: noopAsync,
  getRecentWorkspaces: emptyArray,
};

const statelessFileSearch: FileSearchService = { find: emptyArray };

function createStatelessSearchServer(): SearchInWorkspaceServer {
  let client: SearchInWorkspaceClient | undefined;
  let nextSearchID = 0;
  return {
    setClient(next) {
      client = next;
    },
    async search() {
      const id = ++nextSearchID;
      client?.onDone(id);
      return id;
    },
    cancel: noopAsync,
    dispose() {
      client = undefined;
    },
  };
}

const statelessEnv: EnvVariablesServer = {
  getExecPath: async () => "",
  getVariables: emptyArray,
  getValue: undef,
  getConfigDirUri: async () => "file:///.theia",
  getHomeDirUri: async () => "file:///",
  getDrives: emptyArray,
};

const statelessKeyStore: KeyStoreService = {
  setPassword: noopAsync,
  getPassword: undef,
  deletePassword: async () => false,
  findPassword: undef,
  findCredentials: emptyArray,
  keys: emptyArray,
};

const statelessSettings: SettingService = { set: noopAsync, get: undef };

const statelessPreferenceStorage: PreferenceStorage = {
  writeValue: async () => false,
  onDidChangeFileContent: () => Disposable.NULL,
  read: failRead,
  dispose: noop,
};

const statelessWatcher: FileSystemWatcherService & FileSystemWatcherServer = {
  setClient: noop,
  dispose: noop,
  watchFileChanges: async () => 0,
  unwatchFileChanges: noopAsync,
};

const disabledHttpEndpoint = { configure: noop };

/**
 * Shared developer-ide pods serve multiple authenticated users from one stateless
 * Node.js process. All real workspace files, git, search, terminals, and LSP traffic
 * go through Kabiro's per-user authenticated `/__kabiro/...` proxy to each user's
 * Substrate Actor. Neutralize every backend service that touches pod disk, `/home/node`,
 * `settings.json`, `recentworkspace.json`, pod env vars, or process-global memory.
 */
export default new ContainerModule((_bind, _unbind, _isBound, rebind) => {
  rebind(FileSystemWatcherService).toConstantValue(statelessWatcher);
  rebind(FileSystemWatcherServer).toConstantValue(statelessWatcher);
  rebind(DiskFileSystemProvider).toConstantValue(
    statelessDiskFs as unknown as DiskFileSystemProvider,
  );
  rebind(FileSystemProvider).toService(DiskFileSystemProvider);
  rebind(FileSystemProviderServer).toConstantValue(
    statelessRemoteFs as unknown as FileSystemProviderServer,
  );
  rebind(RemoteFileSystemServer).toService(FileSystemProviderServer);
  rebind(NodeFileUploadService).toConstantValue(
    disabledHttpEndpoint as unknown as NodeFileUploadService,
  );
  rebind(FileDownloadEndpoint).toConstantValue(
    disabledHttpEndpoint as unknown as FileDownloadEndpoint,
  );
  rebind(DefaultWorkspaceServer).toConstantValue(
    statelessWorkspace as unknown as DefaultWorkspaceServer,
  );
  rebind(WorkspaceServer).toService(DefaultWorkspaceServer);
  rebind(FileSearchService).toConstantValue(statelessFileSearch);
  rebind(SearchInWorkspaceServer).toDynamicValue(createStatelessSearchServer);
  rebind(PreferenceStorageFactory).toFactory(() => () => statelessPreferenceStorage);
  rebind(EnvVariablesServer).toConstantValue(statelessEnv);
  rebind(KeyStoreService).toConstantValue(statelessKeyStore);
  rebind(SettingService).toConstantValue(statelessSettings);
});
