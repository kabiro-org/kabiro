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

export function branchProtectionPath(repository: ForgeRepository, branch?: string) {
  const base = `${repositoryPath(repository)}/branch_protections`;
  return branch === undefined ? base : `${base}/${segment(branch)}`;
}

export const splitProtectedPatterns = (patterns: string | undefined) =>
  (patterns ?? "").split(";").filter(Boolean);

export async function ensureBranchProtection<T>(options: {
  repository: ForgeRepository;
  branch: string;
  read: (endpoint: string) => Promise<unknown | null>;
  write: (method: "POST" | "PATCH", path: string) => Promise<unknown>;
  updateExisting: boolean;
  verifyReadback?: boolean;
  confirm: (value: unknown) => T;
  ambiguousMessage?: string;
}): Promise<T> {
  const collection = branchProtectionPath(options.repository);
  const endpoint = branchProtectionPath(options.repository, options.branch);
  const existing = await options.read(endpoint);
  if (existing !== null && !options.updateExisting) return options.confirm(existing);

  const method = existing === null ? "POST" : "PATCH";
  const target = existing === null ? collection : endpoint;
  let written: unknown;
  let writeError: unknown;
  try {
    written = await options.write(method, target);
  } catch (error) {
    writeError = error;
  }
  if (writeError === undefined) {
    return options.confirm(options.verifyReadback ? await options.read(endpoint) : written);
  }
  if (options.verifyReadback) {
    const observed = await options.read(endpoint);
    if (observed === null) throw writeError;
    return options.confirm(observed);
  }
  try {
    const observed = await options.read(endpoint);
    if (observed !== null) return options.confirm(observed);
  } catch {
    // Missing, denied or lost readback cannot confirm the intended write.
  }
  if (options.ambiguousMessage && isAmbiguousError(writeError))
    throw new ForgeAmbiguousWriteError(options.ambiguousMessage);
  throw writeError;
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

export function createAllow404Http(
  transport: Pick<ForgeTransport, "send">,
  options: {
    formatError: (status: number) => string;
    overflowMessage: string;
    unavailableMessage: string;
    extractItems?: (data: unknown) => unknown;
  },
) {
  async function allow404(path: string, method = "GET", body?: unknown, authorization?: string) {
    const response = await transport.send(path, {
      method,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      ...(authorization ? { headers: { authorization } } : {}),
    });
    if (!response.ok && response.status !== 404) {
      await response.body?.cancel().catch(() => {});
      throw new Error(options.formatError(response.status));
    }
    return response;
  }

  const reqJson = async <T>(
    path: string,
    schema: z.ZodType<T>,
    method = "GET",
    body?: unknown,
    authorization?: string,
  ) => schema.parse(await (await allow404(path, method, body, authorization)).json());

  const pages = (path: string, authorization?: string) =>
    collectPages({
      overflowMessage: options.overflowMessage,
      async fetchPage(page) {
        const res = await allow404(
          `${path}${path.includes("?") ? "&" : "?"}limit=50&page=${page}`,
          "GET",
          undefined,
          authorization,
        );
        if (!res.ok) throw new Error(options.unavailableMessage);
        const data = await res.json();
        return z.array(z.unknown()).parse(options.extractItems ? options.extractItems(data) : data);
      },
    });

  return { allow404, reqJson, pages };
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
