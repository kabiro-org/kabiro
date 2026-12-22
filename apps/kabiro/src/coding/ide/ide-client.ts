export type SourceEntry = {
  readonly name: string;
  readonly kind: "file" | "directory" | "symlink";
  readonly size: number;
  readonly mtime: number;
  readonly ctime: number;
};

export type SourceChange = {
  readonly path: string;
  readonly kind: "added" | "updated" | "deleted" | "resync";
};

type SearchMatch = {
  readonly line: number;
  readonly character: number;
  readonly length: number;
  readonly lineText: string;
};

export type SearchFileResult = {
  readonly path: string;
  readonly matches: readonly SearchMatch[];
};

type WorkspaceGitFile = { readonly path: string; readonly status: string };
type WorkspaceGitCommit = {
  readonly sha: string;
  readonly subject: string;
  readonly author: string;
  readonly relativeDate: string;
};

export type WorkspaceGitStatus = {
  readonly head: string;
  readonly branch: string;
  readonly defaultBranch?: string | undefined;
  readonly baseSha?: string | undefined;
  readonly workspaceKind?: "personal" | "ticket" | undefined;
  readonly files: readonly WorkspaceGitFile[];
  readonly branches?: readonly string[] | undefined;
  readonly baseFiles?: readonly WorkspaceGitFile[] | undefined;
  readonly commits?: readonly WorkspaceGitCommit[] | undefined;
};

export type WorkspaceRuntimeContext = {
  readonly workspaceID: string;
  readonly attemptID: string | null;
  readonly kind?: string | undefined;
  readonly state: string;
  readonly failure: string | null;
  readonly writerState?: "human" | "agent" | "unavailable" | undefined;
  readonly canWrite?: boolean | undefined;
};

export type RuntimeProcess = {
  readonly name: string;
  readonly label?: string | undefined;
  readonly state: "starting" | "running" | "stopping" | "stopped" | "failed";
  readonly output: string;
  readonly startedAt?: string | undefined;
  readonly exitCode?: number | undefined;
};

export class IDERequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const MAX_PROCESS_OUTPUT = 32 << 10;
const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();

export const normalizePath = (raw: string): string =>
  raw.replaceAll("\\", "/").replace(/^\/+/, "").replace(/\/+$/, "");

export const parentDir = (path: string): string => {
  const clean = normalizePath(path);
  const idx = clean.lastIndexOf("/");
  return idx >= 0 ? clean.slice(0, idx) : "";
};

export const baseName = (path: string): string => {
  const clean = normalizePath(path);
  const idx = clean.lastIndexOf("/");
  return idx >= 0 ? clean.slice(idx + 1) : clean;
};

export const joinPath = (dir: string, name: string): string => {
  const cleanDir = normalizePath(dir);
  const cleanName = normalizePath(name);
  return cleanDir ? `${cleanDir}/${cleanName}` : cleanName;
};

function scoreFuzzyPath(path: string, clean: string): number {
  const lower = path.toLowerCase();
  const name = baseName(lower);
  if (name === clean) return 10_000;
  if (name.startsWith(clean)) return 5_000 - name.length;
  const nameIdx = name.indexOf(clean);
  if (nameIdx >= 0) return 2_500 - nameIdx * 10 - path.length;
  const pathIdx = lower.indexOf(clean);
  if (pathIdx >= 0) return 1_000 - pathIdx - path.length;
  let qi = 0;
  let bonus = 0;
  let prev = -2;
  for (let i = 0; i < lower.length && qi < clean.length; i++) {
    if (lower[i] !== clean[qi]) continue;
    if (i === prev + 1) bonus += 15;
    if (i === 0 || "/-_".includes(lower[i - 1] ?? "")) bonus += 20;
    prev = i;
    qi++;
  }
  return qi === clean.length ? 200 + bonus - path.length : -1;
}

export function fuzzyMatchFiles(
  files: readonly string[],
  query: string,
  limit = 40,
): readonly string[] {
  const clean = query.trim().toLowerCase();
  if (!clean) return files.slice(0, limit);
  const scored: Array<{ path: string; score: number }> = [];
  for (const path of files) {
    const score = scoreFuzzyPath(path, clean);
    if (score >= 0) scored.push({ path, score });
  }
  scored.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
  return scored.slice(0, limit).map((s) => s.path);
}

