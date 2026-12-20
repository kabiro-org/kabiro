import { readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { CommandError } from "../../shared/command-error";
import { readBoundedJSON } from "../server/http";

export type OpenBaoOptions = {
  address?: string | undefined;
  tokenFile?: string | undefined;
  loginFile?: string | undefined;
  mount?: string | undefined;
  caFile?: string | undefined;
  fetch?: (request: string | URL | Request, init?: RequestInit) => Promise<Response>;
};

export type TypedOpenBaoStore<T> = {
  readonly configured: boolean;
  read(key: string, signal?: AbortSignal): Promise<T | undefined>;
  create(key: string, value: T): Promise<void>;
  put(key: string, value: T): Promise<void>;
  delete(key: string): Promise<void>;
  renew(): Promise<void>;
};

const SAFE_SECRET_KEY = /^[a-z0-9-]+(?:\/[a-z0-9-]+)+$/i;
const isAuthError = (s: number) => s === 401 || s === 403;
const unavailable = () =>
  new CommandError(
    "unavailable",
    "The secret store is unavailable. Ask a System Manager to check OpenBao.",
  );

function createCachedFile<T>(filePath: string | undefined, parse: (raw: string) => T) {
  let cached: { mtimeMs: number; size: number; value: T; checkedAt: number } | null = null;
  return {
    async read(): Promise<T> {
      if (!filePath) throw unavailable();
      const now = Date.now();
      if (cached && now - cached.checkedAt < 5_000) return cached.value;
      const info = await stat(filePath).catch(() => {
        cached = null;
        throw unavailable();
      });
      if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
        cached.checkedAt = now;
        return cached.value;
      }
      const value = parse(await readFile(filePath, "utf8"));
      cached = { mtimeMs: info.mtimeMs, size: info.size, value, checkedAt: now };
      return value;
    },
    seed: (value: T, info: { mtimeMs: number; size: number } | null) => {
      cached = info ? { ...info, value, checkedAt: Date.now() } : null;
    },
    clear: () => {
      cached = null;
    },
    expire: () => {
      if (cached) cached.checkedAt = 0;
    },
  };
}

