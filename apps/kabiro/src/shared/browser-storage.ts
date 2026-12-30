type ReadStorage = Pick<Storage, "getItem">;
type WriteStorage = Pick<Storage, "setItem" | "removeItem">;
type FullStorage = Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">;

const tryStorage = <T>(run: () => T, fallback: T): T => {
  try {
    return run();
  } catch {
    return fallback;
  }
};

const defaultLocal = (): FullStorage | undefined =>
  tryStorage(() => globalThis.localStorage, undefined);
const defaultSession = (): Pick<Storage, "getItem" | "setItem" | "removeItem"> | undefined =>
  tryStorage(() => globalThis.sessionStorage, undefined);

export const readSessionText = (key: string): string | null =>
  tryStorage(() => defaultSession()?.getItem(key) ?? null, null);

export const writeSessionText = (key: string, value: string): boolean =>
  tryStorage(() => {
    const storage = defaultSession();
    if (!storage) return false;
    storage.setItem(key, value);
    return true;
  }, false);

const DRAFT_STORAGE_PREFIX = "kabiro:draft:";
const draftStorageKey = (scope: string): string => `${DRAFT_STORAGE_PREFIX}${scope}`;

export const readStorageText = (key: string, storage?: ReadStorage): string | null =>
  tryStorage(() => (storage ?? defaultLocal())?.getItem(key) ?? null, null);

export const writeStorageText = (
  key: string,
  value: string,
  onError?: () => void,
  storage?: WriteStorage,
): boolean => {
  try {
    const store = storage ?? defaultLocal();
    if (!store) return false;
    store.setItem(key, value);
    return true;
  } catch {
    onError?.();
    return false;
  }
};

export const removeStorageKey = (key: string, storage?: Pick<Storage, "removeItem">): void =>
  tryStorage(() => {
    (storage ?? defaultLocal())?.removeItem(key);
  }, undefined);

export const readStorageJSON = <T>(
  key: string,
  parse: (raw: unknown) => T | undefined,
  storage?: ReadStorage,
): T | undefined =>
  tryStorage(() => {
    const raw = (storage ?? defaultLocal())?.getItem(key);
    return raw ? parse(JSON.parse(raw)) : undefined;
  }, undefined);

export const writeStorageJSON = (
  key: string,
  value: unknown,
  onError?: () => void,
  storage?: WriteStorage,
): void => {
  writeStorageText(key, JSON.stringify(value), onError, storage);
};

const clearStoragePrefix = (prefix: string, storage?: FullStorage): void =>
  tryStorage(() => {
    const store = storage ?? defaultLocal();
    if (!store) return;
    const keys: string[] = [];
    for (let i = 0; i < store.length; i++) {
      const k = store.key(i);
      if (k?.startsWith(prefix)) keys.push(k);
    }
    for (const k of keys) store.removeItem(k);
  }, undefined);

export function subscribeStorageKey(
  matcher: string | ((key: string) => boolean),
  onChange: (key: string | null, newValue: string | null) => void,
): () => void {
  if (typeof window === "undefined") return () => {};
  const matches = typeof matcher === "string" ? (k: string) => k === matcher : matcher;
  const onStorage = (event: StorageEvent) => {
    const local = defaultLocal();
    if (event.storageArea && event.storageArea !== local) return;
    if (event.key === null) {
      onChange(null, null);
      return;
    }
    if (matches(event.key)) {
      // Re-read authoritative current value from localStorage so queued stale events cannot clobber newer local writes.
      onChange(event.key, readStorageText(event.key));
    }
  };
  window.addEventListener("storage", onStorage);
  return () => window.removeEventListener("storage", onStorage);
}

const LEGACY_DRAFT_PREFIXES = ["coding:", "chat-draft:"] as const;
const lastLocalDraftWrite = new Map<string, number>();
const recordLocalDraftWrite = (scope: string) => {
  lastLocalDraftWrite.delete(scope);
  lastLocalDraftWrite.set(scope, Date.now());
  if (lastLocalDraftWrite.size > 64) {
    const oldest = lastLocalDraftWrite.keys().next().value;
    if (oldest !== undefined) lastLocalDraftWrite.delete(oldest);
  }
};

/**
 * Shared composer draft storage (localStorage-backed so drafts sync live across
 * Desktop and Ejected IDE tabs and survive accidental tab closes, and clear on submit/sign-out).
 */