export function applyProcessEvent(
  current: readonly RuntimeProcess[],
  kind: "output" | "state",
  event: {
    readonly name: string;
    readonly label?: string | undefined;
    readonly state?: RuntimeProcess["state"] | undefined;
    readonly startedAt?: string | undefined;
    readonly exitCode?: number | undefined;
    readonly chunk?: string | undefined;
  },
): RuntimeProcess[] {
  const idx = current.findIndex((p) => p.name === event.name);
  const prev = idx >= 0 ? current[idx] : undefined;
  let next: RuntimeProcess;
  if (kind === "output") {
    if (!event.chunk) return [...current];
    const combined = `${prev?.output ?? ""}${event.chunk}`;
    const output =
      combined.length > MAX_PROCESS_OUTPUT ? combined.slice(-MAX_PROCESS_OUTPUT) : combined;
    next = prev ? { ...prev, output } : { name: event.name, state: "starting", output };
  } else {
    next = {
      name: event.name,
      state: event.state ?? prev?.state ?? "starting",
      output: prev?.output ?? "",
      ...(event.label !== undefined ? { label: event.label } : {}),
      ...(event.startedAt !== undefined ? { startedAt: event.startedAt } : {}),
      ...(event.exitCode !== undefined ? { exitCode: event.exitCode } : {}),
    };
  }
  return idx >= 0 ? current.map((p, i) => (i === idx ? next : p)) : [...current, next].slice(0, 16);
}

function nextProcessesFromSSE(
  current: RuntimeProcess[],
  raw: string,
): RuntimeProcess[] | undefined {
  const val = JSON.parse(raw) as {
    type?: string;
    processes?: RuntimeProcess[];
    process?: string;
    name?: string;
    label?: string;
    state?: RuntimeProcess["state"];
    startedAt?: string;
    exitCode?: number;
    chunk?: string;
  };
  if (val.type === "snapshot") return Array.isArray(val.processes) ? val.processes : [];
  if (val.type !== "process-output" && val.type !== "process-state") return undefined;
  const name = val.process ?? val.name;
  if (!name) return undefined;
  return applyProcessEvent(current, val.type === "process-output" ? "output" : "state", {
    ...val,
    name,
  });
}

async function readErrorText(res: Response, fallback: string): Promise<string> {
  const parsed = (await res.json().catch(() => null)) as { error?: unknown } | null;
  return typeof parsed?.error === "string" && parsed.error.trim() ? parsed.error.trim() : fallback;
}

