import type { Disposable } from "@theia/core/lib/common/disposable";
import { Emitter, Event } from "@theia/core/lib/common/event";
import URI from "@theia/core/lib/common/uri";
import type {
  FileService,
  FileServiceContribution,
} from "@theia/filesystem/lib/browser/file-service";
import {
  createFileSystemProviderError,
  type FileChange,
  FileChangeType,
  type FileDeleteOptions,
  FileOperationError,
  FileOperationResult,
  type FileOverwriteOptions,
  FileSystemProviderCapabilities,
  FileSystemProviderErrorCode,
  type FileSystemProviderWithFileReadWriteCapability,
  FileType,
  type FileWriteOptions,
  type Stat,
  type WatchOptions,
} from "@theia/filesystem/lib/common/files";
import {
  type SourceChange,
  SourceResponseError,
  type SourceTransport,
  validateWorkspaceResource,
  workspaceScheme,
} from "./kabiro-source-client";

export { workspaceScheme };

const optionalConfig = /^\.(?:theia|vscode)\/(?:settings|tasks|launch)\.json$/;
const fsError = (msg: string, code: FileSystemProviderErrorCode) =>
  createFileSystemProviderError(msg, code);
const CODE_BY_STATUS: Record<number, FileSystemProviderErrorCode> = {
  403: FileSystemProviderErrorCode.NoPermissions,
  404: FileSystemProviderErrorCode.FileNotFound,
  413: FileSystemProviderErrorCode.FileTooLarge,
};
const CHANGE_TYPE = {
  added: FileChangeType.ADDED,
  deleted: FileChangeType.DELETED,
  updated: FileChangeType.UPDATED,
} as const;

export function workspaceResource(resource: URI): {
  readonly workspaceID: string;
  readonly path: string;
} {
  const result = validateWorkspaceResource(
    resource.scheme,
    resource.authority,
    resource.path.toString(),
    resource.query,
    resource.fragment,
  );
  if ("error" in result) throw fsError(result.error, FileSystemProviderErrorCode.NoPermissions);
  return result;
}

function sourceStat(value: unknown): Stat {
  const v = value as Record<string, unknown> | null;
  if (
    !v ||
    typeof v !== "object" ||
    (v["kind"] !== "file" && v["kind"] !== "directory") ||
    typeof v["size"] !== "number" ||
    !Number.isSafeInteger(v["size"]) ||
    v["size"] < 0 ||
    typeof v["mtime"] !== "number" ||
    !Number.isFinite(v["mtime"]) ||
    typeof v["ctime"] !== "number" ||
    !Number.isFinite(v["ctime"])
  )
    throw fsError("Invalid source metadata", FileSystemProviderErrorCode.Unavailable);
  return {
    type: v["kind"] === "file" ? FileType.File : FileType.Directory,
    size: v["size"],
    mtime: v["mtime"],
    ctime: v["ctime"],
  };
}

function sourceFile(value: unknown): { readonly content: Uint8Array; readonly version: string } {
  sourceStat(value);
  const v = value as Record<string, unknown>;
  if (
    typeof v["content"] !== "string" ||
    v["content"].length > 3 << 20 ||
    typeof v["version"] !== "string" ||
    !/^[a-f0-9]{64}$/.test(v["version"])
  )
    throw fsError("Invalid source content", FileSystemProviderErrorCode.Unavailable);
  const ByteArray = Uint8Array as Uint8ArrayConstructor & {
    fromBase64?: (input: string) => Uint8Array;
  };
  let content: Uint8Array;
  if (typeof ByteArray.fromBase64 === "function") content = ByteArray.fromBase64(v["content"]);
  else {
    const raw = atob(v["content"]);
    content = Uint8Array.from(raw, (ch) => ch.charCodeAt(0));
  }
  if (content.length > 2 << 20)
    throw fsError("Source file is too large", FileSystemProviderErrorCode.FileTooLarge);
  return { content, version: v["version"] };
}

function base64(content: Uint8Array): string {
  const withToBase64 = content as Uint8Array & { toBase64?: () => string };
  if (typeof withToBase64.toBase64 === "function") return withToBase64.toBase64();
  const chunks: string[] = [];
  for (let i = 0; i < content.length; i += 32768)
    chunks.push(String.fromCharCode(...content.subarray(i, i + 32768)));
  return btoa(chunks.join(""));
}

