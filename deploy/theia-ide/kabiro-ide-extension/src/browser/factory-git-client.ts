import { factoryWorkspaceRuntimePath } from "./factory-runtime-context";

export interface FactoryGitFile {
  readonly path: string;
  readonly status: string;
}

export interface FactoryGitCommit {
  readonly sha: string;
  readonly subject: string;
  readonly author: string;
  readonly relativeDate: string;
}

export interface FactoryGitStash {
  readonly index: string;
  readonly message: string;
}

export interface FactoryGitStatus {
  readonly head: string;
  readonly branch: string;
  readonly defaultBranch?: string;
  readonly baseSha?: string;
  readonly workspaceKind?: "personal" | "ticket";
  readonly files: ReadonlyArray<FactoryGitFile>;
  readonly branches?: ReadonlyArray<string>;
  readonly baseFiles?: ReadonlyArray<FactoryGitFile>;
  readonly commits?: ReadonlyArray<FactoryGitCommit>;
  readonly stashes?: ReadonlyArray<FactoryGitStash>;
}

export type FactoryGitAction =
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

export class FactoryGitClient {
  constructor(
    private readonly fetcher: (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => Promise<Response> = (...args) => fetch(...args),
    private readonly href: () => string = () => window.location.href,
  ) {}

  async request(
    workspaceID: string,
    action: FactoryGitAction,
    body?: Record<string, unknown>,
  ): Promise<unknown> {
    const root = factoryWorkspaceRuntimePath(workspaceID, this.href()).replace(/\/runtime$/, "");
    const response = await this.fetcher(`${root}/git/${action}`, {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: { "content-type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const value: unknown = await response.json();
    if (!response.ok) {
      throw new Error(
        value && typeof value === "object" && "error" in value && typeof value.error === "string"
          ? value.error
          : "Git is unavailable. Reopen your Workspace and refresh Git status.",
      );
    }
    return value;
  }

  async show(
    workspaceID: string,
    path: string,
    ref = "HEAD",
  ): Promise<{ content: string; exists: boolean }> {
    const value = await this.request(workspaceID, "show", { path, ref });
    if (
      !value ||
      typeof value !== "object" ||
      !("content" in value) ||
      typeof value.content !== "string" ||
      !("exists" in value) ||
      typeof value.exists !== "boolean"
    ) {
      throw new Error("Git file content is invalid");
    }
    return { content: value.content, exists: value.exists };
  }
}

function isFileEntry(file: unknown): file is FactoryGitFile {
  return Boolean(
    file &&
      typeof file === "object" &&
      "path" in file &&
      typeof file.path === "string" &&
      "status" in file &&
      typeof file.status === "string" &&
      file.status.length === 2,
  );
}

export function factoryGitStatus(raw: unknown): FactoryGitStatus {
  if (
    !raw ||
    typeof raw !== "object" ||
    !("head" in raw) ||
    typeof raw.head !== "string" ||
    !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(raw.head) ||
    !("branch" in raw) ||
    typeof raw.branch !== "string" ||
    !("files" in raw) ||
    !Array.isArray(raw.files) ||
    raw.files.length > 1000 ||
    !raw.files.every(isFileEntry)
  )
    throw new Error("Git status is invalid");
  return raw as FactoryGitStatus;
}
