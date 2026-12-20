function parseKabiroOrigin(raw: string): string {
  const origin = new URL(raw);
  if (!["http:", "https:"].includes(origin.protocol) || origin.origin !== raw)
    throw new Error("Editor origin is invalid");
  return origin.origin;
}

function readMetaKabiroOrigin(): string | undefined {
  const content =
    typeof document !== "undefined"
      ? document.head
          ?.querySelector?.('meta[name="kabiro-origin"]')
          ?.getAttribute("content")
          ?.trim()
      : undefined;
  return content ? parseKabiroOrigin(content) : undefined;
}

export function authorizedKabiroOrigin(href: string, referrer: string): string | undefined {
  const location = new URL(href);
  if (!location.pathname.startsWith("/editor/"))
    return referrer ? new URL(referrer).origin : undefined;
  return readMetaKabiroOrigin();
}

export function postParentMessage(
  message: Readonly<Record<string, unknown>>,
  knownOrigin?: string,
): void {
  if (typeof window === "undefined" || window.parent === window) return;
  const origin = knownOrigin ?? authorizedKabiroOrigin(window.location.href, document.referrer);
  if (origin) window.parent.postMessage(message, origin);
}

export type ParentMessageType =
  | "kabiro:set-theme"
  | "kabiro:select-workspace"
  | "kabiro:focus-service-logs"
  | "kabiro:open-activity"
  | "kabiro:refresh-runtime";
type ParentMessageHandler = (data: unknown, origin: string) => void;

const bus = {
  handlers: new Map<string, Set<ParentMessageHandler>>(),
  listener: undefined as ((event: MessageEvent<unknown>) => void) | undefined,
};

export function onParentMessage(
  type: ParentMessageType,
  handler: ParentMessageHandler,
): () => void {
  if (!bus.listener) {
    let origin: string | undefined;
    try {
      origin = authorizedKabiroOrigin(window.location.href, document.referrer);
    } catch {}
    bus.listener = (e: MessageEvent<unknown>) => {
      if (!origin || window.parent === window || e.source !== window.parent || e.origin !== origin)
        return;
      const t =
        e.data &&
        typeof e.data === "object" &&
        typeof (e.data as { type?: unknown }).type === "string"
          ? (e.data as { type: string }).type
          : undefined;
      for (const fn of [...(bus.handlers.get(t ?? "") ?? [])]) fn(e.data, origin);
    };
    window.addEventListener("message", bus.listener);
  }
  const set = bus.handlers.get(type) ?? new Set<ParentMessageHandler>();
  bus.handlers.set(type, set);
  set.add(handler);
  return () => {
    set.delete(handler);
    if (set.size === 0) bus.handlers.delete(type);
    if (bus.handlers.size === 0 && bus.listener) {
      window.removeEventListener("message", bus.listener);
      bus.listener = undefined;
    }
  };
}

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

const UUID_RE = /^[0-9a-f-]{36}$/;

export function activityNavigationMessage(value: unknown): ActivityNavigationMessage | undefined {
  if (!value || typeof value !== "object") return;
  const c = value as Partial<ActivityNavigationMessage>;
  if (
    c.type !== "kabiro:open-activity" ||
    typeof c.id !== "string" ||
    !UUID_RE.test(c.id) ||
    typeof c.workspaceID !== "string" ||
    !UUID_RE.test(c.workspaceID) ||
    typeof c.path !== "string" ||
    !c.path ||
    c.path.length > 1000 ||
    c.path.startsWith("/") ||
    c.path.includes("://") ||
    [...c.path].some((ch) => ch === "\\" || ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127) ||
    c.path
      .split("/")
      .some(
        (p) => !p || p === "." || p === ".." || p === ".git" || p.startsWith(".kabiro-save-"),
      ) ||
    (c.kind !== "file" && c.kind !== "diff" && c.kind !== "follow") ||
    (c.line !== undefined && (!Number.isInteger(c.line) || c.line < 1 || c.line > 10_000_000)) ||
    (c.diff !== undefined && (typeof c.diff !== "string" || c.diff.length > 64_000)) ||
    (c.kind === "diff" && !c.diff) ||
    (c.truncated !== undefined && typeof c.truncated !== "boolean")
  )
    return;
  return c as ActivityNavigationMessage;
}
