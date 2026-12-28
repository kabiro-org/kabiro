import { diffLines } from "diff";

export type GitGutterHunks = {
  readonly added: readonly (readonly [start: number, end: number])[];
  readonly modified: readonly (readonly [start: number, end: number])[];
  readonly deleted: readonly number[];
};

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
  readonly isDir?: boolean;
};

export type SearchFileResult = {
  readonly path: string;
  readonly matches: readonly {
    readonly line: number;
    readonly character: number;
    readonly length: number;
    readonly lineText: string;
  }[];
};

export type WorkspaceGitFile = {
  readonly path: string;
  readonly status: string;
  readonly oldPath?: string | undefined;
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
  readonly commits?:
    | readonly {
        readonly sha: string;
        readonly parents?: readonly string[] | undefined;
        readonly refs?: readonly string[] | undefined;
        readonly subject: string;
        readonly author: string;
        readonly relativeDate: string;
      }[]
    | undefined;
};

export type WorkspaceRuntimeContext = {
  readonly workspaceID: string;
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
const dec = new TextDecoder();
const enc = new TextEncoder();

export const normalizePath = (raw: string) =>
  raw.replaceAll("\\", "/").replace(/^\/+/, "").replace(/\/+$/, "");
export const parentDir = (path: string) => {
  const clean = normalizePath(path);
  const idx = clean.lastIndexOf("/");
  return idx >= 0 ? clean.slice(0, idx) : "";
};
export const baseName = (path: string) => {
  const clean = normalizePath(path);
  const idx = clean.lastIndexOf("/");
  return idx >= 0 ? clean.slice(idx + 1) : clean;
};
export const joinPath = (dir: string, name: string) => {
  const [d, n] = [normalizePath(dir), normalizePath(name)];
  return d ? `${d}/${n}` : n;
};

export function computeGitGutterHunks(original: string, current: string): GitGutterHunks {
  if (original === current) return { added: [], modified: [], deleted: [] };
  const [added, modified, deleted]: [Array<[number, number]>, Array<[number, number]>, number[]] = [
    [],
    [],
    [],
  ];
  const maxLines = Math.max(1, current.replace(/\n$/, "").split("\n").length);
  const parts = diffLines(original, current);
  for (let i = 0, line = 1; i < parts.length; i++) {
    const part = parts[i];
    if (!part) continue;
    const count = part.count ?? 0;
    if (part.removed) {
      const next = parts[i + 1];
      if (next?.added) {
        const n = next.count ?? 0;
        if (n > 0) modified.push([line, line + n - 1]);
        line += n;
        i++;
      } else deleted.push(Math.min(Math.max(1, line), maxLines));
    } else {
      if (part.added && count > 0) added.push([line, line + count - 1]);
      line += count;
    }
  }
  return { added, modified, deleted };
}

export async function downloadWorkspaceFile(client: WorkspaceIDEClient, path: string) {
  const { buffer } = await client.readFileBytes(path);
  const url = URL.createObjectURL(new Blob([buffer], { type: "application/octet-stream" }));
  Object.assign(document.createElement("a"), { href: url, download: baseName(path) }).click();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

function scoreFuzzyPath(path: string, clean: string): number {
  const lower = path.toLowerCase();
  const name = baseName(lower);
  if (name === clean) return 10_000;
  if (name.startsWith(clean)) return 5_000 - name.length;
  const ni = name.indexOf(clean);
  if (ni >= 0) return 2_500 - ni * 10 - path.length;
  const pi = lower.indexOf(clean);
  if (pi >= 0) return 1_000 - pi - path.length;
  let [qi, bonus, prev] = [0, 0, -2];
  for (let i = 0; i < lower.length && qi < clean.length; i++) {
    if (lower[i] !== clean[qi]) continue;
    if (i === prev + 1) bonus += 15;
    if (i === 0 || "/-_".includes(lower[i - 1] ?? "")) bonus += 20;
    prev = i;
    qi++;
  }
  return qi === clean.length ? 200 + bonus - path.length : -1;
}

export function fuzzyMatchFiles(files: readonly string[], query: string, limit = 40) {
  const clean = query.trim().toLowerCase();
  if (!clean) return files.slice(0, limit);
  return files
    .map((path) => ({ path, score: scoreFuzzyPath(path, clean) }))
    .filter((s) => s.score >= 0)
    .sort((a, b) => b.score - a.score || a.path.localeCompare(b.path))
    .slice(0, limit)
    .map((s) => s.path);
}

export function applyProcessEvent(
  current: readonly RuntimeProcess[],
  kind: "output" | "state",
  ev: {
    readonly name: string;
    readonly label?: string | undefined;
    readonly state?: RuntimeProcess["state"] | undefined;
    readonly startedAt?: string | undefined;
    readonly exitCode?: number | undefined;
    readonly chunk?: string | undefined;
  },
): RuntimeProcess[] {
  const idx = current.findIndex((p) => p.name === ev.name);
  const prev = idx >= 0 ? current[idx] : undefined;
  if (kind === "output" && !ev.chunk) return [...current];
  const next: RuntimeProcess =
    kind === "output"
      ? (() => {
          const combined = `${prev?.output ?? ""}${ev.chunk ?? ""}`;
          return {
            ...(prev ?? { name: ev.name, state: "starting" as const }),
            output:
              combined.length > MAX_PROCESS_OUTPUT ? combined.slice(-MAX_PROCESS_OUTPUT) : combined,
            totalBytes: (prev?.totalBytes ?? prev?.output.length ?? 0) + (ev.chunk?.length ?? 0),
          };
        })()
      : {
          name: ev.name,
          state: ev.state ?? prev?.state ?? "starting",
          output: prev?.output ?? "",
          totalBytes: prev?.totalBytes ?? prev?.output.length ?? 0,
          ...(ev.label !== undefined ? { label: ev.label } : {}),
          ...(ev.startedAt !== undefined ? { startedAt: ev.startedAt } : {}),
          ...(ev.exitCode !== undefined ? { exitCode: ev.exitCode } : {}),
        };
  return idx >= 0 ? current.map((p, i) => (i === idx ? next : p)) : [...current, next].slice(0, 16);
}

async function readErrorText(res: Response, fallback: string) {
  const p = (await res.json().catch(() => null)) as { error?: unknown } | null;
  return typeof p?.error === "string" && p.error.trim() ? p.error.trim() : fallback;
}

async function reqJSON<T>(
  method: "GET" | "POST",
  url: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const res = await fetch(url, {
    method,
    credentials: "same-origin",
    cache: "no-store",
    ...(method === "POST" ? { headers: { "content-type": "application/json" } } : {}),
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    ...(signal ? { signal } : {}),
  });
  if (!res.ok)
    throw new IDERequestError(
      res.status,
      await readErrorText(res, `Workspace request failed (${res.status})`),
    );
  return res.status === 204 ? (undefined as T) : ((await res.json()) as T);
}

function openReconnectingSSE(
  url: string,
  bind: (src: EventSource, reset: () => void) => void,
  opts?: { maxDelayMs?: number; maxPower?: number; onDisconnect?: () => void },
): () => void {
  let [closed, attempt] = [false, 0];
  let es: EventSource | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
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
      opts?.onDisconnect?.();
      timer = setTimeout(
        connect,
        Math.min(opts?.maxDelayMs ?? 15_000, 1_000 * 2 ** Math.min(attempt++, opts?.maxPower ?? 4)),
      );
    };
  };
  connect();
  return () => {
    closed = true;
    clearTimeout(timer);
    es?.close();
    es = undefined;
  };
}

