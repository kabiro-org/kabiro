const cachedOriginByKey = new Map<string, Promise<string | undefined>>();

export async function authorizedKabiroOrigin(
  href: string,
  referrer: string,
  fetcher?: (input: URL, init?: RequestInit) => Promise<Response>,
): Promise<string | undefined> {
  const location = new URL(href);
  if (!location.pathname.startsWith("/editor/"))
    return referrer ? new URL(referrer).origin : undefined;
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
    const origin = new URL(value.kabiroOrigin);
    if (!["http:", "https:"].includes(origin.protocol) || origin.origin !== value.kabiroOrigin)
      throw new Error("Editor origin is invalid");
    return origin.origin;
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
