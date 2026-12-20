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

export interface ProtectBranchInput {
  readonly repository: ForgeRepository;
  readonly branch: string;
  readonly writers?: readonly string[] | undefined;
  readonly merger?: string | undefined;
  readonly protectedFiles?: string | undefined;
}

export async function protectBranch(transport: ForgeTransport, input: ProtectBranchInput) {
  const base = `${repositoryPath(input.repository)}/branch_protections`;
  const endpoint = `${base}/${segment(input.branch)}`;
  const existing = await nullOnNotFound(() => transport.json(endpoint, { method: "GET" }));
  const writers = input.writers ?? [];
  return transport.jsonBody(
    existing === null ? base : endpoint,
    existing === null ? "POST" : "PATCH",
    {
      rule_name: input.branch,
      enable_push: writers.length > 0,
      enable_push_whitelist: writers.length > 0,
      push_whitelist_usernames: [...writers].sort(),
      push_whitelist_teams: [],
      push_whitelist_deploy_keys: false,
      ...(input.merger !== undefined
        ? {
            enable_merge_whitelist: true,
            merge_whitelist_usernames: [input.merger],
            merge_whitelist_teams: [],
            apply_to_admins: true,
          }
        : {}),
      ...(input.protectedFiles !== undefined
        ? { protected_file_patterns: input.protectedFiles }
        : {}),
    },
  );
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

export async function readBoundedResponseBytes(
  response: Response,
  maxBytes: number,
  label: string,
  options?: { readonly allowEmpty?: boolean },
): Promise<Buffer> {
  const reader = response.body?.getReader();
  if (!reader) {
    if (options?.allowEmpty) return Buffer.alloc(0);
    throw new Error(`${label} is unavailable`);
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      size += next.value.byteLength;
      if (size > maxBytes) throw new Error(`${label} exceeds its bound`);
      chunks.push(next.value);
    }
    return Buffer.concat(chunks, size);
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export async function boundedJson(
  response: Response,
  maxBytes: number,
  label: string,
  options?: { readonly allowEmpty?: boolean },
): Promise<unknown> {
  return JSON.parse(
    (await readBoundedResponseBytes(response, maxBytes, label, options)).toString("utf8"),
  );
}

const ETAG_MAX_ENTRIES = 256;
const ETAG_MAX_ITEM_BYTES = 128 * 1024;
const ETAG_MAX_TOTAL_BYTES = 4 * 1024 * 1024;

export function createForgeTransport(options: ForgeClientOptions): ForgeTransport {
  const request = options.fetch ?? fetch;
  const baseURL = new URL(options.apiURL.endsWith("/") ? options.apiURL : `${options.apiURL}/`);
  const etagCache = new Map<string, { etag: string; value: unknown; weight: number }>();
  let etagTotalBytes = 0;

  function clearEtagCache() {
    etagCache.clear();
    etagTotalBytes = 0;
  }

  function deleteEtag(path: string) {
    const prev = etagCache.get(path);
    if (!prev) return;
    etagTotalBytes -= prev.weight;
    etagCache.delete(path);
  }

  async function send(path: string, init: RequestInit = {}) {
    const method = (init.method ?? "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") clearEtagCache();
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

  async function throwHttpError(result: Response): Promise<never> {
    const base = options.formatError?.(result.status);
    let detail = "";
    if (!base) {
      try {
        const parsed = JSON.parse(await result.text()) as { message?: unknown };
        if (typeof parsed.message === "string") detail = parsed.message.trim();
      } catch {}
    } else {
      await result.text().catch(() => "");
    }
    throw new ForgeHttpError(
      result.status,
      detail ? `Forge request failed with HTTP ${result.status}: ${detail}` : base,
    );
  }

  async function response(path: string, init: RequestInit = {}) {
    const result = await send(path, init);
    if (result.ok) return result;
    return throwHttpError(result);
  }

  function storeEtag(path: string, etag: string | null, value: unknown, weight: number) {
    deleteEtag(path);
    if (!etag || weight > ETAG_MAX_ITEM_BYTES) return;
    while (
      etagCache.size >= ETAG_MAX_ENTRIES ||
      (etagCache.size > 0 && etagTotalBytes + weight > ETAG_MAX_TOTAL_BYTES)
    ) {
      const oldest = etagCache.keys().next().value;
      if (oldest === undefined) break;
      deleteEtag(oldest);
    }
    etagCache.set(path, { etag, value: structuredClone(value), weight });
    etagTotalBytes += weight;
  }

  async function parseJsonWithWeight<T>(res: Response): Promise<{ parsed: T; weight: number }> {
    const text = await res.text();
    return { parsed: JSON.parse(text) as T, weight: Buffer.byteLength(text) };
  }

  async function conditionalJson<T>(
    path: string,
    init: RequestInit,
    cached: { etag: string; value: unknown; weight: number },
  ): Promise<T> {
    const headers = new Headers(init.headers);
    headers.set("if-none-match", cached.etag);
    const conditional = await send(path, { ...init, headers });
    if (conditional.status === 304) {
      const freshEtag = conditional.headers.get("etag") ?? cached.etag;
      etagCache.delete(path);
      etagCache.set(path, { ...cached, etag: freshEtag });
      return structuredClone(cached.value) as T;
    }
    if (!conditional.ok) {
      deleteEtag(path);
      return throwHttpError(conditional);
    }
    const { parsed, weight } = await parseJsonWithWeight<T>(conditional);
    storeEtag(path, conditional.headers.get("etag"), parsed, weight);
    return parsed;
  }

  async function json<T = unknown>(path: string, init: RequestInit = {}): Promise<T> {
    const method = (init.method ?? "GET").toUpperCase();
    const cached = method === "GET" ? etagCache.get(path) : undefined;
    if (cached) return conditionalJson<T>(path, init, cached);
    const res = await response(path, init);
    const { parsed, weight } = await parseJsonWithWeight<T>(res);
    if (method === "GET") storeEtag(path, res.headers.get("etag"), parsed, weight);
    return parsed;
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
    json,
    jsonBody: async <T = unknown>(
      path: string,
      method: string,
      payload: unknown,
      init: RequestInit = {},
    ) => (await sendBody(path, method, payload, init)).json() as Promise<T>,
    deleteOptional: async (path: string) => {
      await nullOnNotFound(() => response(path, { method: "DELETE" }));
    },
  };
}
