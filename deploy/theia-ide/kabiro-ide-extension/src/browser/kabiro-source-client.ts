import { createReconnectTimer } from "./kabiro-runtime-context";

export const workspaceScheme = "kabiro-workspace";
const WORKSPACE_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const isTemporarySaveEntry = (name: string) => name.startsWith(".kabiro-save-");

export function validateWorkspaceResource(
  scheme: string,
  authority: string,
  rawPath: string,
  query = "",
  fragment = "",
): { readonly workspaceID: string; readonly path: string } | { readonly error: string } {
  if (
    scheme !== workspaceScheme ||
    !WORKSPACE_ID_RE.test(authority) ||
    query ||
    fragment ||
    !rawPath.startsWith("/") ||
    rawPath.includes("\\") ||
    rawPath.length > 4096
  )
    return { error: "Invalid Workspace source identity" };
  const path = rawPath.slice(1);
  if (
    path.length > 0 &&
    path
      .split("/")
      .some((p) => !p || p === "." || p === ".." || p === ".git" || isTemporarySaveEntry(p))
  )
    return { error: "Source path is not accessible" };
  return { workspaceID: authority, path };
}

export type WorkspaceFetcher = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export class WorkspaceReadCache {
  readonly #entries = new Map<
    string,
    { workspaceID: string; expiresAt: number; promise?: Promise<unknown>; value?: unknown }
  >();

  #prune(now: number) {
    for (const [k, e] of this.#entries) if (e.expiresAt <= now) this.#entries.delete(k);
  }

  get<T>(workspaceID: string, key: string, ttlMs: number, load: () => Promise<T>): Promise<T> {
    const now = Date.now();
    this.#prune(now);
    const full = `${workspaceID}:${key}`;
    const hit = this.#entries.get(full);
    if (hit?.promise && hit.expiresAt > now) return hit.promise as Promise<T>;
    const promise = load();
    const entry = { workspaceID, expiresAt: now + ttlMs, promise };
    this.#entries.set(full, entry);
    void promise.catch(() => {
      if (this.#entries.get(full) === entry) this.#entries.delete(full);
    });
    return promise;
  }

  set<T>(workspaceID: string, key: string, value: T, ttlMs: number): void {
    const now = Date.now();
    if (this.#entries.size >= 2048) {
      this.#prune(now);
      if (this.#entries.size >= 2048) {
        const oldest = this.#entries.keys().next().value;
        if (oldest !== undefined) this.#entries.delete(oldest);
      }
    }
    this.#entries.set(`${workspaceID}:${key}`, { workspaceID, expiresAt: now + ttlMs, value });
  }

  take<T>(workspaceID: string, key: string): T | undefined {
    const full = `${workspaceID}:${key}`;
    const hit = this.#entries.get(full);
    this.#entries.delete(full);
    return hit && hit.expiresAt > Date.now() ? (hit.value as T) : undefined;
  }

  async mutate<T>(workspaceID: string, run: () => Promise<T>): Promise<T> {
    this.invalidate(workspaceID);
    try {
      return await run();
    } finally {
      this.invalidate(workspaceID);
    }
  }

  invalidate(workspaceID: string, keepPrefixes?: readonly string[]): void {
    const wsPrefix = `${workspaceID}:`;
    for (const [k, e] of this.#entries)
      if (
        e.workspaceID === workspaceID &&
        !keepPrefixes?.some((p) => k.startsWith(`${wsPrefix}${p}`))
      )
        this.#entries.delete(k);
  }
}

async function readErrorMessage(res: Response): Promise<string | undefined> {
  const err = (await res.json().catch(() => null)) as { error?: unknown } | null;
  return typeof err?.error === "string" ? err.error : undefined;
}

export async function postWorkspaceJSON<T = unknown>(
  fetcher: WorkspaceFetcher,
  url: string | URL,
  body?: Readonly<Record<string, unknown>>,
  opts?: {
    signal?: AbortSignal;
    fallbackError?: string;
    wrapError?: (status: number, message?: string) => Error;
  },
): Promise<T> {
  const res = await fetcher(url, {
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    ...(opts?.signal && { signal: opts.signal }),
    headers: { "content-type": "application/json" },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  if (!res.ok) {
    const msg = (await readErrorMessage(res)) ?? opts?.fallbackError;
    throw opts?.wrapError
      ? opts.wrapError(res.status, msg)
      : new Error(msg ?? `Workspace request failed (${res.status})`);
  }
  return (await res.json()) as T;
}

type SourceOperation = "stat" | "list" | "files" | "mkdir" | "rename" | "delete" | "search";

export interface SourceChange {
  readonly path: string;
  readonly kind: "added" | "updated" | "deleted" | "resync";
}

export interface SourceTransport {
  request(
    workspaceID: string,
    operation: SourceOperation,
    body: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
  ): Promise<unknown>;
  readRaw(
    workspaceID: string,
    path: string,
    signal?: AbortSignal,
  ): Promise<{ content: Uint8Array; version: string }>;
  writeRaw(
    workspaceID: string,
    path: string,
    content: Uint8Array,
    version: string,
    signal?: AbortSignal,
  ): Promise<{ version: string }>;
  watch(
    workspaceID: string,
    change: (event: SourceChange) => void,
    disconnected: (retrying?: boolean) => void,
  ): () => void;
}

export class SourceResponseError extends Error {
  constructor(
    readonly status: number,
    message?: string,
  ) {
    super(
      message ??
        (status === 409
          ? "Source changed. Keep your edits and resolve the conflict."
          : "Workspace source is unavailable."),
    );
  }
}

const COALESCED_READS = new Set<SourceOperation>(["stat", "list"]);
const [MAX_RAW_CACHE_ENTRIES, MAX_RAW_CACHE_BYTES] = [128, 16 << 20];

type RawCacheEntry = { content: Uint8Array; version: string; fresh: boolean };

export class KabiroSourceClient implements SourceTransport {
  readonly cache = new WorkspaceReadCache();
  readonly #rawFiles = new Map<string, RawCacheEntry>();
  readonly #watched = new Map<string, number>();
  #rawBytes = 0;

  constructor(
    private readonly base: URL,
    private readonly fetcher: WorkspaceFetcher = globalThis.fetch.bind(globalThis),
  ) {}

  #deleteRaw(key: string) {
    const prev = this.#rawFiles.get(key);
    if (!prev) return;
    this.#rawBytes -= prev.content.byteLength;
    this.#rawFiles.delete(key);
  }

  #putRaw(workspaceID: string, path: string, content: Uint8Array, version: string) {
    const key = `${workspaceID}:${path}`;
    this.#deleteRaw(key);
    if (content.byteLength > MAX_RAW_CACHE_BYTES / 4) return;
    while (
      this.#rawFiles.size >= MAX_RAW_CACHE_ENTRIES ||
      this.#rawBytes + content.byteLength > MAX_RAW_CACHE_BYTES
    ) {
      const oldest = this.#rawFiles.keys().next().value;
      if (!oldest) break;
      this.#deleteRaw(oldest);
    }
    const fresh = (this.#watched.get(workspaceID) ?? 0) > 0;
    this.#rawFiles.set(key, { content: content.slice(), version, fresh });
    this.#rawBytes += content.byteLength;
  }

  #touchRaw(key: string, entry: RawCacheEntry) {
    this.#rawFiles.delete(key);
    this.#rawFiles.set(key, entry);
  }

  #invalidateRaw(workspaceID: string, path?: string, recursive = false) {
    if (path !== undefined) {
      const prefix = `${workspaceID}:${path}`;
      this.#deleteRaw(prefix);
      if (recursive) {
        const dirPrefix = path ? `${prefix}/` : `${workspaceID}:`;
        for (const k of [...this.#rawFiles.keys()]) if (k.startsWith(dirPrefix)) this.#deleteRaw(k);
      }
      return;
    }
    const prefix = `${workspaceID}:`;
    for (const k of [...this.#rawFiles.keys()]) if (k.startsWith(prefix)) this.#deleteRaw(k);
  }

  #markWorkspaceStale(workspaceID: string) {
    const prefix = `${workspaceID}:`;
    for (const [k, v] of this.#rawFiles) if (k.startsWith(prefix)) v.fresh = false;
  }

  #url(workspaceID: string, op: string): URL {
    if (!WORKSPACE_ID_RE.test(workspaceID)) throw new Error("Invalid Workspace identity");
    return new URL(`__kabiro/workspaces/${workspaceID}/source/${op}`, this.base);
  }

  presentation(workspaceID: string, signal?: AbortSignal) {
    const load = async () => {
      const res = await this.fetcher(this.#url(workspaceID, "context"), {
        credentials: "same-origin",
        cache: "no-store",
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(5_000)])
          : AbortSignal.timeout(5_000),
      });
      if (!res.ok) throw new SourceResponseError(res.status);
      const v = (await res.json()) as { workspaceID?: unknown; label?: unknown };
      if (v.workspaceID !== workspaceID || typeof v.label !== "string" || !v.label.trim())
        throw new Error("Workspace presentation is invalid");
      return { workspaceID, label: v.label };
    };
    return signal ? load() : this.cache.get(workspaceID, "context", 350, load);
  }

  request(
    workspaceID: string,
    op: SourceOperation,
    body: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const run = () =>
      postWorkspaceJSON(this.fetcher, this.#url(workspaceID, op), body, {
        ...(signal && { signal }),
        wrapError: (s, m) => new SourceResponseError(s, m),
      });
    if (COALESCED_READS.has(op))
      return signal
        ? run()
        : this.cache.get(workspaceID, `source:${op}:${JSON.stringify(body)}`, 350, run);
    if (op === "files" || op === "search") return run();
    return this.cache.mutate(workspaceID, async () => {
      if (op === "delete" || op === "rename") {
        const p = typeof body["path"] === "string" ? body["path"] : undefined;
        const dst = typeof body["destination"] === "string" ? body["destination"] : undefined;
        this.#invalidateRaw(workspaceID, p, op === "rename" || Boolean(body["recursive"]));
        if (dst !== undefined) this.#invalidateRaw(workspaceID, dst, true);
      }
      return run();
    });
  }

  async readRaw(
    workspaceID: string,
    path: string,
    signal?: AbortSignal,
  ): Promise<{ content: Uint8Array; version: string }> {
    const key = `${workspaceID}:${path}`;
    const existing = this.#rawFiles.get(key);
    if (existing?.fresh && !signal && (this.#watched.get(workspaceID) ?? 0) > 0) {
      this.#touchRaw(key, existing);
      return { content: existing.content.slice(), version: existing.version };
    }
    const run = async () => {
      const cached = this.#rawFiles.get(key);
      const headers: Record<string, string> = {
        "x-kabiro-source-raw": "1",
        "x-kabiro-source-path": encodeURIComponent(path),
      };
      if (cached) headers["if-none-match"] = `"${cached.version}"`;
      const res = await this.fetcher(this.#url(workspaceID, "read"), {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        ...(signal && { signal }),
        headers,
      });
      if (res.status === 304 && cached) {
        cached.fresh = (this.#watched.get(workspaceID) ?? 0) > 0;
        this.#touchRaw(key, cached);
        return { content: cached.content.slice(), version: cached.version };
      }
      if (!res.ok) throw new SourceResponseError(res.status, await readErrorMessage(res));
      const version = res.headers.get("x-kabiro-source-version") ?? "";
      if (!version) throw new SourceResponseError(502, "Source version header is missing");
      const content = new Uint8Array(await res.arrayBuffer());
      this.#putRaw(workspaceID, path, content, version);
      return { content, version };
    };
    const file = signal
      ? await run()
      : await this.cache.get(workspaceID, `source:read-raw:${path}`, 350, run);
    return signal ? file : { content: file.content.slice(), version: file.version };
  }

  writeRaw(
    workspaceID: string,
    path: string,
    content: Uint8Array,
    version: string,
    signal?: AbortSignal,
  ): Promise<{ version: string }> {
    return this.cache.mutate(workspaceID, async () => {
      this.#invalidateRaw(workspaceID, path);
      const body =
        content.buffer instanceof ArrayBuffer &&
        content.byteOffset === 0 &&
        content.byteLength === content.buffer.byteLength
          ? (content as Uint8Array<ArrayBuffer>)
          : new Uint8Array(content);
      const res = await this.fetcher(this.#url(workspaceID, "write"), {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        ...(signal && { signal }),
        headers: {
          "content-type": "application/octet-stream",
          "x-kabiro-source-raw": "1",
          "x-kabiro-source-path": encodeURIComponent(path),
          "x-kabiro-source-version": version,
        },
        body,
      });
      if (!res.ok) throw new SourceResponseError(res.status, await readErrorMessage(res));
      const saved = (await res.json()) as { version: string };
      if (saved.version) this.#putRaw(workspaceID, path, content, saved.version);
      return saved;
    });
  }

  watch(
    workspaceID: string,
    change: (event: SourceChange) => void,
    disconnected: (retrying?: boolean) => void,
  ): () => void {
    const url = this.#url(workspaceID, "events");
    const lifetime = new AbortController();
    const reconnect = createReconnectTimer({ baseMs: 1_000, maxMs: 5_000 });
    let events: EventSource | undefined;
    let [probing, received, synced] = [false, 0, false];
    const setSynced = (next: boolean) => {
      if (synced === next) return;
      synced = next;
      const cur = this.#watched.get(workspaceID) ?? 0;
      const updated = Math.max(0, cur + (next ? 1 : -1));
      if (updated === 0) {
        this.#watched.delete(workspaceID);
        this.#markWorkspaceStale(workspaceID);
      } else this.#watched.set(workspaceID, updated);
    };
    const closeEvents = () => {
      setSynced(false);
      if (!events) return;
      events.onmessage = events.onerror = null;
      events.close();
      events = undefined;
    };
    const stop = () => {
      lifetime.abort();
      reconnect.cancel();
      closeEvents();
    };
    const active = (src: EventSource) => !lifetime.signal.aborted && events === src;
    const connect = () => {
      if (lifetime.signal.aborted) return;
      const src = new EventSource(url);
      events = src;
      src.onmessage = (event) => {
        if (!active(src)) return;
        try {
          const next = JSON.parse(event.data) as SourceChange;
          if (!next?.kind || typeof next.path !== "string") throw new Error("Invalid source event");
          if (next.kind === "resync") this.#markWorkspaceStale(workspaceID);
          else if (next.kind === "updated" || next.kind === "deleted")
            this.#invalidateRaw(workspaceID, next.path);
          setSynced(true);
          this.cache.invalidate(
            workspaceID,
            next.kind === "updated" ? ["source:files"] : undefined,
          );
          received++;
          reconnect.reset();
          change(next);
        } catch {
          disconnected(false);
          stop();
        }
      };
      src.onerror = () => {
        if (!active(src)) return;
        setSynced(false);
        this.#markWorkspaceStale(workspaceID);
        disconnected(true);
        if (probing) return;
        probing = true;
        const observed = received;
        void this.presentation(workspaceID, lifetime.signal)
          .catch((e: unknown) => {
            if (
              active(src) &&
              received === observed &&
              e instanceof SourceResponseError &&
              [401, 403, 404].includes(e.status)
            ) {
              disconnected(false);
              stop();
            }
          })
          .finally(() => {
            probing = false;
            if (
              active(src) &&
              received === observed &&
              !reconnect.pending &&
              src.readyState === EventSource.CLOSED
            )
              reconnect.schedule(() => {
                if (!active(src) || src.readyState !== EventSource.CLOSED) return;
                closeEvents();
                connect();
              });
          });
      };
    };
    connect();
    return stop;
  }
}
