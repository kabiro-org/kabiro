import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

type SealStatus = { initialized: boolean; sealed: boolean };
type BootstrapMaterial = { keys_base64: string[]; root_token: string };
type AppRoleLogin = { role_id: string; secret_id: string };
type OpenBaoInput = {
  directory: string;
  address: string;
  caFile: string;
  fetch?: (url: URL, options: RequestInit) => Promise<Response>;
  onPersist?: () => Promise<void>;
};

export const openBaoPolicy = [
  'path "kabiro/data/projects/*" { capabilities = ["create", "read", "update"] }',
  'path "kabiro/data/models/*" { capabilities = ["create", "read", "update"] }',
  'path "kabiro/data/mcp/*" { capabilities = ["create", "read", "update", "delete"] }',
  'path "kabiro/metadata/mcp/*" { capabilities = ["delete"] }',
  'path "kabiro/data/identity/*" { capabilities = ["create", "read", "update"] }',
  'path "kabiro/data/release-access/*" { capabilities = ["create", "read"] }',
  'path "kabiro/data/release-publish/*" { capabilities = ["create", "read"] }',
  'path "auth/token/renew-self" { capabilities = ["update"] }',
].join("\n");
export const adminPolicy = [
  'path "sys/policies/acl/kabiro-environments" { capabilities = ["create", "read", "update"] }',
  'path "auth/approle/role/kabiro-environments" { capabilities = ["create", "read", "update"] }',
  'path "auth/token/revoke-self" { capabilities = ["update"] }',
].join("\n");
export const openBaoPolicyVersion = new Bun.CryptoHasher("sha256")
  .update(openBaoPolicy)
  .digest("hex");

const role = (policy: string, extra: Record<string, string>) => ({
  token_policies: [policy],
  token_no_default_policy: true,
  secret_id_num_uses: 0,
  secret_id_ttl: 0,
  ...extra,
});
const appRole = role("kabiro-environments", { token_period: "24h" });
const adminRole = role("kabiro-admin", { token_ttl: "15m", token_max_ttl: "15m" });

class HttpErr extends Error {
  constructor(
    readonly status: number,
    path: string,
  ) {
    super(`OpenBao bootstrap ${path} returned HTTP ${status}`);
  }
}

const isHttp = (e: unknown, ...codes: number[]) => e instanceof HttpErr && codes.includes(e.status);
const retained = (f: string) =>
  readFile(f, "utf8").catch((e: NodeJS.ErrnoException) =>
    e.code === "ENOENT" ? null : Promise.reject(e),
  );
const atomicWrite = async (f: string, content: string) => {
  const tmp = `${f}.${crypto.randomUUID()}`;
  await writeFile(tmp, content, { mode: 0o600, flag: "wx" });
  await rename(tmp, f);
};

