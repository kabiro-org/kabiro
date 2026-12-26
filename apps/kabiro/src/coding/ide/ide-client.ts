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

type WorkspaceGitFile = {
  readonly path: string;
  readonly status: string;
  readonly oldPath?: string | undefined;
};
export type WorkspaceGitCommit = {
  readonly sha: string;
  readonly parents?: readonly string[] | undefined;
  readonly refs?: readonly string[] | undefined;
  readonly subject: string;
  readonly author: string;
  readonly relativeDate: string;
};

export type WorkspaceGitStatus = {
  readonly head: string;
  readonly branch: string;
  readonly ahead?: number | undefined;
  readonly behind?: number | undefined;
  readonly stashCount?: number | undefined;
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
  readonly totalBytes?: number | undefined;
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

export async function downloadWorkspaceFile(
  client: WorkspaceIDEClient,
  path: string,
): Promise<void> {
  const { buffer } = await client.readFileBytes(path);
  const url = URL.createObjectURL(new Blob([buffer], { type: "application/octet-stream" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = baseName(path);
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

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
    const totalBytes = (prev?.totalBytes ?? prev?.output.length ?? 0) + event.chunk.length;
    next = prev
      ? { ...prev, output, totalBytes }
      : { name: event.name, state: "starting", output, totalBytes };
  } else {
    next = {
      name: event.name,
      state: event.state ?? prev?.state ?? "starting",
      output: prev?.output ?? "",
      totalBytes: prev?.totalBytes ?? prev?.output.length ?? 0,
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
  if (val.type === "snapshot") {
    return Array.isArray(val.processes)
      ? val.processes.map((p) => ({ ...p, totalBytes: p.totalBytes ?? p.output.length }))
      : [];
  }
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

function openReconnectingSSE(
  url: string,
  bind: (src: EventSource, resetAttempt: () => void) => void,
  options?: {
    readonly maxDelayMs?: number;
    readonly maxPower?: number;
    readonly onDisconnect?: () => void;
  },
): () => void {
  let closed = false;
  let es: EventSource | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let attempt = 0;
  const maxDelay = options?.maxDelayMs ?? 15_000;
  const maxPow = options?.maxPower ?? 4;

  const connect = () => {
    if (closed) return;
    const src = new EventSource(url, { withCredentials: true });
    es = src;
    bind(src, () => {
      attempt = 0;
    });
    src.onerror = () => {
      src.close();
      if (closed || es !== src) return;
      es = undefined;
      options?.onDisconnect?.();
      const delay = Math.min(maxDelay, 1_000 * 2 ** Math.min(attempt++, maxPow));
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
}

export function createWorkspaceIDEClient(workspaceID: string) {
  const base = `/api/workspaces/${encodeURIComponent(workspaceID)}`;

  const sortEntries = (entries: readonly SourceEntry[]): SourceEntry[] =>
    [...entries]
      .filter((e) => !e.name.startsWith(".kabiro-save-"))
      .sort((a, b) => {
        const aDir = a.kind === "directory" ? 0 : 1;
        const bDir = b.kind === "directory" ? 0 : 1;
        return aDir - bDir || a.name.localeCompare(b.name);
      });

  const readFileBytes = async (
    path: string,
    signal?: AbortSignal,
    ifNoneMatch?: string,
  ): Promise<{ buffer: ArrayBuffer; version: string; notModified?: boolean }> => {
    const clean = normalizePath(path);
    const res = await fetch(`${base}/source/read`, {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: {
        "x-kabiro-source-path": encodeURIComponent(clean),
        ...(ifNoneMatch ? { "if-none-match": ifNoneMatch } : {}),
      },
      ...(signal ? { signal } : {}),
    });
    if (res.status === 304) {
      return {
        buffer: new ArrayBuffer(0),
        version: res.headers.get("x-kabiro-source-version") ?? ifNoneMatch ?? "",
        notModified: true,
      };
    }
    if (!res.ok) {
      throw new IDERequestError(
        res.status,
        await readErrorText(res, "Could not read workspace file."),
      );
    }
    return {
      buffer: await res.arrayBuffer(),
      version: res.headers.get("x-kabiro-source-version") ?? "",
    };
  };

  return {
    workspaceID,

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

    readFileBytes,

    readFile: async (
      path: string,
      signal?: AbortSignal,
      ifNoneMatch?: string,
    ): Promise<{ content: string; version: string; binary: boolean; notModified?: boolean }> => {
      const { buffer, version, notModified } = await readFileBytes(path, signal, ifNoneMatch);
      if (notModified) return { content: "", version, binary: false, notModified: true };
      const bytes = new Uint8Array(buffer);
      const binary = bytes.subarray(0, Math.min(bytes.length, 4096)).includes(0);
      return { content: binary ? "" : textDecoder.decode(bytes), version, binary };
    },

    writeFile: async (
      path: string,
      content: string | ArrayBuffer,
      version = "",
      signal?: AbortSignal,
    ): Promise<{ version: string }> => {
      const clean = normalizePath(path);
      const body: BodyInit = typeof content === "string" ? textEncoder.encode(content) : content;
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
      return { version: result.version ?? "" };
    },

    mkdir: (path: string) => postJSON<void>(`${base}/source/mkdir`, { path: normalizePath(path) }),

    rename: (path: string, destination: string, overwrite = false) =>
      postJSON<void>(`${base}/source/rename`, {
        path: normalizePath(path),
        destination: normalizePath(destination),
        overwrite,
      }),

    remove: (path: string, recursive = true) =>
      postJSON<void>(`${base}/source/delete`, { path: normalizePath(path), recursive }),

    search: (
      params: {
        query: string;
        regex?: boolean;
        matchCase?: boolean;
        wholeWord?: boolean;
        include?: string[];
        exclude?: string[];
        maxResults?: number;
      },
      signal?: AbortSignal,
    ) =>
      postJSON<{ results: SearchFileResult[]; truncated: boolean }>(
        `${base}/source/search`,
        { path: "", search: params },
        signal,
      ),

    watchFiles: (onChange: (ev: SourceChange) => void): (() => void) =>
      openReconnectingSSE(`${base}/source/events`, (src, resetAttempt) => {
        const forward = (kind: SourceChange["kind"]) => (ev: Event) => {
          resetAttempt();
          try {
            const payload = JSON.parse((ev as MessageEvent<string>).data) as { path?: string };
            onChange({ path: normalizePath(payload.path ?? ""), kind });
          } catch {}
        };
        src.addEventListener("added", forward("added"));
        src.addEventListener("updated", forward("updated"));
        src.addEventListener("deleted", forward("deleted"));
        src.addEventListener("resync", forward("resync"));
      }),

    // Git operations
    gitStatus: (skipEnrich = false, signal?: AbortSignal) =>
      postJSON<WorkspaceGitStatus>(`${base}/git/status`, { skipEnrich }, signal),

    gitShow: (path: string, ref = "HEAD") =>
      postJSON<{ path: string; ref: string; content: string; exists?: boolean }>(
        `${base}/git/show`,
        { path: normalizePath(path), ref },
      ),

    gitCommitFiles: (ref: string) =>
      postJSON<{ sha: string; parent: string; files: WorkspaceGitFile[] }>(
        `${base}/git/commit-files`,
        { ref },
      ),

    gitMutate: (
      action:
        | "stage"
        | "unstage"
        | "discard"
        | "commit"
        | "stash-push"
        | "stash-pop"
        | "fetch"
        | "pull"
        | "push"
        | "branch-create"
        | "branch-switch",
      input: {
        path?: string;
        paths?: string[];
        message?: string;
        amend?: boolean;
        targetBranch?: string;
        expectedHead?: string;
        allowDefaultBranch?: boolean;
        skipEnrich?: boolean;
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
      let current: RuntimeProcess[] = [];
      return openReconnectingSSE(
        `${base}/runtime/${encodeURIComponent(attemptID)}/processes/events`,
        (src, resetAttempt) => {
          src.onmessage = (ev: MessageEvent<string>) => {
            resetAttempt();
            onStatus?.(null);
            try {
              const next = nextProcessesFromSSE(current, ev.data);
              if (next) {
                current = next;
                onUpdate(current);
              }
            } catch {}
          };
        },
        {
          maxDelayMs: 10_000,
          maxPower: 3,
          onDisconnect: () => onStatus?.("Reconnecting to workspace services…"),
        },
      );
    },
  };
}

export type WorkspaceIDEClient = ReturnType<typeof createWorkspaceIDEClient>;
