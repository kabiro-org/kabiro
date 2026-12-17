/** Shared pending-RPC tracker with per-entry timeout and bulk failure cleanup. */
export type PendingRpcEntry<T, Meta = undefined> = {
  meta: Meta;
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
};

export function createPendingRpcMap<T, Meta = undefined>() {
  const entries = new Map<string, PendingRpcEntry<T, Meta>>();

  const remove = (id: string, expected?: PendingRpcEntry<T, Meta>) => {
    const entry = entries.get(id);
    if (!entry || (expected && entry !== expected)) return undefined;
    entries.delete(id);
    clearTimeout(entry.timer);
    return entry;
  };

  return {
    has: (id: string) => entries.has(id),
    get: (id: string) => entries.get(id),
    values: () => entries.values(),
    add(id: string, meta: Meta, timeoutMS: number, timeoutMessage: string) {
      if (entries.has(id)) throw new Error("Duplicate pending RPC id");
      const { promise, resolve, reject } = Promise.withResolvers<T>();
      const entry: PendingRpcEntry<T, Meta> = {
        meta,
        promise,
        resolve,
        reject,
        timer: setTimeout(() => {
          if (remove(id, entry)) reject(new Error(timeoutMessage));
        }, timeoutMS),
      };
      entries.set(id, entry);
      return entry;
    },
    take(id: string, match?: (entry: PendingRpcEntry<T, Meta>) => boolean) {
      const entry = entries.get(id);
      if (!entry || (match && !match(entry))) return undefined;
      entries.delete(id);
      clearTimeout(entry.timer);
      return entry;
    },
    cancel(id: string, error: Error, expected?: PendingRpcEntry<T, Meta>) {
      remove(id, expected)?.reject(error);
    },
    failAll(error: Error, match?: (entry: PendingRpcEntry<T, Meta>) => boolean) {
      for (const [id, entry] of entries) {
        if (match && !match(entry)) continue;
        entries.delete(id);
        clearTimeout(entry.timer);
        entry.reject(error);
      }
    },
  };
}

export function decodeStrictBase64(
  encoded: string | undefined,
  maxBytes: number,
  errorMessage: string,
): Buffer<ArrayBuffer> {
  const raw = encoded ?? "";
  if (!raw) return Buffer.alloc(0);
  if (raw.length > Math.ceil(maxBytes / 3) * 4 + 4) throw new Error(errorMessage);
  const data = Buffer.from(raw, "base64");
  if (data.byteLength > maxBytes) throw new Error(errorMessage);
  return data;
}

export function validateLocalAppPath(path: string | undefined, errorMessage: string): URL {
  if (
    !path?.startsWith("/") ||
    path.startsWith("//") ||
    path.length > 16 << 10 ||
    /[\r\n\0\\]/.test(path)
  )
    throw new Error(errorMessage);
  const target = new URL(path, "http://browser.internal");
  if (target.origin !== "http://browser.internal" || target.hash) throw new Error(errorMessage);
  return target;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

function encodeBinaryFrame(
  prefix: readonly number[],
  id: string,
  payload: Uint8Array,
  errMsg: string,
) {
  const idBytes = enc.encode(id);
  if (!idBytes.byteLength || idBytes.byteLength > 255) throw new Error(errMsg);
  const head = prefix.length + 1;
  const out = new Uint8Array(head + idBytes.byteLength + payload.byteLength);
  out.set([...prefix, idBytes.byteLength]);
  out.set(idBytes, head);
  out.set(payload, head + idBytes.byteLength);
  return out;
}

export const encodeBinaryStreamFrame = (
  opcode: number,
  id: string,
  payload: Uint8Array,
  errMsg = "Invalid binary stream ID",
) => encodeBinaryFrame([opcode], id, payload, errMsg);

export const encodeBinarySocketFrame = (
  opcode: number,
  id: string,
  messageType: 1 | 2,
  payload: Uint8Array,
  errMsg = "Invalid binary stream ID",
) => encodeBinaryFrame([opcode, messageType === 2 ? 1 : 0], id, payload, errMsg);

function decodeIdPayload(raw: Uint8Array, lenIndex: number) {
  const n = raw[lenIndex] ?? 0;
  const start = lenIndex + 1;
  return n > 0 && start + n <= raw.byteLength
    ? { id: dec.decode(raw.subarray(start, start + n)), payload: raw.subarray(start + n) }
    : null;
}

export const decodeBinaryStreamFrame = (raw: Uint8Array, opcode: number) =>
  raw.byteLength >= 2 && raw[0] === opcode ? decodeIdPayload(raw, 1) : null;

export function decodeBinarySocketFrame(
  raw: Uint8Array,
  opcode: number,
): { id: string; messageType: 1 | 2; payload: Uint8Array } | null {
  const flags = raw[1];
  if (raw.byteLength < 3 || raw[0] !== opcode || (flags !== 0 && flags !== 1)) return null;
  const decoded = decodeIdPayload(raw, 2);
  return decoded ? { ...decoded, messageType: flags === 1 ? 2 : 1 } : null;
}
