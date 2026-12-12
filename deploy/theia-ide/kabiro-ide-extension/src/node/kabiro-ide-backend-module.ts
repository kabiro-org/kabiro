import { Disposable, Emitter } from "@theia/core/lib/common";
import { EnvVariablesServer } from "@theia/core/lib/common/env-variables";
import { KeyStoreService } from "@theia/core/lib/common/key-store";
import { SettingService } from "@theia/core/lib/node/setting-service";
import { ContainerModule, injectable } from "@theia/core/shared/inversify";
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

const disabledReadError = () =>
  createFileSystemProviderError(
    "Local backend filesystem is disabled on the shared developer IDE",
    FileSystemProviderErrorCode.FileNotFound,
  );

const disabledWriteError = () =>
  createFileSystemProviderError(
    "Local backend filesystem is read-only and disabled on the shared developer IDE",
    FileSystemProviderErrorCode.NoPermissions,
  );

@injectable()
class StatelessRemoteFileSystemServer implements RemoteFileSystemServer {
  setClient(): void {}
  dispose(): void {}
  async getCapabilities(): Promise<FileSystemProviderCapabilities> {
    return FileSystemProviderCapabilities.Readonly;
  }
  async getReadOnlyMessage(): Promise<undefined> {
    return undefined;
  }
  async stat(): Promise<never> {
    throw disabledReadError();
  }
  async access(): Promise<never> {
    throw disabledReadError();
  }
  async fsPath(): Promise<never> {
    throw disabledReadError();
  }
  async open(): Promise<never> {
    throw disabledReadError();
  }
  async close(): Promise<void> {}
  async read(): Promise<never> {
    throw disabledReadError();
  }
  async readFileStream(): Promise<never> {
    throw disabledReadError();
  }
  async readFile(): Promise<never> {
    throw disabledReadError();
  }
  async write(): Promise<never> {
    throw disabledWriteError();
  }
  async writeFile(): Promise<never> {
    throw disabledWriteError();
  }
  async delete(): Promise<never> {
    throw disabledWriteError();
  }
  async mkdir(): Promise<never> {
    throw disabledWriteError();
  }
  async readdir(): Promise<never> {
    throw disabledReadError();
  }
  async rename(): Promise<never> {
    throw disabledWriteError();
  }
  async copy(): Promise<never> {
    throw disabledWriteError();
  }
  async watch(): Promise<void> {}
  async unwatch(): Promise<void> {}
  async updateFile(): Promise<never> {
    throw disabledWriteError();
  }
}

@injectable()
class StatelessDiskFileSystemProvider implements FileSystemProvider {
  readonly capabilities = FileSystemProviderCapabilities.Readonly;
  readonly onDidChangeCapabilities = new Emitter<void>().event;
  readonly onDidChangeFile = new Emitter<never>().event;
  readonly onFileWatchError = new Emitter<void>().event;
  watch(): Disposable {
    return Disposable.NULL;
  }
  async stat(): Promise<never> {
    throw disabledReadError();
  }
  async mkdir(): Promise<never> {
    throw disabledWriteError();
  }
  async readdir(): Promise<never> {
    throw disabledReadError();
  }
  async delete(): Promise<never> {
    throw disabledWriteError();
  }
  async rename(): Promise<never> {
    throw disabledWriteError();
  }
  async readFile(): Promise<never> {
    throw disabledReadError();
  }
  async writeFile(): Promise<never> {
    throw disabledWriteError();
  }
  dispose(): void {}
}

@injectable()
class StatelessWorkspaceServer implements WorkspaceServer {
  async getMostRecentlyUsedWorkspace(): Promise<undefined> {
    return undefined;
  }
  async setMostRecentlyUsedWorkspace(): Promise<void> {}
  async removeRecentWorkspace(): Promise<void> {}
  async getRecentWorkspaces(): Promise<string[]> {
    return [];
  }
}

@injectable()
class StatelessFileSearchService implements FileSearchService {
  async find(): Promise<string[]> {
    return [];
  }
}

@injectable()
class StatelessSearchInWorkspaceServer implements SearchInWorkspaceServer {
  private client: SearchInWorkspaceClient | undefined;
  private nextSearchID = 0;

  setClient(client: SearchInWorkspaceClient | undefined): void {
    this.client = client;
  }
  async search(): Promise<number> {
    const id = ++this.nextSearchID;
    this.client?.onDone(id);
    return id;
  }
  async cancel(): Promise<void> {}
  dispose(): void {
    this.client = undefined;
  }
}

