import { z } from "zod";
import type { ForgeRepository } from "./contracts";

export const VERIFICATION_WORKFLOW_PATH = ".forgejo/workflows/kabiro-verification.yml";

export class ForgeConflictError extends Error {
  override readonly name = "ForgeConflictError";
}
export class ForgeAmbiguousWriteError extends Error {
  override readonly name = "ForgeAmbiguousWriteError";
}
export class ForgeHttpError extends Error {
  constructor(readonly status: number) {
    super(`Forge request failed with HTTP ${status}`);
  }
}
class ForgeTransportError extends Error {}

export const sha = z.string().regex(/^[0-9a-f]{40}$|^[0-9a-f]{64}$/);
export const posInt = z.int().positive();
export const nonNegInt = z.int().nonnegative();
export const nonEmpty = z.string().min(1);
export const ownerLoginSchema = z.looseObject({ login: nonEmpty });
export const permissionSchema = z.looseObject({ permission: z.string() });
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

export function repositoryPath(repository: ForgeRepository) {
  return `repos/${segment(repository.owner)}/${segment(repository.name)}`;
}

export function encodeRepoFilePath(path: string) {
  return path.split("/").filter(Boolean).map(segment).join("/");
}

export function hasInvalidRelativePath(path: string) {
  return (
    path.split("/").some((part) => !part || part === "." || part === "..") || path.includes("\\")
  );
}

export const basicAuth = (user: string, secret: string) =>
  `Basic ${Buffer.from(`${user}:${secret}`).toString("base64")}`;

export const excerptBytes = (text: string, bytes: number) =>
  Buffer.from(text).subarray(0, bytes).toString("utf8");

export const isNotFound = (error: unknown) =>
  error instanceof ForgeHttpError && error.status === 404;

export const isAmbiguousError = (error: unknown) =>
  error instanceof ForgeTransportError ||
  error instanceof DOMException ||
  (error instanceof ForgeHttpError &&
    (error.status === 408 || error.status === 429 || error.status >= 500));

export async function nullOnNotFound<T>(fn: () => Promise<T>): Promise<T | null> {
  try {
    return await fn();
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}

export async function readAfterWrite<T>(
  error: unknown,
  read: () => Promise<T>,
  message: string,
): Promise<T> {
  try {
    return await read();
  } catch (cause) {
    if (isAmbiguousError(error)) throw new ForgeAmbiguousWriteError(message, { cause });
    throw cause;
  }
}

export async function recoverIdempotentCreate<T>(
  error: unknown,
  options: {
    read: () => Promise<T | null>;
    matches: (value: T) => boolean;
    unknownMessage: string;
    conflictMessage: (value: T) => string;
  },
): Promise<T> {
  const conflictOrUnprocessable =
    error instanceof ForgeHttpError && (error.status === 409 || error.status === 422);
  if (!conflictOrUnprocessable && !isAmbiguousError(error)) throw error;
  const recovered = await readAfterWrite(error, options.read, options.unknownMessage);
  if (recovered) {
    if (options.matches(recovered)) return recovered;
    throw new ForgeConflictError(options.conflictMessage(recovered));
  }
  if (isAmbiguousError(error)) throw new ForgeAmbiguousWriteError(options.unknownMessage);
  throw error;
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
}

export interface ForgeTransport {
  send(path: string, init?: RequestInit): Promise<Response>;
  response(path: string, init?: RequestInit): Promise<Response>;
  json(path: string, init?: RequestInit): Promise<unknown>;
  jsonBody(path: string, method: string, payload: unknown, init?: RequestInit): Promise<unknown>;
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

export function createAllow404Request(
  transport: Pick<ForgeTransport, "send">,
  formatError: (status: number) => string,
) {
  return async function request(
    path: string,
    method = "GET",
    body?: unknown,
    authorization?: string,
  ) {
    const response = await transport.send(path, {
      method,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      ...(authorization ? { headers: { authorization } } : {}),
    });
    if (!response.ok && response.status !== 404) {
      await response.body?.cancel().catch(() => {});
      throw new Error(formatError(response.status));
    }
    return response;
  };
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
        throw new ForgeTransportError("Forge request reply is unavailable", { cause });
      throw cause;
    }
  }

  async function response(path: string, init: RequestInit = {}) {
    const result = await send(path, init);
    if (!result.ok) {
      await result.body?.cancel().catch(() => {});
      throw new ForgeHttpError(result.status);
    }
    return result;
  }

  const json = async (path: string, init: RequestInit = {}) =>
    (await response(path, init)).json() as Promise<unknown>;

  const jsonBody = (path: string, method: string, payload: unknown, init: RequestInit = {}) =>
    json(path, { ...init, method, body: JSON.stringify(payload) });

  const parse = async <T>(path: string, schema: z.ZodType<T>, init?: RequestInit) =>
    schema.parse(await json(path, init));

  const parseBody = async <T>(
    path: string,
    method: string,
    payload: unknown,
    schema: z.ZodType<T>,
    init?: RequestInit,
  ) => schema.parse(await jsonBody(path, method, payload, init));

  async function deleteOptional(path: string) {
    await nullOnNotFound(() => response(path, { method: "DELETE" }));
  }

  return { send, response, json, jsonBody, parse, parseBody, deleteOptional };
}
