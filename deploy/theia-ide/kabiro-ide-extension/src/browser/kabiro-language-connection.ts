import {
  AbstractMessageReader,
  AbstractMessageWriter,
  type CancellationToken,
  createMessageConnection,
  type DataCallback,
  type Disposable,
  type Message,
  type MessageConnection,
} from "#kabiro-jsonrpc";

export type KabiroLanguage = "typescript" | "python";

const TS_LANGS = new Set(["typescript", "typescriptreact", "javascript", "javascriptreact"]);
const MAX_BYTES = 1 << 20;
const encoder = new TextEncoder();

export const languagePreset = (id: string): KabiroLanguage | undefined =>
  TS_LANGS.has(id) ? "typescript" : id === "python" ? "python" : undefined;

class SocketReader extends AbstractMessageReader {
  #detach: (() => void) | undefined;
  constructor(private readonly socket: WebSocket) {
    super();
  }
  listen(cb: DataCallback): Disposable {
    const onMsg = (e: MessageEvent<unknown>) => {
      try {
        if (typeof e.data !== "string" || e.data.length > MAX_BYTES)
          throw new Error("Language response is too large.");
        const v: unknown = JSON.parse(e.data);
        if (!v || typeof v !== "object" || (v as { jsonrpc?: unknown }).jsonrpc !== "2.0")
          throw new Error("Language response is invalid.");
        cb(v as Message);
      } catch (err) {
        this.fireError(err);
        this.socket.close(1002);
      }
    };
    const onClose = () => this.fireClose();
    this.socket.addEventListener("message", onMsg);
    this.socket.addEventListener("close", onClose);
    this.#detach = () => {
      this.socket.removeEventListener("message", onMsg);
      this.socket.removeEventListener("close", onClose);
      this.#detach = undefined;
    };
    return { dispose: () => this.#detach?.() };
  }
  override dispose() {
    this.#detach?.();
    super.dispose();
  }
}

class SocketWriter extends AbstractMessageWriter {
  constructor(private readonly socket: WebSocket) {
    super();
  }
  async write(msg: Message) {
    const body = JSON.stringify(msg);
    if (
      this.socket.readyState !== WebSocket.OPEN ||
      encoder.encode(body).byteLength > MAX_BYTES ||
      this.socket.bufferedAmount > MAX_BYTES
    ) {
      this.socket.close(1009, "Language connection is unavailable.");
      throw new Error("Language connection is unavailable.");
    }
    this.socket.send(body);
  }
  end() {
    this.socket.close();
  }
}

export function languageConnection(socket: WebSocket) {
  const reader = new SocketReader(socket);
  const writer = new SocketWriter(socket);
  const conn = createMessageConnection(reader, writer);
  conn.onDispose(() => {
    reader.dispose();
    writer.dispose();
    socket.close();
  });
  conn.listen();
  return conn;
}

export function languageRequest<T>(
  conn: MessageConnection,
  socket: WebSocket,
  method: string,
  params: unknown,
  token?: CancellationToken,
  timeoutMS = 20_000,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      socket.close(1011, "Language server did not respond.");
      reject(new Error("Language server did not respond. Reconnect project tools to retry."));
    }, timeoutMS);
  });
  const req = token
    ? conn.sendRequest<T>(method, params, token)
    : conn.sendRequest<T>(method, params);
  return Promise.race([req, deadline]).finally(() => clearTimeout(timer));
}
