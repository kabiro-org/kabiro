import { readdir } from "node:fs/promises";
import path from "node:path";
import { Disposable, Emitter } from "@theia/core/lib/common";
import { EnvVariablesServer } from "@theia/core/lib/common/env-variables";
import { KeyStoreService } from "@theia/core/lib/common/key-store";
import {
  BackendApplicationContribution,
  BackendApplicationPath,
  EarlyExpressMiddleware,
} from "@theia/core/lib/node/backend-application";
import { SettingService } from "@theia/core/lib/node/setting-service";
import { ContainerModule, inject, injectable } from "@theia/core/shared/inversify";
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
import { PreferenceStorageFactory } from "@theia/preferences/lib/common/abstract-resource-preference-provider";
import {
  type SearchInWorkspaceClient,
  SearchInWorkspaceServer,
} from "@theia/search-in-workspace/lib/common/search-in-workspace-interface";
import { WorkspaceServer } from "@theia/workspace/lib/common/workspace-protocol";
import { DefaultWorkspaceServer } from "@theia/workspace/lib/node/default-workspace-server";

const noop = () => {};
const noopAsync = async () => undefined;
const empty = async () => [];
const emptyEvent = new Emitter<never>().event;
const fsErr = (msg: string, code: FileSystemProviderErrorCode) => async (): Promise<never> => {
  throw createFileSystemProviderError(msg, code);
};
const failRead = fsErr(
  "Local backend filesystem is disabled on the shared developer IDE",
  FileSystemProviderErrorCode.FileNotFound,
);
const failWrite = fsErr(
  "Local backend filesystem is read-only and disabled on the shared developer IDE",
  FileSystemProviderErrorCode.NoPermissions,
);
const WRITE_OPS = new Set([
  "write",
  "writeFile",
  "delete",
  "mkdir",
  "rename",
  "copy",
  "updateFile",
]);
const fsFallback = (p: string) => (WRITE_OPS.has(p) ? failWrite : failRead);

const stub = (
  overrides: Record<string, unknown> = {},
  fallback: (prop: string) => unknown = () => noopAsync,
): unknown =>
  new Proxy(overrides, {
    get: (t, p) =>
      typeof p === "symbol" || p === "then" ? undefined : Object.hasOwn(t, p) ? t[p] : fallback(p),
  });

const BROTLI_CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".js": "text/javascript",
  ".map": "application/json",
  ".css": "text/css",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".ttf": "font/ttf",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".eot": "application/vnd.ms-fontobject",
  ".json": "application/json",
};

@injectable()
class KabiroBrotliAssetsContribution implements BackendApplicationContribution {
  constructor(
    @inject(EarlyExpressMiddleware) private readonly earlyMiddleware: EarlyExpressMiddleware,
  ) {}

  async initialize(): Promise<void> {
    const appPath = process.env.THEIA_APP_PROJECT_PATH || BackendApplicationPath;
    const frontendDir = path.join(appPath, "lib", "frontend");
    const brotliAssets = new Map<string, string>();
    try {
      const entries = await readdir(frontendDir, { recursive: true });
      for (const entry of entries) {
        if (!entry.endsWith(".br")) continue;
        const assetRel = entry.slice(0, -3).replaceAll("\\", "/");
        const contentType = BROTLI_CONTENT_TYPES[path.extname(assetRel)];
        if (contentType) brotliAssets.set(`/${assetRel}`, contentType);
      }
    } catch {}
    if (!brotliAssets.size) return;

    this.earlyMiddleware.handlers.push((req, res, next) => {
      if (req.method !== "GET" && req.method !== "HEAD") return next();
      const contentType = brotliAssets.get(req.path);
      if (!contentType || req.acceptsEncodings("br") !== "br") return next();
      const queryIndex = req.url.indexOf("?");
      const query = queryIndex >= 0 ? req.url.slice(queryIndex) : "";
      req.url = `${req.path}.br${query}`;
      res.set("Content-Encoding", "br");
      res.set("Content-Type", contentType);
      res.vary("Accept-Encoding");
      next();
    });
  }
}

/** Neutralize every backend service that touches shared pod disk, env vars, or global state. */
export default new ContainerModule((bind, _unbind, _isBound, rebind) => {
  bind(KabiroBrotliAssetsContribution).toSelf().inSingletonScope();
  bind(BackendApplicationContribution).toService(KabiroBrotliAssetsContribution);
  const watcher = stub({ setClient: noop, dispose: noop, watchFileChanges: async () => 0 });
  const endpoint = stub({ configure: noop });
  const prefStorage = stub({
    writeValue: async () => false,
    onDidChangeFileContent: () => Disposable.NULL,
    read: failRead,
    dispose: noop,
  });
  const ro = FileSystemProviderCapabilities.FileReadWrite | FileSystemProviderCapabilities.Readonly;
  const bindings: ReadonlyArray<readonly [unknown, unknown]> = [
    [FileSystemWatcherService, watcher],
    [FileSystemWatcherServer, watcher],
    [
      DiskFileSystemProvider,
      stub(
        {
          capabilities: ro,
          onDidChangeCapabilities: emptyEvent,
          onDidChangeFile: emptyEvent,
          onFileWatchError: emptyEvent,
          watch: () => Disposable.NULL,
          dispose: noop,
        },
        fsFallback,
      ),
    ],
    [
      FileSystemProviderServer,
      stub(
        {
          setClient: noop,
          dispose: noop,
          getCapabilities: async () => ro,
          getReadOnlyMessage: noopAsync,
          close: noopAsync,
          watch: noopAsync,
          unwatch: noopAsync,
        },
        fsFallback,
      ),
    ],
    [NodeFileUploadService, endpoint],
    [FileDownloadEndpoint, endpoint],
    [DefaultWorkspaceServer, stub({ getRecentWorkspaces: empty })],
    [FileSearchService, stub({ find: empty })],
    [
      EnvVariablesServer,
      stub({
        getExecPath: async () => "",
        getVariables: empty,
        getConfigDirUri: async () => "file:///.theia",
        getHomeDirUri: async () => "file:///",
        getDrives: empty,
      }),
    ],
    [
      KeyStoreService,
      stub({ deletePassword: async () => false, findCredentials: empty, keys: empty }),
    ],
    [SettingService, stub()],
  ];
  for (const [id, val] of bindings) rebind(id as never).toConstantValue(val as never);
  for (const [alias, target] of [
    [FileSystemProvider, DiskFileSystemProvider],
    [RemoteFileSystemServer, FileSystemProviderServer],
    [WorkspaceServer, DefaultWorkspaceServer],
  ] as const)
    rebind(alias as never).toService(target as never);
  rebind(PreferenceStorageFactory).toFactory(() => () => prefStorage);
  rebind(SearchInWorkspaceServer).toDynamicValue(() => {
    let client: SearchInWorkspaceClient | undefined;
    let nextID = 0;
    return stub({
      setClient: (c: SearchInWorkspaceClient | undefined) => {
        client = c;
      },
      search: async () => {
        const id = ++nextID;
        client?.onDone(id);
        return id;
      },
      dispose: () => {
        client = undefined;
      },
    }) as SearchInWorkspaceServer;
  });
});