@injectable()
class StatelessEnvVariablesServer implements EnvVariablesServer {
  async getExecPath(): Promise<string> {
    return "";
  }
  async getVariables(): Promise<[]> {
    return [];
  }
  async getValue(): Promise<undefined> {
    return undefined;
  }
  async getConfigDirUri(): Promise<string> {
    return "file:///.theia";
  }
  async getHomeDirUri(): Promise<string> {
    return "file:///";
  }
  async getDrives(): Promise<string[]> {
    return [];
  }
}

@injectable()
class StatelessKeyStoreService implements KeyStoreService {
  async setPassword(): Promise<void> {}
  async getPassword(): Promise<undefined> {
    return undefined;
  }
  async deletePassword(): Promise<boolean> {
    return false;
  }
  async findPassword(): Promise<undefined> {
    return undefined;
  }
  async findCredentials(): Promise<[]> {
    return [];
  }
  async keys(): Promise<string[]> {
    return [];
  }
}

@injectable()
class StatelessSettingService implements SettingService {
  async set(): Promise<void> {}
  async get(): Promise<undefined> {
    return undefined;
  }
}

const statelessPreferenceStorage: PreferenceStorage = {
  async writeValue(): Promise<boolean> {
    return false;
  },
  onDidChangeFileContent: () => Disposable.NULL,
  async read(): Promise<never> {
    throw disabledReadError();
  },
  dispose(): void {},
};

const statelessWatcherService: FileSystemWatcherService = {
  setClient(): void {},
  dispose(): void {},
  async watchFileChanges(): Promise<number> {
    return 0;
  },
  async unwatchFileChanges(): Promise<void> {},
};

const statelessWatcherServer: FileSystemWatcherServer = {
  setClient(): void {},
  dispose(): void {},
  async watchFileChanges(): Promise<number> {
    return 0;
  },
  async unwatchFileChanges(): Promise<void> {},
};

const disabledHttpEndpoint = {
  configure(): void {},
};

/**
 * Shared developer-ide pods serve multiple authenticated users from one stateless
 * Node.js process. All real workspace files, git, search, terminals, and LSP traffic
 * go through Kabiro's per-user authenticated `/__kabiro/...` proxy to each user's
 * Substrate Actor. Neutralize every backend service that touches pod disk, `/home/node`,
 * `settings.json`, `recentworkspace.json`, pod env vars, or process-global memory.
 */
export default new ContainerModule((_bind, _unbind, _isBound, rebind) => {
  rebind(FileSystemWatcherService).toConstantValue(statelessWatcherService);
  rebind(FileSystemWatcherServer).toConstantValue(statelessWatcherServer);
  rebind(DiskFileSystemProvider)
    .to(StatelessDiskFileSystemProvider as unknown as typeof DiskFileSystemProvider)
    .inSingletonScope();
  rebind(FileSystemProvider).toService(DiskFileSystemProvider);
  rebind(FileSystemProviderServer)
    .to(StatelessRemoteFileSystemServer as unknown as typeof FileSystemProviderServer)
    .inTransientScope();
  rebind(RemoteFileSystemServer).toService(FileSystemProviderServer);
  rebind(NodeFileUploadService).toConstantValue(
    disabledHttpEndpoint as unknown as NodeFileUploadService,
  );
  rebind(FileDownloadEndpoint).toConstantValue(
    disabledHttpEndpoint as unknown as FileDownloadEndpoint,
  );
  rebind(DefaultWorkspaceServer)
    .to(StatelessWorkspaceServer as unknown as typeof DefaultWorkspaceServer)
    .inSingletonScope();
  rebind(WorkspaceServer).toService(DefaultWorkspaceServer);
  rebind(FileSearchService).to(StatelessFileSearchService).inSingletonScope();
  rebind(SearchInWorkspaceServer).to(StatelessSearchInWorkspaceServer).inTransientScope();
  rebind(PreferenceStorageFactory).toFactory(() => () => statelessPreferenceStorage);
  rebind(EnvVariablesServer).to(StatelessEnvVariablesServer).inSingletonScope();
  rebind(KeyStoreService).to(StatelessKeyStoreService).inSingletonScope();
  rebind(SettingService).to(StatelessSettingService).inSingletonScope();
});