async function createClient(input: OpenBaoInput) {
  const addr = new URL(input.address);
  if (addr.protocol !== "https:" || addr.username || addr.password)
    throw new Error("OpenBao requires authenticated TLS");
  const ca = await readFile(input.caFile, "utf8");
  const req = input.fetch ?? fetch;
  async function api<T = unknown>(path: string, body?: unknown, token?: string): Promise<T> {
    const res = await req(new URL(`/v1/${path}`, addr), {
      method: body === undefined ? "GET" : "POST",
      redirect: "error",
      signal: AbortSignal.timeout(path === "sys/init" ? 120_000 : 10_000),
      tls: { ca },
      headers: {
        "content-type": "application/json",
        ...(token ? { "X-Vault-Token": token } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    } as RequestInit);
    if (!res.ok) {
      await res.body?.cancel();
      throw new HttpErr(res.status, path);
    }
    if (res.status === 204) {
      await res.body?.cancel();
      return undefined as T;
    }
    return res.json() as Promise<T>;
  }
  const isActive = async () => {
    const res = await req(new URL("/v1/sys/health", addr), {
      tls: { ca },
      signal: AbortSignal.timeout(1_000),
    } as RequestInit).catch(() => null);
    await res?.body?.cancel();
    return res?.status === 200;
  };
  return { api, isActive };
}

export async function unsealOpenBao(
  input: OpenBaoInput,
): Promise<"unsealed" | "already-unsealed" | "uninitialized"> {
  const { api } = await createClient(input);
  const s = await api<SealStatus>("sys/seal-status");
  if (!s.initialized) return "uninitialized";
  if (!s.sealed) return "already-unsealed";
  const b = JSON.parse(await readFile(resolve(input.directory, "bootstrap.json"), "utf8"));
  await api("sys/unseal", { key: (b as BootstrapMaterial).keys_base64[0] });
  return "unsealed";
}

export async function bootstrapOpenBao(input: OpenBaoInput) {
  await mkdir(input.directory, { recursive: true, mode: 0o700 });
  const { api, isActive } = await createClient(input);
  const deadline = Date.now() + 120_000;
  const wait = async <T>(fn: () => Promise<T | undefined>, ms: number, msg: string) => {
    while (Date.now() < deadline) {
      const v = await fn();
      if (v !== undefined) return v;
      await Bun.sleep(ms);
    }
    throw new Error(msg);
  };
  const health = await wait(
    () => api<SealStatus>("sys/seal-status").catch(() => undefined),
    150,
    "OpenBao did not become reachable over verified TLS",
  );
  const p = (n: string) => resolve(input.directory, n);
  const [bootFile, loginFile, tokenFile, policyFile, adminFile] = [
    p("bootstrap.json"),
    p("kabiro-login.json"),
    p("kabiro-token"),
    p("kabiro-policy-version"),
    p("kabiro-admin-login.json"),
  ];

  if (!health.initialized) {
    if ((await retained(bootFile)) !== null)
      throw new Error(
        "OpenBao storage lost its initialized identity; retained keys were preserved",
      );
    const init = await api<BootstrapMaterial>("sys/init", {
      secret_shares: 1,
      secret_threshold: 1,
    });
    await atomicWrite(bootFile, JSON.stringify(init));
    await input.onPersist?.();
  }
  const raw = await retained(bootFile);
  if (raw === null)
    throw new Error("OpenBao is initialized but its original unseal material is unavailable");
  const boot = JSON.parse(raw) as BootstrapMaterial;
  const unsealKey = boot.keys_base64[0];
  if (!unsealKey) throw new Error("OpenBao unseal key is missing");
  if (health.sealed) await api("sys/unseal", { key: unsealKey });
  await wait(
    async () => ((await isActive()) ? true : undefined),
    100,
    "OpenBao did not establish active encrypted storage",
  );

  if (boot.root_token) {
    const ok = await api("auth/token/lookup-self", undefined, boot.root_token).then(
      () => true,
      (e: unknown) => (isHttp(e, 403) ? false : Promise.reject(e)),
    );
    if (!ok) {
      boot.root_token = "";
      await atomicWrite(bootFile, JSON.stringify(boot));
      await input.onPersist?.();
    }
  }

  const loginRole = async (file: string, errMsg: string) => {
    const rawLogin = await retained(file);
    if (!rawLogin) throw new Error(errMsg);
    const { auth } = await api<{ auth: { client_token: string } }>(
      "auth/approle/login",
      JSON.parse(rawLogin) as AppRoleLogin,
    );
    return auth.client_token;
  };
  const writeAppPolicy = (tok: string) =>
    Promise.all([
      api("sys/policies/acl/kabiro-environments", { policy: openBaoPolicy }, tok),
      api("auth/approle/role/kabiro-environments", appRole, tok),
    ]);
  const ensureLogin = async (name: string, path: string, tok: string) => {
    if ((await retained(path)) !== null) return;
    const { data } = await api<{ data: { role_id: string } }>(
      `auth/approle/role/${name}/role-id`,
      undefined,
      tok,
    );
    const sid = new Bun.CryptoHasher("sha256", unsealKey)
      .update(`approle-secret-id:${name}`)
      .digest("hex");
    const exists = await api(
      `auth/approle/role/${name}/secret-id/lookup`,
      { secret_id: sid },
      tok,
    ).then(
      (r) => r !== undefined,
      (e: unknown) => (isHttp(e, 400, 404) ? false : Promise.reject(e)),
    );
    if (!exists) await api(`auth/approle/role/${name}/custom-secret-id`, { secret_id: sid }, tok);
    await atomicWrite(path, JSON.stringify({ role_id: data.role_id, secret_id: sid }));
  };

  if (boot.root_token) {
    const rt = boot.root_token;
    const [mounts, auth] = await Promise.all([
      api<Record<string, unknown>>("sys/mounts", undefined, rt),
      api<Record<string, unknown>>("sys/auth", undefined, rt),
    ]);
    await Promise.all([
      mounts["kabiro/"] || api("sys/mounts/kabiro", { type: "kv", options: { version: "2" } }, rt),
      auth["approle/"] || api("sys/auth/approle", { type: "approle" }, rt),
    ]);
    await Promise.all([
      api("sys/policies/acl/kabiro-admin", { policy: adminPolicy }, rt),
      api("auth/approle/role/kabiro-admin", adminRole, rt),
      writeAppPolicy(rt),
    ]);
    await Promise.all([
      ensureLogin("kabiro-environments", loginFile, rt),
      ensureLogin("kabiro-admin", adminFile, rt),
    ]);
    await writeFile(policyFile, openBaoPolicyVersion, { mode: 0o600 });
  } else {
    const [polVer, adminRaw] = await Promise.all([retained(policyFile), retained(adminFile)]);
    if (polVer !== openBaoPolicyVersion || adminRaw === null) {
      const tok = await loginRole(
        adminFile,
        "OpenBao policy update requires its retained administrator AppRole",
      );
      try {
        await writeAppPolicy(tok);
        await writeFile(policyFile, openBaoPolicyVersion, { mode: 0o600 });
      } finally {
        await api("auth/token/revoke-self", {}, tok).catch(() => undefined);
      }
    }
  }

  const oldTok = (await retained(tokenFile))?.trim();
  const renewed =
    oldTok &&
    (await api("auth/token/renew-self", {}, oldTok).then(
      () => true,
      () => false,
    ));
  if (!renewed)
    await atomicWrite(
      tokenFile,
      await loginRole(loginFile, "OpenBao AppRole login is unavailable"),
    );
  if (boot.root_token) {
    await api("auth/token/revoke-self", {}, boot.root_token);
    await atomicWrite(bootFile, JSON.stringify({ keys_base64: boot.keys_base64, root_token: "" }));
  }
  return { tokenFile };
}
