import type { Disposable } from "@theia/core/lib/common/disposable";
import { Emitter, Event } from "@theia/core/lib/common/event";
import URI from "@theia/core/lib/common/uri";
import type {
  FileService,
  FileServiceContribution,
} from "@theia/filesystem/lib/browser/file-service";
import {
  createFileSystemProviderError as fsError,
  type FileChange,
  FileChangeType,
  type FileDeleteOptions,
  FileOperationError,
  FileOperationResult,
  type FileOverwriteOptions,
  FileSystemProviderCapabilities,
  FileSystemProviderErrorCode as ErrCode,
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

type WireStat = { kind: "file" | "directory"; size: number; mtime: number; ctime: number };
type WireEntry = WireStat & { name: string };
type WireFile = WireStat & { content?: string; version: string };

const CODE_BY_STATUS: Record<number, ErrCode> = {
  403: ErrCode.NoPermissions,
  404: ErrCode.FileNotFound,
  413: ErrCode.FileTooLarge,
};
const CHANGE_TYPE = {
  added: FileChangeType.ADDED,
  deleted: FileChangeType.DELETED,
  updated: FileChangeType.UPDATED,
} as const;

export function workspaceResource(r: URI) {
  const res = validateWorkspaceResource(
    r.scheme,
    r.authority,
    r.path.toString(),
    r.query,
    r.fragment,
  );
  if ("error" in res) throw fsError(res.error, ErrCode.NoPermissions);
  return res;
}

const toStat = (v: WireStat): Stat => ({
  type: v.kind === "file" ? FileType.File : FileType.Directory,
  size: v.size,
  mtime: v.mtime,
  ctime: v.ctime,
});

const MAX_WORKSPACE_FILE_BYTES = 32 << 20;

function decodeFile(v: WireFile) {
  const raw = v.content ?? "";
  const ctor = Uint8Array as Uint8ArrayConstructor & { fromBase64?: (input: string) => Uint8Array };
  const content = raw
    ? typeof ctor.fromBase64 === "function"
      ? ctor.fromBase64(raw)
      : Uint8Array.from(atob(raw), (ch) => ch.charCodeAt(0))
    : new Uint8Array(0);
  if (content.length > MAX_WORKSPACE_FILE_BYTES)
    throw fsError("Source file is too large", ErrCode.FileTooLarge);
  return { content, version: v.version };
}

function encodeBase64(content: Uint8Array): string {
  const modern = content as Uint8Array & { toBase64?: () => string };
  if (typeof modern.toBase64 === "function") return modern.toBase64();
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
  readonly #changes = new Emitter<readonly FileChange[]>();
  readonly #connectionChanges = new Emitter<ReadonlyMap<string, boolean>>();
  readonly #disconnected = new Map<string, boolean>();
  readonly #versions = new Map<string, string>();
  readonly #dirMeta = new Map<string, { stat: Stat; expires: number }>();
  readonly #watches = new Map<string, { references: number; close: () => void }>();
  readonly onDidChangeFile = this.#changes.event;
  readonly onWatchConnectionChanged = this.#connectionChanges.event;

  constructor(private readonly transport: SourceTransport) {}

  #watchConnection(ws: string, retrying: boolean | undefined) {
    if (retrying === undefined) {
      if (!this.#disconnected.delete(ws)) return;
    } else {
      if (this.#disconnected.get(ws) === retrying) return;
      this.#disconnected.set(ws, retrying);
    }
    this.#connectionChanges.fire(new Map(this.#disconnected));
  }

  async #request<T = unknown>(
    resource: URI,
    op: "stat" | "list" | "read" | "write" | "mkdir" | "rename" | "delete",
    extras: Readonly<Record<string, unknown>> = {},
  ): Promise<T> {
    const { workspaceID, path } = workspaceResource(resource);
    try {
      return (await this.transport.request(workspaceID, op, { ...extras, path })) as T;
    } catch (e) {
      if (!(e instanceof SourceResponseError)) throw e;
      if (e.status === 409)
        throw new FileOperationError(e.message, FileOperationResult.FILE_MODIFIED_SINCE);
      throw fsError(e.message, CODE_BY_STATUS[e.status] ?? ErrCode.Unavailable);
    }
  }

  async stat(resource: URI): Promise<Stat> {
    const key = resource.toString();
    const listed = this.#dirMeta.get(key);
    this.#dirMeta.delete(key);
    return listed && listed.expires > performance.now()
      ? listed.stat
      : toStat(await this.#request<WireStat>(resource, "stat"));
  }

  async readdir(resource: URI): Promise<[string, FileType][]> {
    const entries = await this.#request<WireEntry[]>(resource, "list");
    const now = performance.now();
    for (const [k, v] of this.#dirMeta) if (v.expires <= now) this.#dirMeta.delete(k);
    return entries.map((entry) => {
      const child = resource.resolve(entry.name);
      workspaceResource(child);
      const stat = toStat(entry);
      if (this.#dirMeta.size >= 2048) {
        const oldest = this.#dirMeta.keys().next().value;
        if (oldest) this.#dirMeta.delete(oldest);
      }
      this.#dirMeta.set(child.toString(), { stat, expires: now + 1000 });
      return [entry.name, stat.type];
    });
  }

  async readFile(resource: URI): Promise<Uint8Array> {
    if (this.transport.readRaw) {
      const { workspaceID, path } = workspaceResource(resource);
      try {
        const file = await this.transport.readRaw(workspaceID, path);
        if (file.content.length > MAX_WORKSPACE_FILE_BYTES)
          throw fsError("Source file is too large", ErrCode.FileTooLarge);
        this.#versions.set(resource.toString(), file.version);
        return file.content;
      } catch (e) {
        if (!(e instanceof SourceResponseError)) throw e;
        if (e.status === 409)
          throw new FileOperationError(e.message, FileOperationResult.FILE_MODIFIED_SINCE);
        throw fsError(e.message, CODE_BY_STATUS[e.status] ?? ErrCode.Unavailable);
      }
    }
    const file = decodeFile(await this.#request<WireFile>(resource, "read"));
    this.#versions.set(resource.toString(), file.version);
    return file.content;
  }

  async writeFile(resource: URI, content: Uint8Array, options: FileWriteOptions): Promise<void> {
    this.#clearDirMeta(resource.authority);
    if (content.length > MAX_WORKSPACE_FILE_BYTES)
      throw fsError("Source file is too large", ErrCode.FileTooLarge);
    const observed = this.#versions.get(resource.toString());
    if (!observed && !options.create)
      throw fsError("Read the source before saving", ErrCode.FileNotFound);
    if (observed && !options.overwrite) throw fsError("Source already exists", ErrCode.FileExists);
    if (this.transport.writeRaw) {
      const { workspaceID, path } = workspaceResource(resource);
      try {
        const saved = await this.transport.writeRaw(workspaceID, path, content, observed ?? "");
        this.#versions.set(resource.toString(), saved.version);
        return;
      } catch (e) {
        if (!(e instanceof SourceResponseError)) throw e;
        if (e.status === 409)
          throw new FileOperationError(e.message, FileOperationResult.FILE_MODIFIED_SINCE);
        throw fsError(e.message, CODE_BY_STATUS[e.status] ?? ErrCode.Unavailable);
      }
    }
    const saved = await this.#request<WireFile>(resource, "write", {
      content: encodeBase64(content),
      version: observed ?? "",
    });
    this.#versions.set(resource.toString(), saved.version);
  }

  async mkdir(resource: URI): Promise<void> {
    this.#clearDirMeta(resource.authority);
    await this.#request(resource, "mkdir");
  }

  async delete(resource: URI, options: FileDeleteOptions): Promise<void> {
    this.#clearDirMeta(resource.authority);
    await this.#request(resource, "delete", { recursive: options.recursive });
    this.#versions.delete(resource.toString());
  }

  async rename(from: URI, to: URI, options: FileOverwriteOptions): Promise<void> {
    this.#clearDirMeta(from.authority);
    const [src, dst] = [workspaceResource(from), workspaceResource(to)];
    if (src.workspaceID !== dst.workspaceID)
      throw fsError("Cannot move source across Workspaces", ErrCode.NoPermissions);
    await this.#request(from, "rename", { destination: dst.path, overwrite: options.overwrite });
    this.#versions.delete(from.toString());
    this.#versions.delete(to.toString());
  }

  #changed(ws: string, change: SourceChange) {
    this.#clearDirMeta(ws);
    const root = new URI(`${workspaceScheme}://${ws}/`);
    const resource = change.path ? root.resolve(change.path) : root;
    workspaceResource(resource);
    if (change.kind === "resync") {
      this.#watchConnection(ws, undefined);
      const observed = [...this.#versions.keys()]
        .map((u) => new URI(u))
        .filter((u) => u.authority === ws);
      this.#changes.fire(
        [root, ...observed].map((r) => ({ resource: r, type: FileChangeType.UPDATED })),
      );
    } else {
      if (change.kind === "deleted") this.#versions.delete(resource.toString());
      this.#changes.fire([{ resource, type: CHANGE_TYPE[change.kind] }]);
    }
  }

  watch(resource: URI, _options: WatchOptions): Disposable {
    const { workspaceID: ws } = workspaceResource(resource);
    let shared = this.#watches.get(ws);
    if (!shared) {
      shared = {
        references: 0,
        close: this.transport.watch(
          ws,
          (c) => this.#changed(ws, c),
          (retrying = true) => {
            this.#clearDirMeta(ws);
            this.#watchConnection(ws, retrying);
          },
        ),
      };
      this.#watches.set(ws, shared);
    }
    shared.references++;
    let disposed = false;
    return {
      dispose: () => {
        if (disposed) return;
        disposed = true;
        if (--shared.references > 0) return;
        shared.close();
        this.#watches.delete(ws);
        this.#watchConnection(ws, undefined);
      },
    };
  }

  #clearDirMeta(ws: string) {
    const prefix = `${workspaceScheme}://${ws}/`;
    for (const k of this.#dirMeta.keys()) if (k.startsWith(prefix)) this.#dirMeta.delete(k);
  }

  dispose() {
    for (const w of this.#watches.values()) w.close();
    this.#watches.clear();
    this.#versions.clear();
    this.#dirMeta.clear();
    this.#changes.dispose();
    this.#connectionChanges.dispose();
  }
}

export class KabiroWorkspaceFileContribution implements FileServiceContribution {
  constructor(private readonly provider: KabiroWorkspaceFiles) {}
  registerFileSystemProviders(service: FileService) {
    service.registerProvider(workspaceScheme, this.provider);
  }
}
