import type { z } from "zod";
import { z as zod } from "zod";
import type { ForgeRepository } from "./contracts";

export const VERIFICATION_WORKFLOW_PATH = ".forgejo/workflows/kabiro-verification.yml";

export class ForgeConflictError extends Error {
  override readonly name = "ForgeConflictError";
}
export class ForgeAmbiguousWriteError extends Error {
  override readonly name = "ForgeAmbiguousWriteError";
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

export const sha = zod.string().regex(/^[0-9a-f]{40}$|^[0-9a-f]{64}$/);
export const posInt = zod.int().positive();
export const nonNegInt = zod.int().nonnegative();
export const nonEmpty = zod.string().min(1);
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

export const repositoryPath = (repository: ForgeRepository) =>
  `repos/${segment(repository.owner)}/${segment(repository.name)}`;

export const branchProtectionPath = (repository: ForgeRepository, branch?: string) => {
  const base = `${repositoryPath(repository)}/branch_protections`;
  return branch === undefined ? base : `${base}/${segment(branch)}`;
};

export const splitProtectedPatterns = (patterns: string | undefined) =>
  (patterns ?? "").split(";").filter(Boolean);

export const encodeRepoFilePath = (path: string) =>
  path.split("/").filter(Boolean).map(segment).join("/");

export const hasInvalidRelativePath = (path: string) =>
  path.split("/").some((part) => !part || part === "." || part === "..") || path.includes("\\");

export const basicAuth = (user: string, secret: string) =>
  `Basic ${Buffer.from(`${user}:${secret}`).toString("base64")}`;

export const excerptBytes = (text: string, bytes: number) =>
  Buffer.from(text).subarray(0, bytes).toString("utf8");

export const isNotFound = (error: unknown) =>
  error instanceof ForgeHttpError && error.status === 404;

const isAmbiguousError = (error: unknown) =>
  error instanceof DOMException ||
  (error instanceof ForgeHttpError &&
    (error.status === 0 || error.status === 408 || error.status === 429 || error.status >= 500));

export async function withAmbiguousWrite<T>(
  message: string,
  fn: () => Promise<T>,
  treatConflictAsAmbiguous = false,
): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (
      isAmbiguousError(error) ||
      (treatConflictAsAmbiguous && error instanceof ForgeHttpError && error.status === 409)
    )
      throw new ForgeAmbiguousWriteError(message);
    throw error;
  }
}

export async function ensureIdempotent<T>(options: {
  find: () => Promise<T | null>;
  matches: (value: T) => boolean;
  create: () => Promise<T>;
  conflictMessage: (value: T, recovered: boolean) => string;
  ambiguousMessage: string;
}): Promise<T> {
  const verify = (value: T, recovered: boolean) => {
    if (options.matches(value)) return value;
    throw new ForgeConflictError(options.conflictMessage(value, recovered));
  };
  const existing = await options.find();
  if (existing) return verify(existing, false);
  return withAmbiguousWrite(options.ambiguousMessage, async () => {
    try {
      return await options.create();
    } catch (error) {
      if (error instanceof ForgeHttpError && (error.status === 409 || error.status === 422)) {
        const recovered = await options.find();
        if (recovered) return verify(recovered, true);
      }
      throw error;
    }
  });
}

export async function onNotFound<T, F>(fn: () => Promise<T>, fallback: () => F): Promise<T | F> {
  try {
    return await fn();
  } catch (error) {
    if (isNotFound(error)) return fallback();
    throw error;
  }
}

export const nullOnNotFound = <T>(fn: () => Promise<T>): Promise<T | null> =>
  onNotFound(fn, () => null);

export async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        results[i] = await fn(items[i] as T);
      }
    }),
  );
  return results;
}

export async function collectPages<T>(options: {
  maxPages?: number;
  pageSize?: number;
  fetchPage: (page: number) => Promise<readonly T[]>;
  overflowMessage: string;
}): Promise<T[]> {
  const maxPages = options.maxPages ?? 100;
  const pageSize = options.pageSize ?? 50;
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
  parse<T>(path: string, schema: z.ZodType<T>, init?: RequestInit): Promise<T>;
  parseBody<T>(
    path: string,
    method: string,
    payload: unknown,
    schema: z.ZodType<T>,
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
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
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
  const bytes = await readBoundedResponseBytes(response, maxBytes, label, options);
  return JSON.parse(bytes.toString("utf8")) as unknown;
}

export function createForgeTransport(options: ForgeClientOptions): ForgeTransport {
  const request = options.fetch ?? fetch;
  const baseURL = new URL(options.apiURL.endsWith("/") ? options.apiURL : `${options.apiURL}/`);

  async function send(path: string, init: RequestInit = {}) {
    try {
      return await request(new URL(path, baseURL), {
        ...init,
        redirect: "error",
        signal: init.signal ?? AbortSignal.timeout(options.timeoutMs ?? 10_000),
        headers: {
          accept: "application/json",
          authorization: `Bearer ${options.token}`,
          ...(init.body ? { "content-type": "application/json" } : {}),
          ...init.headers,
        },
      });
    } catch (cause) {
      if (cause instanceof TypeError)
        throw new ForgeHttpError(0, "Forge request reply is unavailable", { cause });
      throw cause;
    }
  }

  async function response(path: string, init: RequestInit = {}) {
    const result = await send(path, init);
    if (!result.ok) {
      await result.body?.cancel().catch(() => {});
      throw new ForgeHttpError(result.status, options.formatError?.(result.status));
    }
    return result;
  }

  const sendBody = (path: string, method: string, payload?: unknown, init: RequestInit = {}) =>
    response(path, {
      ...init,
      method,
      ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
    });

  const json = async <T = unknown>(path: string, init: RequestInit = {}) =>
    (await response(path, init)).json() as Promise<T>;

  const jsonBody = async <T = unknown>(
    path: string,
    method: string,
    payload: unknown,
    init: RequestInit = {},
  ) => (await sendBody(path, method, payload, init)).json() as Promise<T>;

  const parse = async <T>(path: string, schema: z.ZodType<T>, init?: RequestInit) =>
    schema.parse(await json(path, init));

  const parseBody = async <T>(
    path: string,
    method: string,
    payload: unknown,
    schema: z.ZodType<T>,
    init?: RequestInit,
  ) => schema.parse(await jsonBody(path, method, payload, init));

  const deleteOptional = async (path: string) => {
    await nullOnNotFound(() => response(path, { method: "DELETE" }));
  };

  return { send, response, sendBody, json, jsonBody, parse, parseBody, deleteOptional };
}
