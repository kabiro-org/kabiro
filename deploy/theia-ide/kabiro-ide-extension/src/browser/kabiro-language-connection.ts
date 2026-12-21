import {
  AbstractMessageReader,
  AbstractMessageWriter,
  createMessageConnection,
  type DataCallback,
  type Message,
  type MessageConnection,
} from "@theia/core/shared/vscode-languageserver-protocol";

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

class WebSocketReader extends AbstractMessageReader {
  private cb: DataCallback | undefined;
  private readonly onMessage = (e: MessageEvent<unknown>) => {
    try {
      if (typeof e.data !== "string" || e.data.length > MAX_BYTES) throw new Error();
      const m = JSON.parse(e.data) as Message & { jsonrpc?: unknown };
      if (!m || typeof m !== "object" || m.jsonrpc !== "2.0") throw new Error();
      this.cb?.(m);
    } catch {
      this.socket.close(1002);
    }
  };
  private readonly handleClose = () => this.fireClose();

  constructor(private readonly socket: WebSocket) {
    super();
  }

  listen(cb: DataCallback) {
    this.cb = cb;
    this.socket.addEventListener("message", this.onMessage);
    this.socket.addEventListener("close", this.handleClose);
    return { dispose: () => this.dispose() };
  }

  override dispose() {
    this.cb = undefined;
    this.socket.removeEventListener("message", this.onMessage);
    this.socket.removeEventListener("close", this.handleClose);
    super.dispose();
  }
}

class WebSocketWriter extends AbstractMessageWriter {
  constructor(private readonly socket: WebSocket) {
    super();
  }

  write(msg: Message): Promise<void> {
    const body = JSON.stringify(msg);
    if (
      this.socket.readyState !== WebSocket.OPEN ||
      encoder.encode(body).byteLength > MAX_BYTES ||
      this.socket.bufferedAmount > MAX_BYTES
    ) {
      this.socket.close(1009, "Language connection is unavailable.");
      return Promise.reject(new Error("Language connection is unavailable."));
    }
    this.socket.send(body);
    return Promise.resolve();
  }

  end() {
    this.socket.close();
  }
}

export function languageConnection(socket: WebSocket): LanguageConnection {
  const reader = new WebSocketReader(socket);
  const writer = new WebSocketWriter(socket);
  const conn: MessageConnection = createMessageConnection(reader, writer);
  conn.listen();
  return {
    sendRequest: <T>(method: string, params?: unknown, token?: CancelToken) =>
      params !== undefined
        ? token
          ? conn.sendRequest<T>(method, params, token as never)
          : conn.sendRequest<T>(method, params)
        : token
          ? conn.sendRequest<T>(method, token as never)
          : conn.sendRequest<T>(method),
    sendNotification: (method, params) =>
      params !== undefined ? conn.sendNotification(method, params) : conn.sendNotification(method),
    onNotification(
      methodOrCb: string | ((method: string, params: unknown) => void),
      cb?: (params: unknown) => void,
    ) {
      if (typeof methodOrCb === "function") conn.onNotification(methodOrCb);
      else if (cb) conn.onNotification(methodOrCb, cb);
    },
    onClose: (cb) => void conn.onClose(cb),
    dispose() {
      reader.dispose();
      conn.dispose();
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
  return Promise.race([
    Promise.resolve().then(() => conn.sendRequest<T>(method, params, token)),
    deadline,
  ]).finally(() => clearTimeout(timer));
}