export class KabiroWorkspaceFiles
  implements FileSystemProviderWithFileReadWriteCapability, Disposable
{
  readonly capabilities =
    FileSystemProviderCapabilities.FileReadWrite | FileSystemProviderCapabilities.PathCaseSensitive;
  readonly onDidChangeCapabilities = Event.None;
  readonly onFileWatchError = Event.None;
  private readonly changes = new Emitter<readonly FileChange[]>();
  private readonly connectionChanges = new Emitter<ReadonlyMap<string, boolean>>();
  private readonly disconnected = new Map<string, boolean>();
  readonly onDidChangeFile = this.changes.event;
  readonly onWatchConnectionChanged = this.connectionChanges.event;
  private readonly versions = new Map<string, string>();
  private readonly dirMeta = new Map<string, { stat: Stat; expires: number }>();
  private readonly cfgListings = new Map<
    string,
    { names: Promise<ReadonlySet<string>>; expires: number }
  >();
  private readonly watches = new Map<string, { references: number; close: () => void }>();

  constructor(private readonly transport: SourceTransport) {}

  private watchConnection(workspaceID: string, retrying: boolean | undefined) {
    if (retrying === undefined) {
      if (!this.disconnected.delete(workspaceID)) return;
    } else {
      if (this.disconnected.get(workspaceID) === retrying) return;
      this.disconnected.set(workspaceID, retrying);
    }
    this.connectionChanges.fire(new Map(this.disconnected));
  }

  private async request(
    resource: URI,
    operation: "stat" | "list" | "read" | "write" | "mkdir" | "rename" | "delete",
    extras: Readonly<Record<string, unknown>> = {},
  ): Promise<unknown> {
    const { workspaceID, path } = workspaceResource(resource);
    try {
      return await this.transport.request(workspaceID, operation, { ...extras, path });
    } catch (error) {
      if (!(error instanceof SourceResponseError)) throw error;
      if (error.status === 409)
        throw new FileOperationError(error.message, FileOperationResult.FILE_MODIFIED_SINCE);
      throw fsError(
        error.message,
        CODE_BY_STATUS[error.status] ?? FileSystemProviderErrorCode.Unavailable,
      );
    }
  }

  private async absentConfiguration(resource: URI): Promise<boolean> {
    const { workspaceID, path } = workspaceResource(resource);
    if (!optionalConfig.test(path)) return false;
    let dir = new URI(`${workspaceScheme}://${workspaceID}/`);
    for (const part of path.split("/")) {
      const key = dir.toString();
      const now = performance.now();
      let listing = this.cfgListings.get(key);
      if (!listing || listing.expires <= now) {
        const names = this.request(dir, "list").then(
          (entries) =>
            new Set(
              Array.isArray(entries)
                ? entries.flatMap((e) => (e && typeof e.name === "string" ? [e.name] : []))
                : [],
            ),
        );
        listing = { names, expires: now + 2000 };
        this.cfgListings.set(key, listing);
        names.catch(() => this.cfgListings.delete(key));
      }
      let names: ReadonlySet<string>;
      try {
        names = await listing.names;
      } catch {
        return false;
      }
      if (!names.has(part)) return true;
      dir = dir.resolve(part);
    }
    return false;
  }

  private async ensurePresent(resource: URI) {
    if (await this.absentConfiguration(resource))
      throw fsError("Source entry was not found", FileSystemProviderErrorCode.FileNotFound);
  }

  async stat(resource: URI): Promise<Stat> {
    const key = resource.toString();
    const listed = this.dirMeta.get(key);
    this.dirMeta.delete(key);
    if (listed && listed.expires > performance.now()) return listed.stat;
    await this.ensurePresent(resource);
    return sourceStat(await this.request(resource, "stat"));
  }

  async readdir(resource: URI): Promise<[string, FileType][]> {
    const entries = await this.request(resource, "list");
    if (!Array.isArray(entries) || entries.length > 10000)
      throw new Error("Invalid source directory");
    const directory = entries.map((entry: unknown) => {
      const e = entry as { name?: unknown } | null;
      if (
        !e ||
        typeof e !== "object" ||
        typeof e.name !== "string" ||
        !e.name ||
        /[/\\]/.test(e.name)
      )
        throw new Error("Invalid source entry");
      const child = resource.resolve(e.name);
      workspaceResource(child);
      return { name: e.name, key: child.toString(), stat: sourceStat(entry) };
    });
    const now = performance.now();
    for (const [k, v] of this.dirMeta) if (v.expires <= now) this.dirMeta.delete(k);
    for (const e of directory) {
      if (this.dirMeta.size >= 2048) {
        const oldest = this.dirMeta.keys().next().value;
        if (oldest) this.dirMeta.delete(oldest);
      }
      this.dirMeta.set(e.key, { stat: e.stat, expires: now + 1000 });
    }
    return directory.map((e) => [e.name, e.stat.type]);
  }

  async readFile(resource: URI): Promise<Uint8Array> {
    await this.ensurePresent(resource);
    const file = sourceFile(await this.request(resource, "read"));
    this.versions.set(resource.toString(), file.version);
    return file.content;
  }

  async writeFile(resource: URI, content: Uint8Array, options: FileWriteOptions): Promise<void> {
    this.clearDirectoryMetadata(resource.authority);
    if (content.length > 2 << 20)
      throw fsError("Source file is too large", FileSystemProviderErrorCode.FileTooLarge);
    const observed = this.versions.get(resource.toString());
    if (!observed && !options.create)
      throw fsError("Read the source before saving", FileSystemProviderErrorCode.FileNotFound);
    if (observed && !options.overwrite)
      throw fsError("Source already exists", FileSystemProviderErrorCode.FileExists);
    const file = sourceFile(
      await this.request(resource, "write", { content: base64(content), version: observed ?? "" }),
    );
    this.versions.set(resource.toString(), file.version);
  }

  async mkdir(resource: URI): Promise<void> {
    this.clearDirectoryMetadata(resource.authority);
    await this.request(resource, "mkdir");
  }

  async delete(resource: URI, options: FileDeleteOptions): Promise<void> {
    this.clearDirectoryMetadata(resource.authority);
    await this.request(resource, "delete", { recursive: options.recursive });
    this.versions.delete(resource.toString());
  }

  async rename(from: URI, to: URI, options: FileOverwriteOptions): Promise<void> {
    this.clearDirectoryMetadata(from.authority);
    const [src, dst] = [workspaceResource(from), workspaceResource(to)];
    if (src.workspaceID !== dst.workspaceID)
      throw fsError(
        "Cannot move source across Workspaces",
        FileSystemProviderErrorCode.NoPermissions,
      );
    await this.request(from, "rename", { destination: dst.path, overwrite: options.overwrite });
    this.versions.delete(from.toString());
    this.versions.delete(to.toString());
  }

  private changed(workspaceID: string, change: SourceChange): void {
    this.clearDirectoryMetadata(workspaceID);
    const root = new URI(`${workspaceScheme}://${workspaceID}/`);
    const resource = change.path ? root.resolve(change.path) : root;
    workspaceResource(resource);
    if (change.kind === "resync") {
      this.watchConnection(workspaceID, undefined);
      const observed = [...this.versions.keys()]
        .map((u) => new URI(u))
        .filter((u) => u.authority === workspaceID);
      this.changes.fire(
        [root, ...observed].map((r) => ({ resource: r, type: FileChangeType.UPDATED })),
      );
    } else this.changes.fire([{ resource, type: CHANGE_TYPE[change.kind] }]);
  }

  watch(resource: URI, _options: WatchOptions): Disposable {
    const { workspaceID } = workspaceResource(resource);
    let shared = this.watches.get(workspaceID);
    if (!shared) {
      shared = {
        references: 0,
        close: this.transport.watch(
          workspaceID,
          (change) => this.changed(workspaceID, change),
          (retrying = true) => {
            this.clearDirectoryMetadata(workspaceID);
            this.watchConnection(workspaceID, retrying);
          },
        ),
      };
      this.watches.set(workspaceID, shared);
    }
    shared.references++;
    let disposed = false;
    return {
      dispose: () => {
        if (disposed) return;
        disposed = true;
        if (--shared.references === 0) {
          shared.close();
          this.watches.delete(workspaceID);
          this.watchConnection(workspaceID, undefined);
        }
      },
    };
  }

  private clearDirectoryMetadata(workspaceID: string): void {
    const prefix = `${workspaceScheme}://${workspaceID}/`;
    for (const cache of [this.cfgListings, this.dirMeta])
      for (const key of cache.keys()) if (key.startsWith(prefix)) cache.delete(key);
  }

  dispose(): void {
    for (const watch of this.watches.values()) watch.close();
    this.watches.clear();
    this.versions.clear();
    this.dirMeta.clear();
    this.cfgListings.clear();
    this.changes.dispose();
    this.connectionChanges.dispose();
  }
}

export class KabiroWorkspaceFileContribution implements FileServiceContribution {
  constructor(private readonly provider: KabiroWorkspaceFiles) {}
  registerFileSystemProviders(service: FileService): void {
    service.registerProvider(workspaceScheme, this.provider);
  }
}
