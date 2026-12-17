export type ActivityNavigationMessage = {
  type: "kabiro:open-activity";
  id: string;
  workspaceID: string;
  path: string;
  kind: "file" | "diff" | "follow";
  line?: number;
  diff?: string;
  truncated?: boolean;
};

export function activityNavigationMessage(value: unknown): ActivityNavigationMessage | undefined {
  if (!value || typeof value !== "object") return;
  const candidate = value as Partial<ActivityNavigationMessage>;
  if (
    candidate.type !== "kabiro:open-activity" ||
    typeof candidate.id !== "string" ||
    !/^[0-9a-f-]{36}$/.test(candidate.id) ||
    typeof candidate.workspaceID !== "string" ||
    !/^[0-9a-f-]{36}$/.test(candidate.workspaceID) ||
    typeof candidate.path !== "string" ||
    !candidate.path ||
    candidate.path.length > 1000 ||
    candidate.path.startsWith("/") ||
    [...candidate.path].some(
      (character) =>
        character === "\\" || character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
    ) ||
    candidate.path.includes("://") ||
    candidate.path
      .split("/")
      .some(
        (part) =>
          !part ||
          part === "." ||
          part === ".." ||
          part === ".git" ||
          part.startsWith(".kabiro-save-"),
      ) ||
    (candidate.kind !== "file" && candidate.kind !== "diff" && candidate.kind !== "follow") ||
    (candidate.line !== undefined &&
      (!Number.isInteger(candidate.line) || candidate.line < 1 || candidate.line > 10_000_000)) ||
    (candidate.diff !== undefined &&
      (typeof candidate.diff !== "string" || candidate.diff.length > 64_000)) ||
    (candidate.kind === "diff" && !candidate.diff) ||
    (candidate.truncated !== undefined && typeof candidate.truncated !== "boolean")
  )
    return;
  return candidate as ActivityNavigationMessage;
}

/**
 * Decides when the editor may move to a file the agent just changed. The editor holds back
 * while the person is typing, scrolling or clicking, and catches up once they stop. Only the
 * newest target waits, so a burst of edits moves the editor once.
 */
export class AgentFollowGate<T> {
  #following = true;
  #pending: T | undefined;
  #lastInteraction = Number.NEGATIVE_INFINITY;
  constructor(
    private readonly now: () => number,
    private readonly quietMs: number,
  ) {}

  get following() {
    return this.#following;
  }

  setFollowing(following: boolean) {
    this.#following = following;
    if (!following) this.#pending = undefined;
  }

  interact() {
    this.#lastInteraction = this.now();
  }

  offer(target: T) {
    if (this.#following) this.#pending = target;
  }

  /** Returns the waiting target once the person has been quiet long enough. */
  take(): T | undefined {
    if (!this.#following || this.#pending === undefined) return undefined;
    if (this.now() - this.#lastInteraction < this.quietMs) return undefined;
    const target = this.#pending;
    this.#pending = undefined;
    return target;
  }

  get waiting() {
    return this.#pending !== undefined;
  }

  quietRemaining() {
    return Math.max(0, this.quietMs - (this.now() - this.#lastInteraction));
  }
}
