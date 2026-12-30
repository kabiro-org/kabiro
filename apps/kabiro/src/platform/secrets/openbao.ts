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

type SharedAuthState = {
  token: string | null;
  lastDiskToken: string | null;
  ca: { ca: string } | undefined;
  relogin: Promise<string | null> | null;
  lastReloginAt: number;
};

const sharedAuthStates = new Map<string, SharedAuthState>();
const freshAuth = (): SharedAuthState => ({
  token: null,
  lastDiskToken: null,
  ca: undefined,
  relogin: null,
  lastReloginAt: 0,
});
const authStateFor = (input: OpenBaoOptions): SharedAuthState => {
  if (input.fetch) return freshAuth();
  const key = `${input.address ?? ""}|${input.tokenFile ?? ""}|${input.loginFile ?? ""}|${input.caFile ?? ""}`;
  let state = sharedAuthStates.get(key);
  if (!state) {
    state = freshAuth();
    sharedAuthStates.set(key, state);
    if (sharedAuthStates.size > 64) {
      const oldest = sharedAuthStates.keys().next().value;
      if (oldest !== undefined) sharedAuthStates.delete(oldest);
    }
  }
  return state;
};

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

  const auth = authStateFor(input);

  async function loadToken(): Promise<string> {
    if (!input.tokenFile) throw unavailable();
    const raw = (await readFile(input.tokenFile, "utf8").catch(() => "")).trim();
    if (!raw || /[\r\n]/.test(raw)) throw unavailable();
    auth.lastDiskToken = raw;
    auth.token = raw;
    return raw;
  }

  async function fetchVault(
    path: string,
    method: "GET" | "POST" | "DELETE",
    body?: unknown,
    token?: string,
    signal?: AbortSignal,
  ) {
    if (!input.fetch && input.caFile && !auth.ca)
      auth.ca = { ca: await readFile(input.caFile, "utf8") };
    const timeout = AbortSignal.timeout(10_000);
    const opts: RequestInit = {
      method,
      redirect: "error",
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      headers: { "content-type": "application/json", ...(token ? { "X-Vault-Token": token } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    };
    const url = new URL(path, address);
    return input.fetch
      ? input.fetch(url, opts)
      : fetch(url, { ...opts, ...(auth.ca ? { tls: auth.ca } : {}) });
  }

  function relogin(): Promise<string | null> {
    if (!address || !input.tokenFile || Date.now() - auth.lastReloginAt < 30_000)
      return Promise.resolve(null);
    if (auth.relogin) return auth.relogin;
    const loginPath = input.loginFile ?? resolve(dirname(input.tokenFile), "kabiro-login.json");
    auth.relogin = (async () => {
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
      auth.lastReloginAt = Date.now();
      auth.token = raw.trim();
      return auth.token;
    })()
      .catch(() => null)
      .finally(() => {
        auth.relogin = null;
      });
    return auth.relogin;
  }

  async function sendWithRelogin(
    path: string,
    method: "GET" | "POST" | "DELETE",
    body?: unknown,
    signal?: AbortSignal,
  ) {
    const token = auth.token ?? (await loadToken());
    const res = await fetchVault(path, method, body, token, signal);
    if (!isAuthError(res.status)) return res;
    auth.token = null;
    await res.body?.cancel();
    const prevDisk = auth.lastDiskToken;
    const disk = await loadToken().catch(() => null);
    const refreshed = disk && disk !== token && disk !== prevDisk ? disk : await relogin();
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
        if (isAuthError(res.status)) auth.token = null;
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
      auth.ca = undefined;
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
