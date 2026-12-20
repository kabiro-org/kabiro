import { readFile } from "node:fs/promises";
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

  let cachedToken: string | null = null;
  let cachedCA: { ca: string } | undefined;
  let reloginInFlight: Promise<string | null> | null = null;
  let lastReloginAt = 0;

  async function loadTokenFromFile(): Promise<string> {
    if (!input.tokenFile) throw unavailable();
    const raw = (await readFile(input.tokenFile, "utf8").catch(() => "")).trim();
    if (!raw || /[\r\n]/.test(raw)) throw unavailable();
    cachedToken = raw;
    return raw;
  }

  async function fetchVault(
    path: string,
    method: "GET" | "POST" | "DELETE",
    body?: unknown,
    token?: string,
    signal?: AbortSignal,
  ) {
    if (!input.fetch && input.caFile && !cachedCA)
      cachedCA = { ca: await readFile(input.caFile, "utf8") };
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
    return input.fetch
      ? input.fetch(url, opts)
      : fetch(url, { ...opts, ...(cachedCA ? { tls: cachedCA } : {}) });
  }

  function reloginWithAppRole(): Promise<string | null> {
    if (!address || !input.tokenFile || Date.now() - lastReloginAt < 30_000)
      return Promise.resolve(null);
    if (reloginInFlight) return reloginInFlight;
    const loginPath = input.loginFile ?? resolve(dirname(input.tokenFile), "kabiro-login.json");
    reloginInFlight = (async () => {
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
      cachedToken = raw.trim();
      lastReloginAt = Date.now();
      return cachedToken;
    })()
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
    const token = cachedToken ?? (await loadTokenFromFile());
    const res = await fetchVault(path, method, body, token, signal);
    if (!isAuthError(res.status)) return res;
    cachedToken = null;
    await res.body?.cancel();
    const fromDisk = await loadTokenFromFile().catch(() => null);
    const refreshed = fromDisk && fromDisk !== token ? fromDisk : await reloginWithAppRole();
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
      const res = await sendWithRelogin(path, method, body, signal);
      if (!res) return undefined;
      if ((method === "GET" || method === "DELETE") && res.status === 404) {
        await res.body?.cancel();
        return undefined;
      }
      if (!res.ok) {
        if (isAuthError(res.status)) cachedToken = null;
        await res.body?.cancel();
        throw unavailable();
      }
      if (method !== "GET") {
        await res.body?.cancel();
        return undefined;
      }
      const parsed = await readBoundedJSON(res, { maxBytes: 2_097_152 });
      if (!parsed.ok) throw unavailable();
      return parsed.value;
    } catch {
      cachedCA = undefined;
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
