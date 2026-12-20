const cachedOriginByKey = new Map<string, Promise<string | undefined>>();

function parseKabiroOrigin(raw: string): string {
  const origin = new URL(raw);
  if (!["http:", "https:"].includes(origin.protocol) || origin.origin !== raw)
    throw new Error("Editor origin is invalid");
  return origin.origin;
}

function readMetaKabiroOrigin(): string | undefined {
  if (typeof document === "undefined" || typeof document.head?.querySelector !== "function")
    return undefined;
  const content = document.head
    .querySelector('meta[name="kabiro-origin"]')
    ?.getAttribute("content")
    ?.trim();
  return content ? parseKabiroOrigin(content) : undefined;
}

export async function authorizedKabiroOrigin(
  href: string,
  referrer: string,
  fetcher?: (input: URL, init?: RequestInit) => Promise<Response>,
): Promise<string | undefined> {
  const location = new URL(href);
  if (!location.pathname.startsWith("/editor/"))
    return referrer ? new URL(referrer).origin : undefined;
  if (!fetcher) {
    const metaOrigin = readMetaKabiroOrigin();
    if (metaOrigin) return metaOrigin;
  }
  const resolve = async (fetchImpl: (input: URL, init?: RequestInit) => Promise<Response>) => {
    const res = await fetchImpl(new URL("__kabiro/context", new URL("./", location)), {
      credentials: "same-origin",
      cache: "no-store",
    });
    if (!res.ok) throw new Error("Editor context is unavailable");
    const v = (await res.json()) as { kabiroOrigin?: unknown } | null;
    if (!v || typeof v.kabiroOrigin !== "string") throw new Error("Editor context is invalid");
    return parseKabiroOrigin(v.kabiroOrigin);
  };
  if (fetcher) return resolve(fetcher);
  const key = `${location.origin}${location.pathname}`;
  const existing = cachedOriginByKey.get(key);
  if (existing) return existing;
  const promise = resolve(globalThis.fetch.bind(globalThis)).catch((cause) => {
    cachedOriginByKey.delete(key);
    throw cause;
  });
  cachedOriginByKey.set(key, promise);
  return promise;
}

export async function postParentMessage(
  message: Readonly<Record<string, unknown>>,
  knownOrigin?: string,
): Promise<void> {
  if (typeof window === "undefined" || window.parent === window) return;
  const origin =
    knownOrigin ?? (await authorizedKabiroOrigin(window.location.href, document.referrer));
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
  pending: [] as Array<{ origin: string; data: unknown }>,
  origin: undefined as string | undefined,
  listener: undefined as ((event: MessageEvent<unknown>) => void) | undefined,
  generation: 0,
};

const messageType = (data: unknown) =>
  data && typeof data === "object" && typeof (data as { type?: unknown }).type === "string"
    ? (data as { type: string }).type
    : undefined;

function dispatch(data: unknown, origin: string) {
  const type = messageType(data);
  const set = type ? bus.handlers.get(type) : undefined;
  if (!set?.size) return false;
  for (const fn of [...set]) fn(data, origin);
  return true;
}

function enqueue(origin: string, data: unknown) {
  if (bus.pending.length >= 16) bus.pending.shift();
  bus.pending.push({ origin, data });
}

function attachBus() {
  if (bus.listener) return;
  const gen = ++bus.generation;
  bus.origin = undefined;
  try {
    if (window.location.pathname.startsWith("/editor/")) bus.origin = readMetaKabiroOrigin();
  } catch {}
  if (!bus.origin) {
    void authorizedKabiroOrigin(window.location.href, document.referrer)
      .then((origin) => {
        if (gen !== bus.generation || !origin) return;
        bus.origin = origin;
        const queued = bus.pending;
        bus.pending = [];
        for (const item of queued)
          if (item.origin === origin && !dispatch(item.data, origin)) bus.pending.push(item);
      })
      .catch(() => {
        if (gen === bus.generation) bus.pending = [];
      });
  }
  bus.listener = (e: MessageEvent<unknown>) => {
    if (window.parent === window || e.source !== window.parent) return;
    if (!bus.origin) return enqueue(e.origin, e.data);
    if (e.origin === bus.origin && !dispatch(e.data, bus.origin)) enqueue(e.origin, e.data);
  };
  window.addEventListener("message", bus.listener);
}

export function onParentMessage(
  type: ParentMessageType,
  handler: ParentMessageHandler,
): () => void {
  attachBus();
  const set = bus.handlers.get(type) ?? new Set<ParentMessageHandler>();
  bus.handlers.set(type, set);
  set.add(handler);
  if (bus.origin && bus.pending.length > 0) {
    bus.pending = bus.pending.filter((item) => {
      if (item.origin === bus.origin && messageType(item.data) === type) {
        handler(item.data, bus.origin);
        return false;
      }
      return true;
    });
  }
  return () => {
    set.delete(handler);
    if (set.size === 0) bus.handlers.delete(type);
    if (bus.handlers.size === 0 && bus.listener) {
      window.removeEventListener("message", bus.listener);
      bus.listener = bus.origin = undefined;
      bus.pending = [];
      bus.generation++;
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
