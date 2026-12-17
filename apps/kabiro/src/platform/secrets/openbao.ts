import { rename, readFile, stat, writeFile } from "node:fs/promises";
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

const STAT_CACHE_TTL_MS = 5_000;
const SAFE_SECRET_KEY = /^[a-z0-9-]+(?:\/[a-z0-9-]+)+$/i;

function openBaoEnvironment(): OpenBaoOptions {
  return {
    address: process.env["KABIRO_OPENBAO_URL"],
    tokenFile: process.env["KABIRO_OPENBAO_TOKEN_FILE"],
    loginFile: process.env["KABIRO_OPENBAO_LOGIN_FILE"],
    mount: process.env["KABIRO_OPENBAO_MOUNT"],
    caFile: process.env["KABIRO_OPENBAO_CA_FILE"],
  };
}

function createCachedFile<T>(
  filePath: string | undefined,
  parse: (raw: string) => T,
  onMissing: () => Error,
) {
  let cached: { mtimeMs: number; size: number; value: T; checkedAt: number } | null = null;
  return {
    async read(): Promise<T> {
      if (!filePath) throw onMissing();
      const now = Date.now();
      if (cached && now - cached.checkedAt < STAT_CACHE_TTL_MS) return cached.value;
      const info = await stat(filePath).catch(() => {
        cached = null;
        throw onMissing();
      });
      if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
        cached.checkedAt = now;
        return cached.value;
      }
      const value = parse(await readFile(filePath, "utf8"));
      cached = { mtimeMs: info.mtimeMs, size: info.size, value, checkedAt: now };
      return value;
    },
    seed(value: T, info: { mtimeMs: number; size: number } | null) {
      cached = info
        ? { mtimeMs: info.mtimeMs, size: info.size, value, checkedAt: Date.now() }
        : null;
    },
    clear() {
      cached = null;
    },
    expire() {
      if (cached) cached.checkedAt = 0;
    },
  };
}

// One concrete KV transport shared by the authorized Kabiro secret consumers over internal mTLS.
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

  const tokenFile = createCachedFile(
    input.tokenFile,
    (raw) => {
      const value = raw.trim();
      if (!value || /[\r\n]/.test(value)) throw unavailable();
      return value;
    },
    unavailable,
  );
  const tlsFile = createCachedFile(input.caFile, (ca) => ({ ca }), unavailable);

  async function persistRefreshedToken(tokenPath: string, value: string): Promise<string> {
    const tempPath = `${tokenPath}.${crypto.randomUUID()}.tmp`;
    await writeFile(tempPath, `${value}\n`, { mode: 0o600 });
    await rename(tempPath, tokenPath);
    tokenFile.seed(value, await stat(tokenPath).catch(() => null));
    return value;
  }

  async function performAppRoleLogin(loginPath: string): Promise<string | null> {
    if (!address || !input.tokenFile) return null;
    const creds = JSON.parse(await readFile(loginPath, "utf8")) as {
      role_id?: unknown;
      secret_id?: unknown;
    };
    if (typeof creds.role_id !== "string" || typeof creds.secret_id !== "string") return null;
    const tls = input.fetch || !input.caFile ? undefined : await tlsFile.read();
    const url = new URL("/v1/auth/approle/login", address);
    const opts = {
      method: "POST",
      redirect: "error" as const,
      signal: AbortSignal.timeout(10_000),
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ role_id: creds.role_id, secret_id: creds.secret_id }),
    };
    const res = input.fetch
      ? await input.fetch(url, opts)
      : await fetch(url, { ...opts, ...(tls ? { tls } : {}) });
    if (!res.ok) {
      await res.body?.cancel();
      return null;
    }
    const parsed = await readBoundedJSON(res, { maxBytes: 65_536 });
    const nextToken =
      parsed.ok && parsed.value && typeof parsed.value === "object"
        ? (parsed.value as { auth?: { client_token?: unknown } }).auth?.client_token
        : undefined;
    if (typeof nextToken !== "string" || !nextToken.trim() || /[\r\n]/.test(nextToken)) return null;
    return persistRefreshedToken(input.tokenFile, nextToken.trim());
  }

  let reloginInFlight: Promise<string | null> | null = null;
  let lastReloginAt = 0;
  async function reloginWithAppRole(): Promise<string | null> {
    if (!address || !input.tokenFile) return null;
    if (reloginInFlight) return reloginInFlight;
    if (Date.now() - lastReloginAt < 30_000) return null;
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

  async function sendRequest(
    path: string,
    method: "GET" | "POST",
    body?: unknown,
    overrideToken?: string,
  ) {
    const [vaultToken, tls] = await Promise.all([
      overrideToken ? Promise.resolve(overrideToken) : tokenFile.read(),
      input.fetch || !input.caFile ? Promise.resolve(undefined) : tlsFile.read(),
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

  async function sendWithRelogin(path: string, method: "GET" | "POST", body?: unknown) {
    const response = await sendRequest(path, method, body);
    if (response.status !== 401 && response.status !== 403) return response;
    tokenFile.clear();
    await response.body?.cancel();
    const refreshed = await reloginWithAppRole();
    if (!refreshed) throw unavailable();
    if (path === "/v1/auth/token/renew-self") return null;
    return sendRequest(path, method, body, refreshed);
  }

  async function request(path: string, method: "GET" | "POST", body?: unknown) {
    if (!configured || !address) throw unavailable();
    try {
      const response = await sendWithRelogin(path, method, body);
      if (!response) return undefined;
      if (method === "GET" && response.status === 404) {
        await response.body?.cancel();
        return undefined;
      }
      if (!response.ok) {
        if (response.status === 401 || response.status === 403) tokenFile.clear();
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

  function keyPath(key: string) {
    if (!SAFE_SECRET_KEY.test(key)) throw new Error("Invalid Kabiro secret identity");
    return `/v1/${mount}/data/${key}`;
  }

  return {
    configured,
    async read<T>(key: string): Promise<T | undefined> {
      const response = await request(keyPath(key), "GET");
      if (response === undefined) return undefined;
      const data =
        response && typeof response === "object" && "data" in response
          ? (response as { data?: { data?: unknown } }).data?.data
          : undefined;
      if (data === undefined) throw unavailable();
      return data as T;
    },
    async create<T>(key: string, value: T) {
      await request(keyPath(key), "POST", { options: { cas: 0 }, data: value });
    },
    async put<T>(key: string, value: T) {
      await request(keyPath(key), "POST", { data: value });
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

export function createTypedOpenBaoStore<T>(
  validateKey?: (key: string) => string,
  options?: OpenBaoOptions,
): TypedOpenBaoStore<T> {
  const store = createOpenBaoKV(options);
  const check = (key: string) => (validateKey ? validateKey(key) : key);
  return {
    configured: store.configured,
    read: (key) => store.read<T>(check(key)),
    create: (key, value) => store.create(check(key), value),
    put: (key, value) => store.put(check(key), value),
    renew: store.renew,
  };
}
