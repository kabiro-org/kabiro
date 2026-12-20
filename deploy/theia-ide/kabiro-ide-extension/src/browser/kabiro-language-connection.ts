export type KabiroLanguage = "typescript" | "python";

type CancelToken = {
  readonly isCancellationRequested: boolean;
  onCancellationRequested(cb: () => void): { dispose(): void };
};

export interface LanguageConnection {
  sendRequest<T>(method: string, params?: unknown, token?: CancelToken): Promise<T>;
  sendNotification(method: string, params?: unknown): Promise<void>;
  onNotification(cb: (method: string, params: unknown) => void): void;
  onNotification<P>(method: string, cb: (params: P) => void): void;
  onClose(cb: () => void): void;
  dispose(): void;
}

const TS_LANGS = new Set(["typescript", "typescriptreact", "javascript", "javascriptreact"]);
const MAX_BYTES = 1 << 20;
const encoder = new TextEncoder();

export const languagePreset = (id: string): KabiroLanguage | undefined =>
  TS_LANGS.has(id) ? "typescript" : id === "python" ? "python" : undefined;

export function languageConnection(socket: WebSocket): LanguageConnection {
  let nextId = 0;
  let closed = false;
  const pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void; off?: () => void }
  >();
  const listeners: Array<{ method?: string; cb: (a: unknown, b?: unknown) => void }> = [];
  const closeCbs: Array<() => void> = [];

  const send = (msg: object) => {
    const body = JSON.stringify({ jsonrpc: "2.0", ...msg });
    if (
      closed ||
      socket.readyState !== WebSocket.OPEN ||
      encoder.encode(body).byteLength > MAX_BYTES ||
      socket.bufferedAmount > MAX_BYTES
    ) {
      socket.close(1009, "Language connection is unavailable.");
      throw new Error("Language connection is unavailable.");
    }
    socket.send(body);
  };

  const shutdown = (reason: string, notify: boolean) => {
    if (closed) return;
    closed = true;
    socket.removeEventListener("message", onMessage);
    socket.removeEventListener("close", onClose);
    const err = new Error(reason);
    for (const p of pending.values()) {
      p.off?.();
      p.reject(err);
    }
    pending.clear();
    if (notify) for (const fn of closeCbs) fn();
    listeners.length = closeCbs.length = 0;
  };

  const onMessage = (e: MessageEvent<unknown>) => {
    if (closed) return;
    try {
      if (typeof e.data !== "string" || e.data.length > MAX_BYTES) throw new Error();
      const m = JSON.parse(e.data) as {
        jsonrpc?: unknown;
        id?: number;
        method?: string;
        params?: unknown;
        result?: unknown;
        error?: { message?: string };
      };
      if (!m || typeof m !== "object" || m.jsonrpc !== "2.0") throw new Error();
      if (typeof m.id === "number" && m.method === undefined) {
        const entry = pending.get(m.id);
        if (!entry) return;
        pending.delete(m.id);
        entry.off?.();
        if (m.error) entry.reject(new Error(m.error.message ?? "Language request failed."));
        else entry.resolve(m.result);
      } else if (typeof m.method === "string" && m.id === undefined) {
        for (const l of listeners) {
          if (!l.method) l.cb(m.method, m.params);
          else if (l.method === m.method) l.cb(m.params);
        }
      }
    } catch {
      socket.close(1002);
    }
  };
  const onClose = () => shutdown("Language connection closed.", true);
  socket.addEventListener("message", onMessage);
  socket.addEventListener("close", onClose);

  return {
    sendRequest<T>(method: string, params?: unknown, token?: CancelToken): Promise<T> {
      if (token?.isCancellationRequested) return Promise.reject(new Error("Request cancelled."));
      const id = ++nextId;
      return new Promise<T>((resolve, reject) => {
        const sub = token?.onCancellationRequested(() => {
          if (!pending.delete(id)) return;
          try {
            send({ method: "$/cancelRequest", params: { id } });
          } catch {}
          reject(new Error("Request cancelled."));
        });
        pending.set(id, {
          resolve: resolve as (v: unknown) => void,
          reject,
          off: () => sub?.dispose(),
        });
        try {
          send({ id, method, params });
        } catch (err) {
          pending.delete(id);
          sub?.dispose();
          reject(err instanceof Error ? err : new Error("Language connection is unavailable."));
        }
      });
    },
    sendNotification: async (method, params) => send({ method, params }),
    onNotification(
      methodOrCb: string | ((method: string, params: unknown) => void),
      cb?: (params: never) => void,
    ) {
      if (typeof methodOrCb === "function")
        listeners.push({ cb: methodOrCb as (a: unknown, b?: unknown) => void });
      else if (cb) listeners.push({ method: methodOrCb, cb: cb as (a: unknown) => void });
    },
    onClose: (cb) => void closeCbs.push(cb),
    dispose: () => {
      shutdown("Language connection disposed.", false);
      socket.close();
    },
  };
}

export function languageRequest<T>(
  conn: LanguageConnection,
  socket: WebSocket,
  method: string,
  params: unknown,
  token?: CancelToken,
  timeoutMS = 20_000,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      socket.close(1011, "Language server did not respond.");
      reject(new Error("Language server did not respond. Reconnect project tools to retry."));
    }, timeoutMS);
  });
  return Promise.race([conn.sendRequest<T>(method, params, token), deadline]).finally(() =>
    clearTimeout(timer),
  );
}
