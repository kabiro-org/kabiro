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

export const isTransientForgeError = (error: unknown) =>
  error instanceof DOMException ||
  (error instanceof ForgeHttpError &&
    (error.status === 0 || error.status === 408 || error.status === 429 || error.status >= 500));

export const RESTRICTED_ACCOUNT_PATCH = {
  admin: false,
  restricted: true,
  allow_create_organization: false,
  allow_git_hook: false,
  allow_import_local: false,
  max_repo_creation: 0,
  visibility: "private",
} as const;

export function segment(value: string) {
  if (!value || value === "." || value === ".." || value.includes("\\"))
    throw new TypeError("Forge path segment is invalid");
  return encodeURIComponent(value);
}

export const repositoryPath = (repo: ForgeRepository) =>
  `repos/${segment(repo.owner)}/${segment(repo.name)}`;
export const actionsPath = (repo: ForgeRepository) => `${repositoryPath(repo)}/actions`;
export const encodeRepoFilePath = (path: string) =>
  path.split("/").filter(Boolean).map(segment).join("/");
export const hasInvalidRelativePath = (path: string) =>
  path.split("/").some((part) => !part || part === "." || part === "..") || path.includes("\\");
export const basicAuth = (user: string, secret: string) =>
  `Basic ${Buffer.from(`${user}:${secret}`).toString("base64")}`;
export const excerptBytes = (text: string, bytes: number) =>
  Buffer.from(text).subarray(0, bytes).toString("utf8");

async function onNotFound<T, F>(fn: () => Promise<T>, fallback: () => F): Promise<T | F> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof ForgeHttpError && error.status === 404) return fallback();
    throw error;
  }
}

export const nullOnNotFound = <T>(fn: () => Promise<T>): Promise<T | null> =>
  onNotFound(fn, () => null);
export const requireFound = <T>(fn: () => Promise<T>, message: string): Promise<T> =>
  onNotFound(fn, () => {
    throw new Error(message);
  });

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

export async function ensureIdempotent<T>(options: {
  find: () => Promise<T | null>;
  matches: (value: T) => boolean;
  create: () => Promise<T>;
  conflictMessage: (value: T, recovered: boolean) => string;
}): Promise<T> {
  const verify = (value: T, recovered: boolean) => {
    if (options.matches(value)) return value;
    throw new ForgeConflictError(options.conflictMessage(value, recovered));
  };
  const existing = await options.find();
  if (existing) return verify(existing, false);
  try {
    return await options.create();
  } catch (error) {
    if (error instanceof ForgeHttpError && (error.status === 409 || error.status === 422)) {
      const recovered = await options.find();
      if (recovered) return verify(recovered, true);
    }
    throw error;
  }
}

export async function collectPages<T>(options: {
  maxPages?: number;
  pageSize?: number;
  fetchPage: (page: number) => Promise<readonly T[]>;
  overflowMessage: string;
}): Promise<T[]> {
  const [maxPages, pageSize] = [options.maxPages ?? 100, options.pageSize ?? 50];
  const items: T[] = [];
  for (let page = 1; page <= maxPages; page++) {
    const batch = await options.fetchPage(page);
    items.push(...batch);
    if (batch.length < pageSize) return items;
  }
  throw new Error(options.overflowMessage);
}

export interface ForgeClientOptions {
  readonly apiURL: string;
  readonly token: string;
  readonly fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  readonly timeoutMs?: number;
  readonly formatError?: (status: number) => string;
}

export interface ForgeTransport {
  send(path: string, init?: RequestInit): Promise<Response>;
  response(path: string, init?: RequestInit): Promise<Response>;
  sendBody(path: string, method: string, payload?: unknown, init?: RequestInit): Promise<Response>;
  json<T = unknown>(path: string, init?: RequestInit): Promise<T>;
  jsonBody<T = unknown>(
    path: string,
    method: string,
    payload: unknown,
    init?: RequestInit,
  ): Promise<T>;
  deleteOptional(path: string): Promise<void>;
}

export function createForgeTransport(options: ForgeClientOptions): ForgeTransport {
  const request = options.fetch ?? fetch;
  const baseURL = new URL(options.apiURL.endsWith("/") ? options.apiURL : `${options.apiURL}/`);

  async function send(path: string, init: RequestInit = {}) {
    const headers = new Headers(init.headers);
    if (!headers.has("accept")) headers.set("accept", "application/json");
    headers.set("authorization", `Bearer ${options.token}`);
    if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
    try {
      return await request(new URL(path, baseURL), {
        ...init,
        redirect: "error",
        signal: init.signal ?? AbortSignal.timeout(options.timeoutMs ?? 10_000),
        headers,
      });
    } catch (cause) {
      if (cause instanceof TypeError)
        throw new ForgeHttpError(0, "Forge request reply is unavailable", { cause });
      throw cause;
    }
  }

  async function response(path: string, init: RequestInit = {}) {
    const res = await send(path, init);
    if (res.ok) return res;
    const base = options.formatError?.(res.status);
    let detail = "";
    if (!base) {
      try {
        const parsed = JSON.parse(await res.text()) as { message?: unknown };
        if (typeof parsed.message === "string") detail = parsed.message.trim();
      } catch {}
    } else {
      await res.text().catch(() => "");
    }
    throw new ForgeHttpError(
      res.status,
      detail ? `Forge request failed with HTTP ${res.status}: ${detail}` : base,
    );
  }

  const sendBody = (path: string, method: string, payload?: unknown, init: RequestInit = {}) =>
    response(path, {
      ...init,
      method,
      ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
    });

  return {
    send,
    response,
    sendBody,
    json: async <T = unknown>(path: string, init?: RequestInit) =>
      (await response(path, init)).json() as Promise<T>,
    jsonBody: async <T = unknown>(
      path: string,
      method: string,
      payload: unknown,
      init?: RequestInit,
    ) => (await sendBody(path, method, payload, init)).json() as Promise<T>,
    deleteOptional: async (path: string) => {
      await nullOnNotFound(() => response(path, { method: "DELETE" }));
    },
  };
}
