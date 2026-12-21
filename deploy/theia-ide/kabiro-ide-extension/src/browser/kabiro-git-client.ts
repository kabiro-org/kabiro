import { kabiroWorkspaceRuntimePath } from "./kabiro-runtime-context";
import {
  postWorkspaceJSON,
  type WorkspaceFetcher,
  WorkspaceReadCache,
} from "./kabiro-source-client";

export interface KabiroGitFile {
  readonly path: string;
  readonly status: string;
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
  readonly stashes?: ReadonlyArray<{ readonly index: string; readonly message: string }>;
}
export type KabiroGitAction =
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

export class KabiroGitClient {
  constructor(
    private readonly fetcher: WorkspaceFetcher = (...a) => fetch(...a),
    private readonly href: () => string = () => window.location.href,
    private readonly cache = new WorkspaceReadCache(),
  ) {}

  request<T = KabiroGitStatus>(
    workspaceID: string,
    action: KabiroGitAction,
    body?: Record<string, unknown>,
  ): Promise<T> {
    const root = kabiroWorkspaceRuntimePath(workspaceID, this.href()).replace(/\/runtime$/, "");
    const run = () =>
      postWorkspaceJSON<T>(this.fetcher, `${root}/git/${action}`, body, {
        fallbackError: "Git is unavailable. Reopen your Workspace and refresh Git status.",
      });
    if (action === "status" || action === "show")
      return this.cache.get(
        workspaceID,
        `git:${action}:${body ? JSON.stringify(body) : ""}`,
        action === "show" ? 30_000 : 1_000,
        run,
      );
    return action === "diff" ? run() : this.cache.mutate(workspaceID, run);
  }

  show(workspaceID: string, path: string, ref = "HEAD") {
    return this.request<{ content: string; exists: boolean }>(workspaceID, "show", { path, ref });
  }

  invalidate(workspaceID: string) {
    this.cache.invalidate(workspaceID);
  }
}