export const readDraftText = (scope: string): string | null => {
  const local = readStorageText(draftStorageKey(scope));
  if (local !== null) return local;
  return tryStorage(() => defaultSession()?.getItem(scope) ?? null, null);
};

export const writeDraftText = (scope: string, value: string): void => {
  recordLocalDraftWrite(scope);
  if (value) {
    // Prefer localStorage for cross-tab sync; fall back to sessionStorage if localStorage is unavailable/full.
    if (writeStorageText(draftStorageKey(scope), value)) {
      tryStorage(() => defaultSession()?.removeItem(scope), undefined);
    } else {
      tryStorage(() => defaultSession()?.setItem(scope, value), undefined);
    }
    return;
  }
  removeStorageKey(draftStorageKey(scope));
  tryStorage(() => defaultSession()?.removeItem(scope), undefined);
};

export const removeDraftText = (scope: string): void => {
  recordLocalDraftWrite(scope);
  removeStorageKey(draftStorageKey(scope));
  tryStorage(() => defaultSession()?.removeItem(scope), undefined);
};

export const clearAllDrafts = (): void => {
  clearStoragePrefix(DRAFT_STORAGE_PREFIX);
  tryStorage(() => {
    const sess = globalThis.sessionStorage;
    if (!sess) return;
    const keys: string[] = [];
    for (let i = 0; i < sess.length; i++) {
      const k = sess.key(i);
      if (k && LEGACY_DRAFT_PREFIXES.some((p) => k.startsWith(p))) keys.push(k);
    }
    for (const k of keys) sess.removeItem(k);
  }, undefined);
};

export const subscribeDraftText = (
  onChange: (scope: string | null, value: string | null) => void,
): (() => void) =>
  subscribeStorageKey(
    (k) => k.startsWith(DRAFT_STORAGE_PREFIX),
    (key, value) => {
      if (key === null) return onChange(null, null);
      const scope = key.slice(DRAFT_STORAGE_PREFIX.length);
      const wroteAt = lastLocalDraftWrite.get(scope) ?? 0;
      if (Date.now() - wroteAt < 350) return;
      onChange(scope, value);
    },
  );

/**
 * Cross-tab timestamp claim (e.g. deduplicating notification chimes when
 * Desktop, Ejected IDE, and Ejected Preview tabs are open simultaneously).
 */
export function claimCrossTabCooldown(
  key: string,
  cooldownMs: number,
  now = Date.now(),
  storage?: Pick<Storage, "getItem" | "setItem">,
): boolean {
  const store = storage ?? defaultLocal();
  if (!store) return true;
  return tryStorage(() => {
    const prev = Number(store.getItem(key) ?? "0");
    if (Number.isFinite(prev) && now - prev < cooldownMs) return false;
    store.setItem(key, String(now));
    return true;
  }, true);
}

type WorkspaceTabRole = "standalone-ide" | "desktop" | "standalone-preview";

export type WorkspaceTabRequest =
  | {
      readonly kind: "preview-element-picked";
      readonly requestId: string;
      readonly projectId: string;
      readonly workspaceId: string;
      readonly prompt: string;
    }
  | {
      readonly kind: "open-service-logs";
      readonly requestId: string;
      readonly projectId: string;
      readonly workspaceId: string;
      readonly process?: string | undefined;
    };

type WorkspaceTabAck = {
  readonly kind: "ack";
  readonly requestId: string;
  readonly target: "standalone-ide" | "desktop";
};

type WorkspaceTabWireMessage = WorkspaceTabRequest | WorkspaceTabAck;

const asShortStr = (v: unknown, max: number): string | undefined =>
  typeof v === "string" && v.length > 0 && v.length <= max ? v : undefined;

export function parseWorkspaceTabMessage(raw: unknown): WorkspaceTabWireMessage | null {
  if (!raw || typeof raw !== "object") return null;
  const d = raw as Record<string, unknown>;
  const requestId = asShortStr(d["requestId"], 80);
  if (!requestId) return null;
  if (d["kind"] === "ack") {
    const target = d["target"];
    return target === "standalone-ide" || target === "desktop"
      ? { kind: "ack", requestId, target }
      : null;
  }
  const projectId = asShortStr(d["projectId"], 80);
  const workspaceId = asShortStr(d["workspaceId"], 80);
  if (!projectId || !workspaceId) return null;
  if (d["kind"] === "preview-element-picked") {
    const prompt = asShortStr(d["prompt"], 4_000);
    return prompt
      ? { kind: "preview-element-picked", requestId, projectId, workspaceId, prompt }
      : null;
  }
  if (d["kind"] === "open-service-logs") {
    const proc = d["process"] === undefined ? undefined : asShortStr(d["process"], 64);
    if (d["process"] !== undefined && !proc) return null;
    return {
      kind: "open-service-logs",
      requestId,
      projectId,
      workspaceId,
      ...(proc ? { process: proc } : {}),
    };
  }
  return null;
}