async function postJSON<T>(url: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const res = await fetch(url, {
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    headers: { "content-type": "application/json" },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    ...(signal ? { signal } : {}),
  });
  if (!res.ok)
    throw new IDERequestError(
      res.status,
      await readErrorText(res, `Workspace request failed (${res.status})`),
    );
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

async function getJSON<T>(url: string, signal?: AbortSignal): Promise<T> {
  const res = await fetch(url, {
    method: "GET",
    credentials: "same-origin",
    cache: "no-store",
    ...(signal ? { signal } : {}),
  });
  if (!res.ok)
    throw new IDERequestError(
      res.status,
      await readErrorText(res, `Workspace request failed (${res.status})`),
    );
  return (await res.json()) as T;
}

export function createWorkspaceIDEClient(workspaceID: string) {
  const base = `/api/workspaces/${encodeURIComponent(workspaceID)}`;
  const rawCache = new Map<string, { content: string; version: string }>();

  const sortEntries = (entries: readonly SourceEntry[]): SourceEntry[] =>
    [...entries]
      .filter((e) => !e.name.startsWith(".kabiro-save-"))
      .sort((a, b) => {
        const aDir = a.kind === "directory" ? 0 : 1;
        const bDir = b.kind === "directory" ? 0 : 1;
        return aDir - bDir || a.name.localeCompare(b.name);
      });

  return {
    workspaceID,

    stat: (path: string, signal?: AbortSignal) =>
      postJSON<SourceEntry>(`${base}/source/stat`, { path: normalizePath(path) }, signal),

    list: async (path: string, signal?: AbortSignal): Promise<SourceEntry[]> => {
      const entries = await postJSON<SourceEntry[]>(
        `${base}/source/list`,
        { path: normalizePath(path) },
        signal,
      );
      return sortEntries(Array.isArray(entries) ? entries : []);
    },

    listAllFiles: async (
      signal?: AbortSignal,
    ): Promise<{ files: string[]; truncated: boolean }> => {
      const res = await postJSON<{ files?: string[]; truncated?: boolean }>(
        `${base}/source/files`,
        {},
        signal,
      );
      return {
        files: (res.files ?? []).filter((f) => !baseName(f).startsWith(".kabiro-save-")),
        truncated: Boolean(res.truncated),
      };
    },

    readFile: async (
      path: string,
      signal?: AbortSignal,
    ): Promise<{ content: string; version: string; binary: boolean }> => {
      const clean = normalizePath(path);
      const cached = rawCache.get(clean);
      const headers: Record<string, string> = {
        "x-kabiro-source-path": encodeURIComponent(clean),
      };
      if (cached) headers["if-none-match"] = `"${cached.version}"`;
      const res = await fetch(`${base}/source/read`, {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers,
        ...(signal ? { signal } : {}),
      });
      if (res.status === 304 && cached) {
        return { content: cached.content, version: cached.version, binary: false };
      }
      if (!res.ok) {
        throw new IDERequestError(
          res.status,
          await readErrorText(res, "Could not read workspace file."),
        );
      }
      const version = res.headers.get("x-kabiro-source-version") ?? "";
      const bytes = new Uint8Array(await res.arrayBuffer());
      const binary = bytes.subarray(0, Math.min(bytes.length, 4096)).includes(0);
      const content = binary ? "" : textDecoder.decode(bytes);
      if (!binary && version) {
        if (rawCache.size > 128) {
          const oldest = rawCache.keys().next().value;
          if (oldest !== undefined) rawCache.delete(oldest);
        }
        rawCache.set(clean, { content, version });
      }
      return { content, version, binary };
    },

    writeFile: async (
      path: string,
      content: string | Uint8Array,
      version = "",
      signal?: AbortSignal,
    ): Promise<{ version: string }> => {
      const clean = normalizePath(path);
      const bytes = typeof content === "string" ? textEncoder.encode(content) : content;
      const body = bytes.buffer.slice(
        bytes.byteOffset,
        bytes.byteOffset + bytes.byteLength,
      ) as ArrayBuffer;
      const res = await fetch(`${base}/source/write`, {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: {
          "x-kabiro-source-path": encodeURIComponent(clean),
          ...(version ? { "x-kabiro-source-version": version } : {}),
        },
        body,
        ...(signal ? { signal } : {}),
      });
      if (!res.ok) {
        throw new IDERequestError(
          res.status,
          await readErrorText(
            res,
            res.status === 409
              ? "File changed on disk. Keep your edits and reload or overwrite."
              : "Could not save file.",
          ),
        );
      }
      const result = (await res.json()) as { version?: string };
      const nextVersion = result.version ?? "";
      if (typeof content === "string" && nextVersion)
        rawCache.set(clean, { content, version: nextVersion });
      else rawCache.delete(clean);
      return { version: nextVersion };
    },

    mkdir: (path: string) => postJSON<void>(`${base}/source/mkdir`, { path: normalizePath(path) }),

    rename: async (path: string, destination: string, overwrite = false) => {
      const from = normalizePath(path);
      const to = normalizePath(destination);
      await postJSON<void>(`${base}/source/rename`, { path: from, destination: to, overwrite });
      const deleteSubtree = (prefix: string) => {
        rawCache.delete(prefix);
        const dirPrefix = `${prefix}/`;
        for (const key of rawCache.keys()) {
          if (key.startsWith(dirPrefix)) rawCache.delete(key);
        }
      };
      deleteSubtree(from);
      deleteSubtree(to);
    },

    remove: async (path: string, recursive = true) => {
      const clean = normalizePath(path);
      await postJSON<void>(`${base}/source/delete`, { path: clean, recursive });
      rawCache.delete(clean);
      const dirPrefix = `${clean}/`;
      for (const key of rawCache.keys()) {
        if (key.startsWith(dirPrefix)) rawCache.delete(key);
      }
    },

    invalidateCache: (path?: string) => {
      if (!path) {
        rawCache.clear();
        return;
      }
      const clean = normalizePath(path);
      rawCache.delete(clean);
      const dirPrefix = `${clean}/`;
      for (const key of rawCache.keys()) {
        if (key.startsWith(dirPrefix)) rawCache.delete(key);
      }
    },

    search: (
      params: {
        query: string;
        regex?: boolean;
        matchCase?: boolean;
        wholeWord?: boolean;
        include?: string[];
        maxResults?: number;
      },
      signal?: AbortSignal,
    ) =>
      postJSON<{ results: SearchFileResult[]; truncated: boolean }>(
        `${base}/source/search`,
        { path: "", search: params },
        signal,
      ),

    watchFiles: (onChange: (ev: SourceChange) => void): (() => void) => {
      let closed = false;
      let es: EventSource | undefined;
      let retryTimer: ReturnType<typeof setTimeout> | undefined;
      let attempt = 0;

      const connect = () => {
        if (closed) return;
        const src = new EventSource(`${base}/source/events`, { withCredentials: true });
        es = src;
        const forward = (kind: SourceChange["kind"]) => (ev: Event) => {
          if (closed || es !== src) return;
          attempt = 0;
          try {
            const payload = JSON.parse((ev as MessageEvent<string>).data) as { path?: string };
            const path = normalizePath(payload.path ?? "");
            if (kind === "resync") rawCache.clear();
            else if (path) rawCache.delete(path);
            onChange({ path, kind });
          } catch {}
        };
        src.addEventListener("added", forward("added"));
        src.addEventListener("updated", forward("updated"));
        src.addEventListener("deleted", forward("deleted"));
        src.addEventListener("resync", forward("resync"));
        src.onerror = () => {
          src.close();
          if (closed || es !== src) return;
          es = undefined;
          const delay = Math.min(15_000, 1_000 * 2 ** Math.min(attempt++, 4));
          retryTimer = setTimeout(connect, delay);
        };
      };
      connect();
      return () => {
        closed = true;
        clearTimeout(retryTimer);
        es?.close();
        es = undefined;
      };
    },

    // Git operations
    gitStatus: (skipEnrich = false, signal?: AbortSignal) =>
      postJSON<WorkspaceGitStatus>(`${base}/git/status`, { skipEnrich }, signal),

    gitDiff: (path: string, scope: "working" | "staged" | "unstaged" | "base" = "working") =>
      postJSON<{ path: string; diff: string }>(`${base}/git/diff`, {
        path: normalizePath(path),
        scope,
      }),

    gitShow: (path: string, ref = "HEAD") =>
      postJSON<{ path: string; ref: string; content: string; exists?: boolean }>(
        `${base}/git/show`,
        { path: normalizePath(path), ref },
      ),

    gitMutate: (
      action:
        | "stage"
        | "unstage"
        | "discard"
        | "commit"
        | "fetch"
        | "pull"
        | "push"
        | "branch-create"
        | "branch-switch",
      input: {
        path?: string;
        paths?: string[];
        message?: string;
        targetBranch?: string;
        expectedHead?: string;
        allowDefaultBranch?: boolean;
      } = {},
    ) =>
      postJSON<WorkspaceGitStatus>(`${base}/git/${action}`, {
        commandID: crypto.randomUUID(),
        ...input,
      }),

    // Runtime & process control
    getRuntime: (signal?: AbortSignal) =>
      getJSON<WorkspaceRuntimeContext>(`${base}/runtime`, signal),
    ensureRuntime: (signal?: AbortSignal) =>
      postJSON<WorkspaceRuntimeContext>(`${base}/runtime/ensure`, undefined, signal),
    processAction: (attemptID: string, process: string, action: "start" | "stop" | "restart") =>
      postJSON<unknown>(
        `${base}/runtime/${encodeURIComponent(attemptID)}/processes/${encodeURIComponent(process)}/${action}`,
      ),
    closeTerminal: (attemptID: string, terminalID: string) =>
      fetch(
        `${base}/runtime/${encodeURIComponent(attemptID)}/terminals/${encodeURIComponent(terminalID)}`,
        { method: "DELETE", credentials: "same-origin", cache: "no-store", keepalive: true },
      ),
    terminalSocketURL: (attemptID: string, terminalID: string) => {
      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      return `${proto}//${window.location.host}${base}/runtime/${encodeURIComponent(attemptID)}/terminal/${encodeURIComponent(terminalID)}`;
    },
    languageSocketURL: (attemptID: string, language: string) => {
      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      return `${proto}//${window.location.host}${base}/runtime/${encodeURIComponent(attemptID)}/language/${encodeURIComponent(language)}`;
    },
    subscribeProcesses: (
      attemptID: string,
      onUpdate: (procs: RuntimeProcess[]) => void,
      onStatus?: (msg: string | null) => void,
    ): (() => void) => {
      let closed = false;
      let es: EventSource | undefined;
      let retryTimer: ReturnType<typeof setTimeout> | undefined;
      let attempt = 0;
      let current: RuntimeProcess[] = [];

      const connect = () => {
        if (closed) return;
        const src = new EventSource(
          `${base}/runtime/${encodeURIComponent(attemptID)}/processes/events`,
          { withCredentials: true },
        );
        es = src;
        src.onmessage = (ev: MessageEvent<string>) => {
          if (closed || es !== src) return;
          attempt = 0;
          onStatus?.(null);
          try {
            const next = nextProcessesFromSSE(current, ev.data);
            if (next) {
              current = next;
              onUpdate(current);
            }
          } catch {}
        };
        src.onerror = () => {
          src.close();
          if (closed || es !== src) return;
          es = undefined;
          onStatus?.("Reconnecting to workspace services…");
          const delay = Math.min(10_000, 1_000 * 2 ** Math.min(attempt++, 3));
          retryTimer = setTimeout(connect, delay);
        };
      };
      connect();
      return () => {
        closed = true;
        clearTimeout(retryTimer);
        es?.close();
        es = undefined;
      };
    },
  };
}

export type WorkspaceIDEClient = ReturnType<typeof createWorkspaceIDEClient>;
