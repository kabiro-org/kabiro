import { readFile } from "node:fs/promises";
import { z } from "zod";
import {
  type AppSocketEntry,
  type BrowserConnectionState,
  dispatchConfirmedBrowserFrame,
  frameInput,
  type PendingOperation,
  SubstrateBrowserOperationError,
  scopeInput,
  type VncStreamEntry,
} from "./substrate-browser-relay";

export { SubstrateBrowserOperationError };

const maximumFrameBytes = 4 << 20;
const protocol = "kabiro-native-browser-v1";
const maxConnectAttempts = 5;
const connectRetryDelayMS = 500;
const browserCallTimeoutMS = 60_000;

class RetryableBrowserConnectError extends Error {}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(
      new Error("Native Browser request was cancelled; do not replay unknown operations"),
    );
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("Native Browser request was cancelled; do not replay unknown operations"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
// The shared DOM lib hides Bun's server-side constructor overload and methods.
const NativeWebSocket = WebSocket as typeof WebSocket & {
  new (url: string | URL, options: Bun.WebSocketOptions): Bun.WebSocket;
};
const configurationInput = z.strictObject({
  routerURL: z.url().refine((value) => {
    const url = new URL(value);
    return (
      url.protocol === "wss:" &&
      !url.username &&
      !url.password &&
      url.pathname === "/" &&
      !url.search &&
      !url.hash
    );
  }),
  caFile: z.string().startsWith("/"),
  credentialFile: z.string().startsWith("/"),
  atespace: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
  actorName: z.string(),
  actorUID: z.uuid(),
  runtimeAttemptId: z.uuid(),
  generation: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  scope: scopeInput,
  token: z.string().regex(/^[a-f0-9]{64}$/),
  apps: z
    .array(z.string().regex(/^[a-z][a-z0-9-]{0,31}$/))
    .min(1)
    .max(8),
});

export type SubstrateBrowserConfiguration = z.infer<typeof configurationInput>;
export type SubstrateBrowserOperation = {
  operationId: string;
  action: string;
  runtimeAttemptId: string;
  generation: number;
  data: string;
};

export type SubstrateBrowserRelay = {
  requestApp(app: string, request: Request, path: string): Promise<Response>;
  openAppSocket(app: string, request: Request, path: string): Promise<SubstrateBrowserAppSocket>;
  inspect(app: string, signal: AbortSignal): Promise<unknown>;
};
export type SubstrateBrowserAppSocket = {
  protocol: string;
  messages: ReadableStream<{ messageType: 1 | 2; data: Uint8Array }>;
  send(messageType: 1 | 2, data: Uint8Array): Promise<void>;
  close(): void;
};

// Standard native Router ingress targets Actor port 80. Bun owns mTLS and
// WebSocket I/O with bounded initial connect retry across router propagation.
export async function connectSubstrateBrowser(
  input: SubstrateBrowserConfiguration,
  relay: SubstrateBrowserRelay,
  signal?: AbortSignal,
  beforeConnect: (connect: () => void) => Promise<void> = async (connect) => connect(),
) {
  const config = configurationInput.parse(input);
  const sessionHex = config.scope.sessionId.replaceAll("-", "");
  if (
    config.actorName !== `browser-${sessionHex}` &&
    !/^preview-browser-[a-f0-9]{32}$/.test(config.actorName)
  )
    throw new Error("Native Browser name does not match its immutable Session");
  signal?.throwIfAborted();
  const [ca, credential] = await Promise.all([
    readFile(config.caFile),
    readFile(config.credentialFile),
  ]);
  const admission = new AbortController();
  const live = signal ? AbortSignal.any([signal, admission.signal]) : admission.signal;
  let pending: ReturnType<typeof openNativeBrowserSocketWithRetry> | undefined;
  try {
    await beforeConnect(() => {
      live.throwIfAborted();
      if (pending) throw new Error("Native Browser connection was already dispatched");
      pending = openNativeBrowserSocketWithRetry(config, relay, ca, credential, live);
      // Adopt failures before the SQL admission transaction can finish.
      void pending.catch(() => {});
    });
    if (!pending) throw new Error("Native Browser connection was not admitted");
    return await pending;
  } catch (cause) {
    admission.abort(cause);
    await pending?.catch(() => {});
    throw cause;
  }
}

async function openNativeBrowserSocketWithRetry(
  config: SubstrateBrowserConfiguration,
  relay: SubstrateBrowserRelay,
  ca: Buffer,
  credential: Buffer,
  signal: AbortSignal,
) {
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxConnectAttempts; attempt++) {
    try {
      return await openNativeBrowserSocket(config, relay, ca, credential, signal);
    } catch (cause) {
      if (!(cause instanceof RetryableBrowserConnectError) || signal.aborted) {
        throw cause;
      }
      lastError = new Error(cause.message);
      if (attempt >= maxConnectAttempts) throw lastError;
      await sleepAbortable(connectRetryDelayMS, signal);
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error("Native Browser TLS connection was not confirmed");
}

async function openNativeBrowserSocket(
  config: SubstrateBrowserConfiguration,
  relay: SubstrateBrowserRelay,
  ca: Buffer,
  credential: Buffer,
  signal: AbortSignal,
) {
  const url = new URL("/internal/kabiro-browser", config.routerURL);
  const socket = new NativeWebSocket(url, {
    protocols: [protocol],
    perMessageDeflate: false,
    headers: {
      "ate-target-actor": `${config.atespace}/${config.actorName}`,
      Authorization: `Bearer ${config.token}`,
      "X-Kabiro-Actor-UID": config.actorUID,
      "X-Kabiro-Browser-Session": config.scope.sessionId,
    },
    tls: {
      ca,
      cert: credential,
      key: credential,
      rejectUnauthorized: true,
      serverName: "atenet-router.ate-system.svc",
    },
  });
  let confirmed = false,
    closed = false,
    sawMessage = false,
    protocolMismatch = false,
    timedOut = false;
  const ready = Promise.withResolvers<void>();
  const pending = new Map<string, PendingOperation>();
  const active = new Map<string, AbortController>();
  const appSockets = new Map<string, AppSocketEntry>();
  const seen = new Set<string>();
  const vncStreams = new Map<string, VncStreamEntry>();
  const end = (reason = "Native Browser connection ended; do not replay unknown operations") => {
    if (closed) return;
    closed = true;
    clearTimeout(connectTimer);
    signal?.removeEventListener("abort", aborted);
    socket.terminate();
    const retryable =
      !confirmed && !sawMessage && !protocolMismatch && !timedOut && !signal.aborted;
    ready.reject(retryable ? new RetryableBrowserConnectError(reason) : new Error(reason));
    for (const controller of active.values()) controller.abort(reason);
    active.clear();
    appSockets.clear();
    for (const stream of vncStreams.values()) {
      stream.ready.reject(new Error(reason));
      stream.onClose(reason);
    }
    vncStreams.clear();
    for (const operation of pending.values()) {
      clearTimeout(operation.timer);
      operation.reject(new Error(reason));
    }
    pending.clear();
  };
  const aborted = () =>
    end("Native Browser request was cancelled; do not replay unknown operations");
  signal?.addEventListener("abort", aborted, { once: true });
  const connectTimer = setTimeout(() => {
    timedOut = true;
    end("Native Browser identity was not confirmed");
  }, 25_000);
  const send = (frame: unknown) => {
    const encoded = JSON.stringify(frame);
    if (
      closed ||
      !confirmed ||
      socket.readyState !== WebSocket.OPEN ||
      Buffer.byteLength(encoded) > maximumFrameBytes ||
      socket.bufferedAmount + Buffer.byteLength(encoded) > maximumFrameBytes
    )
      throw new Error("Native Browser frame could not be sent");
    socket.send(encoded);
  };
  const connectionState: BrowserConnectionState = {
    config,
    relay,
    active,
    appSockets,
    seen,
    pending,
    vncStreams,
    isClosed: () => closed,
    send,
    end,
  };
  socket.addEventListener("open", () => {
    if (socket.protocol !== protocol) {
      protocolMismatch = true;
      end("Native Browser protocol was not confirmed");
    }
  });
  socket.addEventListener("message", (event) => {
    sawMessage = true;
    try {
      if (typeof event.data !== "string" || Buffer.byteLength(event.data) > maximumFrameBytes)
        throw new Error("Native Browser frame is invalid");
      const frame = frameInput.parse(JSON.parse(event.data));
      if (!confirmed) {
        const validHandshake =
          frame.type === "browser-connected" &&
          frame.actorUID === config.actorUID &&
          frame.sessionID === config.scope.sessionId &&
          socket.protocol === protocol;
        if (!validHandshake) throw new Error("Native Browser identity changed");
        confirmed = true;
        clearTimeout(connectTimer);
        ready.resolve();
        return;
      }
      dispatchConfirmedBrowserFrame(connectionState, frame);
    } catch {
      end("Native Browser response is invalid; do not replay unknown operations");
    }
  });
  socket.addEventListener("close", () => end());
  socket.addEventListener("error", () => end("Native Browser TLS connection was not confirmed"));
  if (signal?.aborted) aborted();
  await ready.promise;
  return {
    async operation(
      operation: SubstrateBrowserOperation,
      beforeSend: (send: () => void) => Promise<void>,
    ) {
      if (
        operation.runtimeAttemptId !== config.runtimeAttemptId ||
        operation.generation !== config.generation ||
        !z.uuid().safeParse(operation.operationId).success ||
        pending.has(operation.operationId)
      )
        throw new Error("Native Browser operation does not match its execution");
      const result = Promise.withResolvers<{ data?: string }>();
      const entry = {
        action: operation.action,
        ...result,
        timer: setTimeout(
          () => {
            if (pending.delete(operation.operationId))
              result.reject(new Error("Native Browser operation timed out; do not replay it"));
          },
          operation.action === "browser-call" ? browserCallTimeoutMS : 25_000,
        ),
      };
      pending.set(operation.operationId, entry);
      let dispatched = false;
      // Adopt the result before an asynchronous authority guard can fail it.
      void result.promise.catch(() => {});
      try {
        await beforeSend(() => {
          if (pending.get(operation.operationId) !== entry || closed || dispatched)
            throw new Error("Native Browser operation is no longer pending");
          dispatched = true;
          send({
            type: "operation-request",
            operation: { type: "operation-request", ...operation },
          });
        });
        if (!dispatched) throw new Error("Native Browser dispatch was not admitted");
      } catch (cause) {
        clearTimeout(entry.timer);
        pending.delete(operation.operationId);
        result.reject(
          cause instanceof Error ? cause : new Error("Native Browser dispatch was not confirmed"),
        );
      }
      return result.promise;
    },
    async openVncStream(options: {
      onData: (chunk: Uint8Array) => void;
      onClose: (reason?: string) => void;
    }) {
      const id = crypto.randomUUID();
      const streamReady = Promise.withResolvers<void>();
      vncStreams.set(id, {
        ready: streamReady,
        onData: options.onData,
        onClose: options.onClose,
      });
      const timer = setTimeout(() => {
        if (vncStreams.delete(id)) {
          streamReady.reject(new Error("Timed out opening virtual desktop VNC stream"));
        }
      }, 10_000);
      try {
        send({ type: "vnc-open", id });
        await streamReady.promise;
      } catch (cause) {
        vncStreams.delete(id);
        throw cause;
      } finally {
        clearTimeout(timer);
      }
      return {
        send(chunk: Uint8Array) {
          if (closed || !vncStreams.has(id)) return;
          for (let offset = 0; offset < chunk.byteLength; offset += 48 << 10) {
            const slice = chunk.subarray(offset, offset + (48 << 10));
            send({ type: "vnc-data", id, data: Buffer.from(slice).toString("base64") });
          }
        },
        close() {
          if (vncStreams.delete(id) && !closed) {
            try {
              send({ type: "vnc-close", id });
            } catch {
              // Socket already closing.
            }
          }
        },
      };
    },
    close: end,
  };
}
