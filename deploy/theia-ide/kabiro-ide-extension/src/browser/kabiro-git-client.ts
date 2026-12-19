import { kabiroWorkspaceRuntimePath } from "./kabiro-runtime-context";

export interface KabiroGitFile {
  readonly path: string;
  readonly status: string;
}
interface KabiroGitCommit {
  readonly sha: string;
  readonly subject: string;
  readonly author: string;
  readonly relativeDate: string;
}
interface KabiroGitStash {
  readonly index: string;
  readonly message: string;
}
export interface KabiroGitStatus {
  readonly head: string;
  readonly branch: string;
  readonly defaultBranch?: string;
  readonly baseSha?: string;
  readonly workspaceKind?: "personal" | "ticket";
  readonly files: ReadonlyArray<KabiroGitFile>;
  readonly branches?: ReadonlyArray<string>;
  readonly baseFiles?: ReadonlyArray<KabiroGitFile>;
  readonly commits?: ReadonlyArray<KabiroGitCommit>;
  readonly stashes?: ReadonlyArray<KabiroGitStash>;
}
type KabiroGitAction =
  | "status"
  | "diff"
  | "show"
  | "stage"
  | "unstage"
  | "discard"
  | "commit"
  | "fetch"
  | "pull"
  | "push"
  | "branch-create"
  | "branch-switch"
  | "stash-push"
  | "stash-pop";

const asRec = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === "object" ? (v as Record<string, unknown>) : null;

const COALESCED_GIT_READS = new Set<KabiroGitAction>(["status", "show"]);
const GIT_READ_TTL_MS = 350;

export class KabiroGitClient {
  private readonly readCache = new Map<
    string,
    { readonly workspaceID: string; readonly expiresAt: number; readonly promise: Promise<unknown> }
  >();

  constructor(
    private readonly fetcher: (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => Promise<Response> = (...a) => fetch(...a),
    private readonly href: () => string = () => window.location.href,
  ) {}

  private invalidateWorkspace(workspaceID: string): void {
    for (const [key, entry] of this.readCache) {
      if (entry.workspaceID === workspaceID) this.readCache.delete(key);
    }
  }

  async request(
    workspaceID: string,
    action: KabiroGitAction,
    body?: Record<string, unknown>,
  ): Promise<unknown> {
    if (!COALESCED_GIT_READS.has(action)) {
      if (action === "diff") return this.executeRequest(workspaceID, action, body);
      this.invalidateWorkspace(workspaceID);
      try {
        return await this.executeRequest(workspaceID, action, body);
      } finally {
        this.invalidateWorkspace(workspaceID);
      }
    }
    const now = Date.now();
    for (const [k, e] of this.readCache) {
      if (e.expiresAt <= now) this.readCache.delete(k);
    }
    const key = `${workspaceID}:${action}:${body ? JSON.stringify(body) : ""}`;
    const cached = this.readCache.get(key);
    if (cached && cached.expiresAt > now) return cached.promise;
    const promise = this.executeRequest(workspaceID, action, body);
    const entry = { workspaceID, expiresAt: now + GIT_READ_TTL_MS, promise };
    this.readCache.set(key, entry);
    void promise.catch(() => {
      if (this.readCache.get(key) === entry) this.readCache.delete(key);
    });
    return promise;
  }

  private async executeRequest(
    workspaceID: string,
    action: KabiroGitAction,
    body?: Record<string, unknown>,
  ): Promise<unknown> {
    const root = kabiroWorkspaceRuntimePath(workspaceID, this.href()).replace(/\/runtime$/, "");
    const res = await this.fetcher(`${root}/git/${action}`, {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: { "content-type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const val: unknown = await res.json();
    const rec = asRec(val);
    if (!res.ok)
      throw new Error(
        typeof rec?.["error"] === "string"
          ? rec["error"]
          : "Git is unavailable. Reopen your Workspace and refresh Git status.",
      );
    return val;
  }

  async show(
    workspaceID: string,
    path: string,
    ref = "HEAD",
  ): Promise<{ content: string; exists: boolean }> {
    const rec = asRec(await this.request(workspaceID, "show", { path, ref }));
    if (typeof rec?.["content"] !== "string" || typeof rec?.["exists"] !== "boolean")
      throw new Error("Git file content is invalid");
    return { content: rec["content"], exists: rec["exists"] };
  }
}

const isFileEntry = (f: unknown): f is KabiroGitFile => {
  const r = asRec(f);
  return Boolean(
    r &&
      typeof r["path"] === "string" &&
      typeof r["status"] === "string" &&
      r["status"].length === 2,
  );
};

export function kabiroGitStatus(raw: unknown): KabiroGitStatus {
  const r = asRec(raw);
  if (
    !r ||
    typeof r["head"] !== "string" ||
    !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(r["head"]) ||
    typeof r["branch"] !== "string" ||
    !Array.isArray(r["files"]) ||
    r["files"].length > 1000 ||
    !r["files"].every(isFileEntry)
  )
    throw new Error("Git status is invalid");
  return raw as KabiroGitStatus;
}
