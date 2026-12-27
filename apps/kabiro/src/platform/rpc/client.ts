import { APIRequestError } from "../../shared/api-client";
import { plainErrorMessage, sessionExpiredMessage } from "../../shared/command-error";
import type { KabiroProcedures } from "./procedures";
import type { ProcedureInput, ProcedureResult } from "./server";

const STALE_DEPLOYMENT_MESSAGE =
  "Kabiro was updated. Reload before continuing. An unconfirmed command is not repeated.";
const UNEXPECTED_RESPONSE = "Kabiro received an unexpected response. Try again.";

const httpRpcError = (status: number, message = "") =>
  new APIRequestError(status, status === 401 ? sessionExpiredMessage : plainErrorMessage(message));

const normalizeError = (cause: unknown) =>
  cause instanceof APIRequestError
    ? cause
    : cause instanceof Error && plainErrorMessage(cause.message) !== cause.message
      ? new APIRequestError(503, plainErrorMessage(cause.message))
      : cause;

function decodeNdjsonStream(body: ReadableStream<Uint8Array>, signal?: AbortSignal) {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    void reader?.cancel().catch(() => {});
  };
  const emit = (line: string, ctrl: ReadableStreamDefaultController<unknown>) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const frame = JSON.parse(trimmed) as { d?: unknown; e?: { status: number; message: string } };
    if (frame.e) throw httpRpcError(frame.e.status, frame.e.message);
    ctrl.enqueue(frame.d);
  };
  return new ReadableStream<unknown>({
    async start(ctrl) {
      const onAbort = () => {
        close();
        try {
          ctrl.error(signal?.reason ?? new DOMException("Aborted", "AbortError"));
        } catch {}
      };
      if (signal?.aborted) return onAbort();
      reader = body.getReader();
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        const decoder = new TextDecoder();
        let buffer = "";
        while (!closed && !signal?.aborted) {
          const { done, value } = await reader.read();
          if (done || closed || signal?.aborted) break;
          buffer += decoder.decode(value, { stream: true });
          for (let nl = buffer.indexOf("\n"); nl >= 0; nl = buffer.indexOf("\n")) {
            emit(buffer.slice(0, nl), ctrl);
            buffer = buffer.slice(nl + 1);
          }
        }
        if (!closed && !signal?.aborted) {
          emit(buffer + decoder.decode(), ctrl);
          ctrl.close();
        }
      } catch (cause) {
        if (!closed) {
          try {
            ctrl.error(normalizeError(cause));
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
    response = await fetch(`/_rpc/${encodeURIComponent(name)}`, {
      method: "POST",
      credentials: "same-origin",
      ...(input !== undefined
        ? { headers: { "content-type": "application/json" }, body: JSON.stringify(input) }
        : {}),
      ...(signal ? { signal } : {}),
    });
  } catch (cause) {
    throw normalizeError(cause);
  }
  if (response.headers.get("x-rpc-unknown") === "true")
    throw new APIRequestError(409, STALE_DEPLOYMENT_MESSAGE);
  if (!response.ok) {
    const body = (await response.json().catch(() => undefined)) as { error?: string } | undefined;
    throw httpRpcError(response.status, body?.error ?? "");
  }
  const ct = response.headers.get("content-type") ?? "";
  if (ct.includes("application/x-ndjson"))
    return response.body
      ? decodeNdjsonStream(response.body, signal)
      : new ReadableStream({ start: (c) => c.close() });
  if (!ct.includes("application/json")) throw new APIRequestError(502, UNEXPECTED_RESPONSE);
  let payload: unknown;
  try {
    payload = await response.json();
  } catch (cause) {
    throw normalizeError(cause);
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload))
    throw new APIRequestError(502, UNEXPECTED_RESPONSE);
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
