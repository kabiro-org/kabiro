import type { ForgeRepository } from "./contracts";

export const VERIFICATION_WORKFLOW_PATH = ".forgejo/workflows/kabiro-verification.yml";

export class ForgeConflictError extends Error {
  override readonly name = "ForgeConflictError";
}

export class ForgeHttpError extends Error {
  constructor(
    readonly status: number,
    message = `Forge request failed with HTTP ${status}`,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

export const isTransientForgeError = (e: unknown) =>
  e instanceof DOMException ||
  (e instanceof ForgeHttpError &&
    (e.status === 0 || e.status === 408 || e.status === 429 || e.status >= 500));

export function segment(v: string) {
  if (!v || v === "." || v === ".." || v.includes("\\"))
    throw new TypeError("Forge path segment is invalid");
  return encodeURIComponent(v);
}

export const repositoryPath = (r: ForgeRepository, sub = "") =>
  `repos/${segment(r.owner)}/${segment(r.name)}${sub}`;
export const actionsPath = (r: ForgeRepository, sub = "") =>
  `${repositoryPath(r, "/actions")}${sub}`;
export const encodeRepoFilePath = (p: string) =>
  p.split("/").filter(Boolean).map(segment).join("/");
export const hasInvalidRelativePath = (p: string) =>
  p.split("/").some((s) => !s || s === "." || s === "..") || p.includes("\\");
export const excerptBytes = (text: string, bytes: number) =>
  Buffer.from(text).subarray(0, bytes).toString("utf8");

export async function onNotFound<T, F>(fn: () => Promise<T>, fallback: () => F): Promise<T | F> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof ForgeHttpError && e.status === 404) return fallback();
    throw e;
  }
}
export const nullOnNotFound = <T>(fn: () => Promise<T>) => onNotFound(fn, () => null);

export function coalesce<T>(map: Map<string, Promise<T>>, key: string, load: () => Promise<T>) {
  let req = map.get(key);
  if (!req) {
    req = load().finally(() => {
      if (map.get(key) === req) map.delete(key);
    });
    map.set(key, req);
  }
  return req;
}

export async function ensureIdempotent<T>(
  find: () => Promise<T | null>,
  matches: (v: T) => boolean,
  create: () => Promise<T>,
  conflict: (v: T, recovered: boolean) => string,
): Promise<T> {
  const verify = (v: T, recovered: boolean) => {
    if (matches(v)) return v;
    throw new ForgeConflictError(conflict(v, recovered));
  };
  const existing = await find();
  if (existing) return verify(existing, false);
  try {
    return await create();
  } catch (e) {
    if (e instanceof ForgeHttpError && (e.status === 409 || e.status === 422)) {
      const recovered = await find();
      if (recovered) return verify(recovered, true);
    }
    throw e;
  }
}

export async function collectPages<T>(
  fetchPage: (page: number) => Promise<readonly T[]>,
  overflowMessage: string,
  maxPages = 100,
): Promise<T[]> {
  const items: T[] = [];
  for (let page = 1; page <= maxPages; page++) {
    const batch = await fetchPage(page);
    items.push(...batch);
    if (batch.length < 50) return items;
  }
  throw new Error(overflowMessage);
}

export interface ForgeClientOptions {
  readonly apiURL: string;
  readonly token: string;
  readonly fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  readonly timeoutMs?: number;
  readonly formatError?: (status: number) => string;
}

export type ForgeRequestInit = Omit<RequestInit, "body"> & { body?: unknown };

export function createForgeTransport(options: ForgeClientOptions) {
  const request = options.fetch ?? fetch;
  const baseURL = new URL(options.apiURL.endsWith("/") ? options.apiURL : `${options.apiURL}/`);

  async function send(path: string, init: ForgeRequestInit = {}) {
    const { body: rawBody, ...rest } = init;
    const headers = new Headers(rest.headers);
    if (!headers.has("accept")) headers.set("accept", "application/json");
    if (!headers.has("authorization")) headers.set("authorization", `Bearer ${options.token}`);
    const body = rawBody === undefined ? undefined : JSON.stringify(rawBody);
    if (body !== undefined && !headers.has("content-type"))
      headers.set("content-type", "application/json");
    try {
      return await request(new URL(path, baseURL), {
        ...rest,
        ...(body !== undefined ? { body } : {}),
        redirect: "error",
        signal: rest.signal ?? AbortSignal.timeout(options.timeoutMs ?? 10_000),
        headers,
      });
    } catch (cause) {
      if (cause instanceof TypeError)
        throw new ForgeHttpError(0, "Forge request reply is unavailable", { cause });
      throw cause;
    }
  }

  async function response(path: string, init?: ForgeRequestInit) {
    const res = await send(path, init);
    if (res.ok) return res;
    const base = options.formatError?.(res.status);
    let detail = "";
    if (!base) {
      try {
        const parsed = JSON.parse(await res.text()) as { message?: unknown };
        if (typeof parsed.message === "string") detail = parsed.message.trim();
      } catch {}
    } else await res.text().catch(() => "");
    throw new ForgeHttpError(
      res.status,
      detail ? `Forge request failed with HTTP ${res.status}: ${detail}` : base,
    );
  }

  return {
    send,
    response,
    json: async <T = unknown>(path: string, init?: ForgeRequestInit) =>
      (await response(path, init)).json() as Promise<T>,
    del: async (path: string, init?: ForgeRequestInit) =>
      void (await nullOnNotFound(() => response(path, { ...init, method: "DELETE" }))),
  };
}

export type ForgeTransport = ReturnType<typeof createForgeTransport>;