export function createWorkspaceTabChannel(workspaceID: string) {
  const name = `kabiro:workspace:${workspaceID}`;
  const channel =
    typeof globalThis.BroadcastChannel === "function"
      ? tryStorage(() => new globalThis.BroadcastChannel(name), null)
      : null;
  const pendingAcks = new Map<
    string,
    {
      resolve: (target: "standalone-ide" | "desktop" | null) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  const seenAcks = new Set<string>();
  const recordSeenAck = (id: string) => {
    seenAcks.add(id);
    if (seenAcks.size > 64) {
      const oldest = seenAcks.values().next().value;
      if (oldest !== undefined) seenAcks.delete(oldest);
    }
  };
  const deferredTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const handlers = new Set<(msg: WorkspaceTabRequest) => "standalone-ide" | "desktop" | false>();
  let role: WorkspaceTabRole = "standalone-preview";

  const dispatchToHandlers = (msg: WorkspaceTabRequest) => {
    if (seenAcks.has(msg.requestId)) return;
    for (const handler of handlers) {
      const target = handler(msg);
      if (target) {
        recordSeenAck(msg.requestId);
        try {
          channel?.postMessage({
            kind: "ack",
            requestId: msg.requestId,
            target,
          } satisfies WorkspaceTabAck);
        } catch {}
        return;
      }
    }
  };

  const onMessage = (event: MessageEvent) => {
    const parsed = parseWorkspaceTabMessage(event.data);
    if (!parsed) return;
    if (parsed.kind === "ack") {
      recordSeenAck(parsed.requestId);
      const pending = pendingAcks.get(parsed.requestId);
      if (pending) {
        clearTimeout(pending.timer);
        pendingAcks.delete(parsed.requestId);
        pending.resolve(parsed.target);
      }
      const deferred = deferredTimers.get(parsed.requestId);
      if (deferred) {
        clearTimeout(deferred);
        deferredTimers.delete(parsed.requestId);
      }
      return;
    }
    if (parsed.workspaceId !== workspaceID || handlers.size === 0 || seenAcks.has(parsed.requestId))
      return;
    if (role === "desktop") {
      // Yield briefly so an open Ejected IDE tab on Monitor 1 wins cleanly without double-handling.
      const timer = setTimeout(() => {
        deferredTimers.delete(parsed.requestId);
        if (!seenAcks.has(parsed.requestId)) dispatchToHandlers(parsed);
      }, 40);
      deferredTimers.set(parsed.requestId, timer);
      return;
    }
    dispatchToHandlers(parsed);
  };

  if (channel) channel.addEventListener("message", onMessage);

  return {
    listen(
      listenerRole: "standalone-ide" | "desktop",
      handler: (msg: WorkspaceTabRequest) => boolean,
    ): () => void {
      role = listenerRole;
      const wrapped = (msg: WorkspaceTabRequest) => (handler(msg) ? listenerRole : false);
      handlers.add(wrapped);
      return () => {
        handlers.delete(wrapped);
      };
    },
    sendWithAck(
      msg: WorkspaceTabRequest,
      timeoutMs = 240,
    ): Promise<"standalone-ide" | "desktop" | null> {
      if (!channel) return Promise.resolve(null);
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          pendingAcks.delete(msg.requestId);
          resolve(null);
        }, timeoutMs);
        pendingAcks.set(msg.requestId, { resolve, timer });
        try {
          channel.postMessage(msg);
        } catch {
          clearTimeout(timer);
          pendingAcks.delete(msg.requestId);
          resolve(null);
        }
      });
    },
    close() {
      for (const p of pendingAcks.values()) {
        clearTimeout(p.timer);
        p.resolve(null);
      }
      pendingAcks.clear();
      for (const t of deferredTimers.values()) clearTimeout(t);
      deferredTimers.clear();
      handlers.clear();
      seenAcks.clear();
      if (channel) {
        channel.removeEventListener("message", onMessage);
        channel.close();
      }
    },
  };
}