function parseProcessSSE(cur: RuntimeProcess[], raw: string): RuntimeProcess[] | undefined {
  const v = JSON.parse(raw) as {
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
  if (v.type === "snapshot")
    return (v.processes ?? []).map((p) => ({ ...p, totalBytes: p.totalBytes ?? p.output.length }));
  const name = v.process ?? v.name;
  if (!name || (v.type !== "process-output" && v.type !== "process-state")) return undefined;
  return applyProcessEvent(cur, v.type === "process-output" ? "output" : "state", { ...v, name });
}

export function createWorkspaceIDEClient(workspaceID: string) {
  const base = `/api/workspaces/${encodeURIComponent(workspaceID)}`;
  const post = <T>(p: string, body?: unknown, signal?: AbortSignal) =>
    reqJSON<T>("POST", `${base}${p}`, body, signal);
  const wsURL = (p: string) =>
    `${window.location.protocol === "https:" ? "wss:" : "ws:"}//${window.location.host}${base}${p}`;

  const readFileBytes = async (path: string, signal?: AbortSignal, ifNoneMatch?: string) => {
    const res = await fetch(`${base}/source/read`, {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: {
        "x-kabiro-source-path": encodeURIComponent(normalizePath(path)),
        ...(ifNoneMatch ? { "if-none-match": ifNoneMatch } : {}),
      },
      ...(signal ? { signal } : {}),
    });
    if (res.status === 304)
      return {
        buffer: new ArrayBuffer(0),
        version: res.headers.get("x-kabiro-source-version") ?? ifNoneMatch ?? "",
        notModified: true,
      };
    if (!res.ok)
      throw new IDERequestError(
        res.status,
        await readErrorText(res, "Could not read workspace file."),
      );
    return {
      buffer: await res.arrayBuffer(),
      version: res.headers.get("x-kabiro-source-version") ?? "",
    };
  };

  return {
    workspaceID,
    readFileBytes,
    list: async (path: string, signal?: AbortSignal): Promise<SourceEntry[]> => {
      const entries = await post<SourceEntry[]>(
        "/source/list",
        { path: normalizePath(path) },
        signal,
      );
      return (Array.isArray(entries) ? entries : [])
        .filter((e) => !e.name.startsWith(".kabiro-save-"))
        .sort(
          (a, b) =>
            (a.kind === "directory" ? 0 : 1) - (b.kind === "directory" ? 0 : 1) ||
            a.name.localeCompare(b.name),
        );
    },
    listAllFiles: async (signal?: AbortSignal) => {
      const res = await post<{ files?: string[]; truncated?: boolean }>(
        "/source/files",
        {},
        signal,
      );
      return {
        files: (res.files ?? []).filter((f) => !baseName(f).startsWith(".kabiro-save-")),
        truncated: Boolean(res.truncated),
      };
    },
    readFile: async (path: string, signal?: AbortSignal, ifNoneMatch?: string) => {
      const { buffer, version, notModified } = await readFileBytes(path, signal, ifNoneMatch);
      if (notModified) return { content: "", version, binary: false, notModified: true };
      const bytes = new Uint8Array(buffer);
      const binary = bytes.subarray(0, Math.min(bytes.length, 4096)).includes(0);
      return { content: binary ? "" : dec.decode(bytes), version, binary };
    },
    writeFile: async (
      path: string,
      content: string | ArrayBuffer,
      version = "",
      signal?: AbortSignal,
    ) => {
      const res = await fetch(`${base}/source/write`, {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: {
          "x-kabiro-source-path": encodeURIComponent(normalizePath(path)),
          ...(version ? { "x-kabiro-source-version": version } : {}),
        },
        body: typeof content === "string" ? enc.encode(content) : content,
        ...(signal ? { signal } : {}),
      });
      if (!res.ok)
        throw new IDERequestError(
          res.status,
          await readErrorText(
            res,
            res.status === 409
              ? "File changed on disk. Keep your edits and reload or overwrite."
              : "Could not save file.",
          ),
        );
      return { version: ((await res.json()) as { version?: string }).version ?? "" };
    },
    mkdir: (path: string) => post<void>("/source/mkdir", { path: normalizePath(path) }),
    rename: (path: string, destination: string, overwrite = false) =>
      post<void>("/source/rename", {
        path: normalizePath(path),
        destination: normalizePath(destination),
        overwrite,
      }),
    remove: (path: string, recursive = true) =>
      post<void>("/source/delete", { path: normalizePath(path), recursive }),
    search: (
      search: {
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
      post<{ results: SearchFileResult[]; truncated: boolean }>(
        "/source/search",
        { path: "", search },
        signal,
      ),
    watchFiles: (onChange: (ev: SourceChange) => void) =>
      openReconnectingSSE(`${base}/source/events`, (src, reset) => {
        for (const kind of ["added", "updated", "deleted", "resync"] as const)
          src.addEventListener(kind, (ev) => {
            reset();
            try {
              const p = JSON.parse((ev as MessageEvent<string>).data) as { path?: string };
              onChange({ path: normalizePath(p.path ?? ""), kind });
            } catch {}
          });
      }),
    gitStatus: (skipEnrich = false, signal?: AbortSignal) =>
      post<WorkspaceGitStatus>("/git/status", { skipEnrich }, signal),
    gitShow: (path: string, ref = "HEAD") =>
      post<{ path: string; ref: string; content: string; exists?: boolean }>("/git/show", {
        path: normalizePath(path),
        ref,
      }),
    gitCommitFiles: (ref: string) =>
      post<{ sha: string; parent: string; files: WorkspaceGitFile[] }>("/git/commit-files", {
        ref,
      }),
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
    ) => post<WorkspaceGitStatus>(`/git/${action}`, { commandID: crypto.randomUUID(), ...input }),
    getRuntime: (signal?: AbortSignal) =>
      reqJSON<WorkspaceRuntimeContext>("GET", `${base}/runtime`, undefined, signal),
    ensureRuntime: (signal?: AbortSignal) =>
      post<WorkspaceRuntimeContext>("/runtime/ensure", undefined, signal),
    processAction: (proc: string, action: "start" | "stop" | "restart") =>
      post<unknown>(`/runtime/processes/${encodeURIComponent(proc)}/${action}`),
    closeTerminal: (terminalID: string) =>
      fetch(`${base}/runtime/terminals/${encodeURIComponent(terminalID)}`, {
        method: "DELETE",
        credentials: "same-origin",
        cache: "no-store",
        keepalive: true,
      }),
    terminalSocketURL: (terminalID: string) =>
      wsURL(`/runtime/terminal/${encodeURIComponent(terminalID)}`),
    languageSocketURL: (language: string) =>
      wsURL(`/runtime/language/${encodeURIComponent(language)}`),
    subscribeProcesses: (
      onUpdate: (procs: RuntimeProcess[]) => void,
      onStatus?: (msg: string | null) => void,
    ) => {
      let cur: RuntimeProcess[] = [];
      return openReconnectingSSE(
        `${base}/runtime/processes/events`,
        (src, reset) => {
          src.onmessage = (ev: MessageEvent<string>) => {
            reset();
            onStatus?.(null);
            try {
              const next = parseProcessSSE(cur, ev.data);
              if (next) {
                cur = next;
                onUpdate(next);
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
