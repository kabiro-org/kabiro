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
    // Grant redemption intentionally suppresses referrers. The authenticated edge owns this origin.
    const response = await fetchImpl(new URL("__kabiro/context", new URL("./", location)), {
      credentials: "same-origin",
      cache: "no-store",
    });
    if (!response.ok) throw new Error("Editor context is unavailable");
    const value: unknown = await response.json();
    if (
      typeof value !== "object" ||
      value === null ||
      !("kabiroOrigin" in value) ||
      typeof value.kabiroOrigin !== "string"
    )
      throw new Error("Editor context is invalid");
    return parseKabiroOrigin(value.kabiroOrigin);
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

export function listenKabiroParentMessages(
  onMessage: (data: unknown, origin: string) => void,
  options?: { readonly bufferEarly?: boolean },
): () => void {
  let kabiroOrigin: string | undefined;
  let pending: Array<{ origin: string; data: unknown }> = [];
  let disposed = false;

  try {
    if (window.location.pathname.startsWith("/editor/")) kabiroOrigin = readMetaKabiroOrigin();
  } catch {}

  if (!kabiroOrigin) {
    void authorizedKabiroOrigin(window.location.href, document.referrer)
      .then((origin) => {
        if (disposed || !origin) return;
        kabiroOrigin = origin;
        const queued = pending;
        pending = [];
        for (const item of queued) {
          if (item.origin === origin) onMessage(item.data, origin);
        }
      })
      .catch(() => {
        pending = [];
      });
  }

  const listener = (event: MessageEvent<unknown>) => {
    if (window.parent === window || event.source !== window.parent) return;
    if (!kabiroOrigin) {
      if (options?.bufferEarly) {
        if (pending.length >= 16) pending.shift();
        pending.push({ origin: event.origin, data: event.data });
      }
      return;
    }
    if (event.origin !== kabiroOrigin) return;
    onMessage(event.data, kabiroOrigin);
  };

  window.addEventListener("message", listener);
  return () => {
    disposed = true;
    pending = [];
    window.removeEventListener("message", listener);
  };
}
