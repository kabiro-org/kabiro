import { readFile, stat } from "node:fs/promises";
import type { z } from "zod";
import { CommandError } from "../../shared/command-error";
import { readBoundedJSON } from "../server/http";

export type OpenBaoOptions = {
  address?: string | undefined;
  tokenFile?: string | undefined;
  mount?: string | undefined;
  caFile?: string | undefined;
  fetch?: (request: string | URL | Request, init?: RequestInit) => Promise<Response>;
};

function openBaoEnvironment(): OpenBaoOptions {
  return {
    address: process.env["KABIRO_OPENBAO_URL"],
    tokenFile: process.env["KABIRO_OPENBAO_TOKEN_FILE"],
    mount: process.env["KABIRO_OPENBAO_MOUNT"],
    caFile: process.env["KABIRO_OPENBAO_CA_FILE"],
  };
}

// One concrete KV transport shared by the authorized Kabiro secret consumers.
export function createOpenBaoKV(input: OpenBaoOptions = openBaoEnvironment()) {
  const configured = Boolean(input.address && input.tokenFile);
  const address = input.address ? new URL(input.address) : undefined;
  if (
    address &&
    (address.protocol !== "https:" ||
      address.username ||
      address.password ||
      address.pathname !== "/" ||
      address.search ||
      address.hash)
  )
    throw new Error("OpenBao requires an HTTPS origin without embedded credentials");
  const mount = input.mount ?? "kabiro";
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(mount)) throw new Error("Invalid OpenBao KV mount");
  const unavailable = () =>
    new CommandError(
      "unavailable",
      "The secret store is unavailable. Ask a System Manager to check OpenBao.",
    );
  const STAT_CACHE_TTL_MS = 5_000;
  let cachedToken: { mtimeMs: number; size: number; value: string; checkedAt: number } | null =
    null;
  let cachedTls: { mtimeMs: number; size: number; tls: { ca: string }; checkedAt: number } | null =
    null;
  async function token() {
    if (!input.tokenFile) throw unavailable();
    const now = Date.now();
    if (cachedToken && now - cachedToken.checkedAt < STAT_CACHE_TTL_MS) {
      return cachedToken.value;
    }
    let info: Awaited<ReturnType<typeof stat>>;
    try {
      info = await stat(input.tokenFile);
    } catch {
      cachedToken = null;
      throw unavailable();
    }
    if (cachedToken && cachedToken.mtimeMs === info.mtimeMs && cachedToken.size === info.size) {
      cachedToken.checkedAt = now;
      return cachedToken.value;
    }
    const value = (await readFile(input.tokenFile, "utf8")).trim();
    if (!value || /[\r\n]/.test(value)) {
      cachedToken = null;
      throw unavailable();
    }
    cachedToken = { mtimeMs: info.mtimeMs, size: info.size, value, checkedAt: now };
    return value;
  }
  async function tlsOptions() {
    if (!input.caFile) return undefined;
    const now = Date.now();
    if (cachedTls && now - cachedTls.checkedAt < STAT_CACHE_TTL_MS) {
      return cachedTls.tls;
    }
    let info: Awaited<ReturnType<typeof stat>>;
    try {
      info = await stat(input.caFile);
    } catch {
      cachedTls = null;
      throw unavailable();
    }
    if (cachedTls && cachedTls.mtimeMs === info.mtimeMs && cachedTls.size === info.size) {
      cachedTls.checkedAt = now;
      return cachedTls.tls;
    }
    const tls = { ca: await readFile(input.caFile, "utf8") };
    cachedTls = { mtimeMs: info.mtimeMs, size: info.size, tls, checkedAt: now };
    return tls;
  }
  function expireStatCache() {
    if (cachedToken) cachedToken.checkedAt = 0;
    if (cachedTls) cachedTls.checkedAt = 0;
  }
  async function sendRequest(path: string, method: "GET" | "POST", body?: unknown) {
    const [vaultToken, tls] = await Promise.all([
      token(),
      input.fetch ? Promise.resolve(undefined) : tlsOptions(),
    ]);
    const options = {
      method,
      redirect: "error" as const,
      signal: AbortSignal.timeout(10_000),
      headers: { "X-Vault-Token": vaultToken, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    };
    const url = new URL(path, address);
    return input.fetch
      ? input.fetch(url, options)
      : fetch(url, { ...options, ...(tls ? { tls } : {}) });
  }
  async function request(path: string, method: "GET" | "POST", body?: unknown) {
    if (!configured || !address) throw unavailable();
    try {
      const response = await sendRequest(path, method, body);
      if (method === "GET" && response.status === 404) {
        await response.body?.cancel();
        return undefined;
      }
      if (!response.ok) {
        if (response.status === 401 || response.status === 403) cachedToken = null;
        await response.body?.cancel();
        throw unavailable();
      }
      if (method !== "GET") {
        await response.body?.cancel();
        return undefined;
      }
      const parsed = await readBoundedJSON(response, { maxBytes: 2_097_152 });
      if (!parsed.ok) throw unavailable();
      return parsed.value;
    } catch {
      expireStatCache();
      throw unavailable();
    }
  }
  function path(key: string) {
    if (
      !/^(projects\/[0-9a-f-]{36}\/(development|main-preview)\/[0-9a-f-]{36}|(?:models|mcp|release-access|release-publish)\/[0-9a-f-]{36}\/[0-9a-f-]{36}|identity\/[0-9a-f-]{36})$/.test(
        key,
      )
    )
      throw new Error("Invalid Kabiro secret identity");
    return `/v1/${mount}/data/${key}`;
  }
  return {
    configured,
    async read<T>(key: string, schema: z.ZodType<T>): Promise<T | undefined> {
      const response = await request(path(key), "GET");
      if (response === undefined) return undefined;
      try {
        if (!response || typeof response !== "object" || !("data" in response)) throw unavailable();
        const data = response.data;
        if (!data || typeof data !== "object" || !("data" in data)) throw unavailable();
        return schema.parse(data.data);
      } catch {
        throw unavailable();
      }
    },
    async create<T>(key: string, value: T, schema: z.ZodType<T>) {
      await request(path(key), "POST", { options: { cas: 0 }, data: schema.parse(value) });
    },
    async put<T>(key: string, value: T, schema: z.ZodType<T>) {
      await request(path(key), "POST", { data: schema.parse(value) });
    },
    async renew() {
      if (configured) await request("/v1/auth/token/renew-self", "POST");
    },
  };
}

export type TypedOpenBaoStore<T> = {
  readonly configured: boolean;
  read(key: string): Promise<T | undefined>;
  create(key: string, value: T): Promise<void>;
  put(key: string, value: T): Promise<void>;
  renew(): Promise<void>;
};

/** Shared typed wrapper over Kabiro's OpenBao KV store. */
export function createTypedOpenBaoStore<T>(
  schema: z.ZodType<T>,
  validateKey?: (key: string) => string,
  options?: OpenBaoOptions,
): TypedOpenBaoStore<T> {
  const store = createOpenBaoKV(options);
  const check = (key: string) => (validateKey ? validateKey(key) : key);
  return {
    configured: store.configured,
    read: (key) => store.read(check(key), schema),
    create: (key, value) => store.create(check(key), value, schema),
    put: (key, value) => store.put(check(key), value, schema),
    renew: store.renew,
  };
}