export function createTypedOpenBaoStore<T>(
  validateKey?: (key: string) => string,
  options?: OpenBaoOptions,
): TypedOpenBaoStore<T> {
  const env = process.env;
  const input: OpenBaoOptions = options ?? {
    address: env["KABIRO_OPENBAO_URL"],
    tokenFile: env["KABIRO_OPENBAO_TOKEN_FILE"],
    loginFile: env["KABIRO_OPENBAO_LOGIN_FILE"],
    mount: env["KABIRO_OPENBAO_MOUNT"],
    caFile: env["KABIRO_OPENBAO_CA_FILE"],
  };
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

  const tokenFile = createCachedFile(input.tokenFile, (raw) => {
    const value = raw.trim();
    if (!value || /[\r\n]/.test(value)) throw unavailable();
    return value;
  });
  const tlsFile = createCachedFile(input.caFile, (ca) => ({ ca }));

  async function fetchVault(
    path: string,
    method: "GET" | "POST" | "DELETE",
    body?: unknown,
    token?: string,
    signal?: AbortSignal,
  ) {
    const tls = input.fetch || !input.caFile ? undefined : await tlsFile.read();
    const opts: RequestInit = {
      method,
      redirect: "error",
      signal: signal
        ? AbortSignal.any([AbortSignal.timeout(10_000), signal])
        : AbortSignal.timeout(10_000),
      headers: { "content-type": "application/json", ...(token ? { "X-Vault-Token": token } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    };
    const url = new URL(path, address);
    return input.fetch ? input.fetch(url, opts) : fetch(url, { ...opts, ...(tls ? { tls } : {}) });
  }

  let reloginInFlight: Promise<string | null> | null = null;
  let lastReloginAt = 0;

  async function performAppRoleLogin(loginPath: string): Promise<string | null> {
    if (!address || !input.tokenFile) return null;
    const creds = JSON.parse(await readFile(loginPath, "utf8")) as {
      role_id?: unknown;
      secret_id?: unknown;
    };
    if (typeof creds.role_id !== "string" || typeof creds.secret_id !== "string") return null;
    const res = await fetchVault("/v1/auth/approle/login", "POST", {
      role_id: creds.role_id,
      secret_id: creds.secret_id,
    });
    if (!res.ok) {
      await res.body?.cancel();
      return null;
    }
    const parsed = await readBoundedJSON(res, { maxBytes: 65_536 });
    const raw =
      parsed.ok && parsed.value && typeof parsed.value === "object"
        ? (parsed.value as { auth?: { client_token?: unknown } }).auth?.client_token
        : undefined;
    if (typeof raw !== "string" || !raw.trim() || /[\r\n]/.test(raw)) return null;
    const nextToken = raw.trim();
    const tempPath = `${input.tokenFile}.${crypto.randomUUID()}.tmp`;
    await writeFile(tempPath, `${nextToken}\n`, { mode: 0o600 });
    try {
      await rename(tempPath, input.tokenFile);
    } catch (cause) {
      await unlink(tempPath).catch(() => {});
      throw cause;
    }
    tokenFile.seed(nextToken, await stat(input.tokenFile).catch(() => null));
    return nextToken;
  }

  function reloginWithAppRole(): Promise<string | null> {
    if (!address || !input.tokenFile || Date.now() - lastReloginAt < 30_000)
      return Promise.resolve(null);
    if (reloginInFlight) return reloginInFlight;
    const loginPath = input.loginFile ?? resolve(dirname(input.tokenFile), "kabiro-login.json");
    reloginInFlight = performAppRoleLogin(loginPath)
      .then((refreshed) => {
        if (refreshed) lastReloginAt = Date.now();
        return refreshed;
      })
      .catch(() => null)
      .finally(() => {
        reloginInFlight = null;
      });
    return reloginInFlight;
  }

  async function sendWithRelogin(
    path: string,
    method: "GET" | "POST" | "DELETE",
    body?: unknown,
    signal?: AbortSignal,
  ) {
    const response = await fetchVault(path, method, body, await tokenFile.read(), signal);
    if (!isAuthError(response.status)) return response;
    tokenFile.clear();
    await response.body?.cancel();
    const refreshed = await reloginWithAppRole();
    if (!refreshed) throw unavailable();
    return path === "/v1/auth/token/renew-self"
      ? undefined
      : fetchVault(path, method, body, refreshed, signal);
  }

  async function request(
    path: string,
    method: "GET" | "POST" | "DELETE",
    body?: unknown,
    signal?: AbortSignal,
  ) {
    if (!configured || !address) throw unavailable();
    try {
      const response = await sendWithRelogin(path, method, body, signal);
      if (!response) return undefined;
      if ((method === "GET" || method === "DELETE") && response.status === 404) {
        await response.body?.cancel();
        return undefined;
      }
      if (!response.ok) {
        if (isAuthError(response.status)) tokenFile.clear();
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
      tokenFile.expire();
      tlsFile.expire();
      throw unavailable();
    }
  }

  const keyPath = (rawKey: string, kind: "data" | "metadata" = "data") => {
    const key = validateKey ? validateKey(rawKey) : rawKey;
    if (!SAFE_SECRET_KEY.test(key)) throw new Error("Invalid Kabiro secret identity");
    return `/v1/${mount}/${kind}/${key}`;
  };

  return {
    configured,
    async read(key, signal) {
      const response = await request(keyPath(key), "GET", undefined, signal);
      if (response === undefined) return undefined;
      const data =
        response && typeof response === "object" && "data" in response
          ? (response as { data?: { data?: unknown } }).data?.data
          : undefined;
      if (data === undefined) throw unavailable();
      return data as T;
    },
    create: async (key, value) =>
      void (await request(keyPath(key), "POST", { options: { cas: 0 }, data: value })),
    put: async (key, value) => void (await request(keyPath(key), "POST", { data: value })),
    delete: async (key) => void (await request(keyPath(key, "metadata"), "DELETE")),
    renew: async () => void (configured && (await request("/v1/auth/token/renew-self", "POST"))),
  };
}
