type ServerFunctionsSend = (address: string, init: RequestInit) => Response | Promise<Response>;

const readIDs = new Set<string>();

export function registerSharedReads(...reads: unknown[]) {
  for (const read of reads) {
    const id = (read as { serverFnMeta?: { id?: unknown } } | undefined)?.serverFnMeta?.id;
    if (typeof id === "string" && id) readIDs.add(id);
  }
}

export function addressFunctionID(address: string) {
  const path = address.split(/[?#]/, 1)[0] ?? "";
  const segment = path.slice(path.lastIndexOf("/") + 1);
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export function createSharedReadTransport(options: {
  isRead(id: string): boolean;
  send?: ServerFunctionsSend;
}) {
  const inflight = new Map<string, Promise<Response>>();
  const invalidate = () => inflight.clear();
  const send: ServerFunctionsSend = (address, init) =>
    options.send ? options.send(address, init) : fetch(address, init);

  const transport: ServerFunctionsSend = (address, init) => {
    if (!options.isRead(addressFunctionID(address))) {
      invalidate();
      const sent = Promise.resolve(send(address, init));
      sent.then(invalidate, invalidate);
      return sent;
    }
    if (typeof init.body !== "string" || (init.method ?? "POST").toUpperCase() !== "POST")
      return send(address, init);
    const { signal, ...rest } = init;
    if (signal?.aborted) return Promise.reject(signal.reason);
    const key = `${address}\n${init.body}`;
    let pending = inflight.get(key);
    if (!pending) {
      const created = Promise.resolve(send(address, rest)).finally(() => {
        if (inflight.get(key) === created) inflight.delete(key);
      });
      inflight.set(key, created);
      pending = created;
    }
    const result = pending.then((response) => response.clone());
    if (!signal) return result;
    return new Promise<Response>((resolve, reject) => {
      const onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
      result.then(
        (response) => {
          signal.removeEventListener("abort", onAbort);
          resolve(response);
        },
        (error) => {
          signal.removeEventListener("abort", onAbort);
          reject(error);
        },
      );
    });
  };

  return { fetch: transport, invalidate, pending: () => inflight.size };
}

const shared = createSharedReadTransport({ isRead: (id) => readIDs.has(id) });
export const sharedReadFetch = shared.fetch;

let lastCause: unknown;
export function invalidateSharedReads(cause?: unknown) {
  if (cause !== undefined && cause === lastCause) return;
  lastCause = cause;
  shared.invalidate();
}
