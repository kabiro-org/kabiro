import { APIRequestError } from "../../shared/api-client";
import { plainErrorMessage, sessionExpiredMessage } from "../../shared/command-error";
import type { KabiroProcedures } from "./procedures";
import type { ProcedureInput, ProcedureResult } from "./server";

const STALE_DEPLOYMENT_MESSAGE =
  "Kabiro was updated. Reload before continuing. An unconfirmed command is not repeated.";

function httpRpcError(status: number, message = ""): APIRequestError {
  return status === 401
    ? new APIRequestError(401, sessionExpiredMessage)
    : new APIRequestError(status, plainErrorMessage(message));
}

function normalizeServerError(cause: unknown): unknown {
  if (cause instanceof APIRequestError) return cause;
  if (cause instanceof Error && plainErrorMessage(cause.message) !== cause.message)
    return new APIRequestError(503, plainErrorMessage(cause.message));
  return cause;
}

type NdjsonFrame = { d?: unknown; e?: { status: number; message: string } };

function emitNdjsonLine(line: string, controller: ReadableStreamDefaultController<unknown>) {
  const trimmed = line.trim();
  if (!trimmed) return;
  const frame = JSON.parse(trimmed) as NdjsonFrame;
  if (frame.e) throw httpRpcError(frame.e.status, frame.e.message);
  controller.enqueue(frame.d);
}

async function pumpNdjson(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  controller: ReadableStreamDefaultController<unknown>,
  isClosed: () => boolean,
) {
  const decoder = new TextDecoder();
  let buffer = "";
  while (!isClosed()) {
    const { done, value } = await reader.read();
    if (done || isClosed()) break;
    buffer += decoder.decode(value, { stream: true });
    for (let nl = buffer.indexOf("\n"); nl >= 0; nl = buffer.indexOf("\n")) {
      emitNdjsonLine(buffer.slice(0, nl), controller);
      buffer = buffer.slice(nl + 1);
    }
  }
  if (!isClosed()) {
    emitNdjsonLine(buffer + decoder.decode(), controller);
    controller.close();
  }
}

function decodeNdjsonStream(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): ReadableStream<unknown> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    void reader?.cancel().catch(() => {});
  };
  return new ReadableStream<unknown>({
    async start(controller) {
      const onAbort = () => {
        close();
        try {
          controller.error(signal?.reason ?? new DOMException("Aborted", "AbortError"));
        } catch {}
      };
      if (signal?.aborted) return onAbort();
      reader = body.getReader();
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        await pumpNdjson(reader, controller, () => closed || Boolean(signal?.aborted));
      } catch (cause) {
        if (!closed) {
          try {
            controller.error(normalizeServerError(cause));
          } catch {}
        }
      } finally {
        signal?.removeEventListener("abort", onAbort);
        close();
        reader.releaseLock();
      }
    },
    cancel: close,
  });
}

async function invokeRpc(name: string, input?: unknown, signal?: AbortSignal): Promise<unknown> {
  let response: Response;
  try {
    const hasData = input !== undefined;
    response = await fetch(`/_rpc/${encodeURIComponent(name)}`, {
      method: "POST",
      credentials: "same-origin",
      ...(hasData
        ? { headers: { "content-type": "application/json" }, body: JSON.stringify(input) }
        : {}),
      ...(signal ? { signal } : {}),
    });
  } catch (cause) {
    throw normalizeServerError(cause);
  }
  if (response.headers.get("x-rpc-unknown") === "true")
    throw new APIRequestError(409, STALE_DEPLOYMENT_MESSAGE);
  if (!response.ok) {
    const body = (await response.json().catch(() => undefined)) as { error?: string } | undefined;
    throw httpRpcError(response.status, body?.error ?? "");
  }
  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("application/x-ndjson")) {
    if (!response.body) return new ReadableStream({ start: (c) => c.close() });
    return decodeNdjsonStream(response.body, signal);
  }
  if (!contentType.includes("application/json"))
    throw new APIRequestError(502, "Kabiro received an unexpected response. Try again.");
  let payload: unknown;
  try {
    payload = await response.json();
  } catch (cause) {
    throw normalizeServerError(cause);
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload))
    throw new APIRequestError(502, "Kabiro received an unexpected response. Try again.");
  return (payload as { result?: unknown }).result;
}

type RpcCallArgs<TIn> = undefined extends TIn
  ? [input?: TIn, signal?: AbortSignal]
  : [input: TIn, signal?: AbortSignal];

type KabiroRpcClient = {
  readonly [K in keyof KabiroProcedures]: (
    ...args: RpcCallArgs<ProcedureInput<KabiroProcedures[K]>>
  ) => Promise<ProcedureResult<KabiroProcedures[K]>>;
};

export const rpc: KabiroRpcClient = new Proxy({} as KabiroRpcClient, {
  get(_target, prop) {
    if (typeof prop !== "string") return undefined;
    return (input?: unknown, signal?: AbortSignal) => invokeRpc(prop, input, signal);
  },
});
