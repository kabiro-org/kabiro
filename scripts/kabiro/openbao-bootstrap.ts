import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";

const sealStatusSchema = z.object({ initialized: z.boolean(), sealed: z.boolean() });
const unsealMaterialSchema = z.object({ keys_base64: z.array(z.string().min(1)).length(1) });
const bootstrapSchema = unsealMaterialSchema.extend({ root_token: z.string() });
const loginSchema = z.object({ role_id: z.string().min(1), secret_id: z.string().min(1) });
const clientTokenSchema = z.object({ auth: z.object({ client_token: z.string().min(1) }) });

export const openBaoPolicy = [
  'path "kabiro/data/projects/*" { capabilities = ["create", "read", "update"] }',
  'path "kabiro/data/models/*" { capabilities = ["create", "read", "update"] }',
  'path "kabiro/data/mcp/*" { capabilities = ["create", "read"] }',
  'path "kabiro/data/identity/*" { capabilities = ["create", "read", "update"] }',
  'path "kabiro/data/release-access/*" { capabilities = ["create", "read"] }',
  'path "kabiro/data/release-publish/*" { capabilities = ["create", "read"] }',
  'path "auth/token/renew-self" { capabilities = ["update"] }',
].join("\n");
export const backupPolicy =
  'path "sys/storage/raft/snapshot" { capabilities = ["read"] }\npath "auth/token/renew-self" { capabilities = ["update"] }';
export const adminPolicy = [
  'path "sys/policies/acl/kabiro-environments" { capabilities = ["create", "read", "update"] }',
  'path "sys/policies/acl/kabiro-backup" { capabilities = ["create", "read", "update"] }',
  'path "auth/approle/role/kabiro-environments" { capabilities = ["create", "read", "update"] }',
  'path "auth/approle/role/kabiro-backup" { capabilities = ["create", "read", "update"] }',
  'path "auth/approle/role/kabiro-backup/role-id" { capabilities = ["read"] }',
  'path "auth/approle/role/kabiro-backup/custom-secret-id" { capabilities = ["update"] }',
  'path "auth/approle/role/kabiro-backup/secret-id/lookup" { capabilities = ["update"] }',
  'path "auth/token/revoke-self" { capabilities = ["update"] }',
].join("\n");
export const openBaoPolicyVersion = new Bun.CryptoHasher("sha256")
  .update(openBaoPolicy)
  .update("\0")
  .update(backupPolicy)
  .digest("hex");

const roleSpec = (policy: string, extra: Record<string, string>) => ({
  token_policies: [policy],
  token_no_default_policy: true,
  secret_id_num_uses: 0,
  secret_id_ttl: 0,
  ...extra,
});
const applicationRole = roleSpec("kabiro-environments", { token_period: "24h" });
const backupRole = roleSpec("kabiro-backup", { token_ttl: "2h", token_max_ttl: "2h" });
const adminRole = roleSpec("kabiro-admin", { token_ttl: "15m", token_max_ttl: "15m" });

class BootstrapHTTPError extends Error {
  constructor(
    readonly status: number,
    path: string,
  ) {
    super(`OpenBao bootstrap ${path} returned HTTP ${status}`);
  }
}

const retained = (file: string) =>
  readFile(file, "utf8").catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return null;
    throw e;
  });

async function atomicWrite(file: string, content: string) {
  const tmp = `${file}.${crypto.randomUUID()}`;
  await writeFile(tmp, content, { mode: 0o600, flag: "wx" });
  await rename(tmp, file);
}
const privateWrite = (file: string, content: unknown) => atomicWrite(file, JSON.stringify(content));

type OpenBaoConnectionInput = {
  directory: string;
  address: string;
  caFile: string;
  fetch?: (url: URL, options: RequestInit) => Promise<Response>;
  onPersist?: () => Promise<void>;
};

async function createOpenBaoClient(input: OpenBaoConnectionInput) {
  const address = new URL(input.address);
  if (address.protocol !== "https:" || address.username || address.password)
    throw new Error("OpenBao requires authenticated TLS");
  const ca = await readFile(input.caFile, "utf8");
  const request = input.fetch ?? fetch;
  async function api(path: string, body?: unknown, token?: string) {
    const res = await request(new URL(`/v1/${path}`, address), {
      method: body === undefined ? "GET" : "POST",
      redirect: "error",
      signal: AbortSignal.timeout(path === "sys/init" ? 120_000 : 10_000),
      tls: { ca },
      headers: { "content-type": "application/json", ...(token ? { "X-Vault-Token": token } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    } as RequestInit);
    if (!res.ok) {
      await res.body?.cancel();
      throw new BootstrapHTTPError(res.status, path);
    }
    if (res.status === 204) {
      await res.body?.cancel();
      return undefined;
    }
    return res.json();
  }
  return { address, ca, request, api };
}

export async function unsealOpenBao(
  input: OpenBaoConnectionInput,
): Promise<"unsealed" | "already-unsealed" | "uninitialized"> {
  const { api } = await createOpenBaoClient(input);
  const status = sealStatusSchema.parse(await api("sys/seal-status"));
  if (!status.initialized) return "uninitialized";
  if (!status.sealed) return "already-unsealed";
  const bootstrap = unsealMaterialSchema.parse(
    JSON.parse(await readFile(resolve(input.directory, "bootstrap.json"), "utf8")),
  );
  await api("sys/unseal", { key: bootstrap.keys_base64[0] });
  return "unsealed";
}

export async function bootstrapOpenBao(input: OpenBaoConnectionInput) {
  await mkdir(input.directory, { recursive: true, mode: 0o700 });
  const { address, ca, request, api } = await createOpenBaoClient(input);
  const file = (name: string) => resolve(input.directory, name);
  const deadline = Date.now() + 120_000;

  let health: z.infer<typeof sealStatusSchema> | undefined;
  while (Date.now() < deadline && !health) {
    try {
      health = sealStatusSchema.parse(await api("sys/seal-status"));
    } catch {
      await Bun.sleep(150);
    }
  }
  if (!health) throw new Error("OpenBao did not become reachable over verified TLS");

  const bootstrapFile = file("bootstrap.json");
  const loginFile = file("kabiro-login.json");
  const tokenFile = file("kabiro-token");
  const policyFile = file("kabiro-policy-version");
  const backupFile = file("kabiro-backup-login.json");
  const adminFile = file("kabiro-admin-login.json");

  if (!health.initialized) {
    if ((await retained(bootstrapFile)) !== null)
      throw new Error(
        "OpenBao storage lost its initialized identity; retained keys were preserved",
      );
    await privateWrite(file("openbao-initialize-intent.json"), { address: address.origin });
    await privateWrite(
      bootstrapFile,
      bootstrapSchema.parse(await api("sys/init", { secret_shares: 1, secret_threshold: 1 })),
    );
    await input.onPersist?.();
  }
  const raw = await retained(bootstrapFile);
  if (raw === null)
    throw new Error(
      "OpenBao is initialized but its original unseal material is unavailable; storage was not reset",
    );
  const bootstrap = bootstrapSchema.parse(JSON.parse(raw));
  if (health.sealed) await api("sys/unseal", { key: bootstrap.keys_base64[0] });

  let active = false;
  while (Date.now() < deadline && !active) {
    const res = await request(new URL("/v1/sys/health", address), {
      tls: { ca },
      signal: AbortSignal.timeout(1_000),
    } as RequestInit).catch(() => null);
    active = res?.status === 200;
    await res?.body?.cancel();
    if (!active) await Bun.sleep(100);
  }
  if (!active) throw new Error("OpenBao did not establish active encrypted storage");

  if (bootstrap.root_token) {
    const valid = await api("auth/token/lookup-self", undefined, bootstrap.root_token).then(
      () => true,
      (e: unknown) => {
        if (e instanceof BootstrapHTTPError && e.status === 403) return false;
        throw e;
      },
    );
    if (!valid) {
      bootstrap.root_token = "";
      await privateWrite(bootstrapFile, bootstrap);
      await input.onPersist?.();
    }
  }

  async function ensureLogin(role: string, loginPath: string, intentPath: string, token: string) {
    const existing = await retained(loginPath);
    if (existing !== null) return loginSchema.parse(JSON.parse(existing));
    const { data } = z
      .object({ data: z.object({ role_id: z.string() }) })
      .parse(await api(`auth/approle/role/${role}/role-id`, undefined, token));
    const intended = await retained(intentPath);
    const secretID = intended
      ? z.string().parse(JSON.parse(intended))
      : `${crypto.randomUUID()}${crypto.randomUUID()}`;
    if (!intended) await privateWrite(intentPath, secretID);
    const exists = await api(
      `auth/approle/role/${role}/secret-id/lookup`,
      { secret_id: secretID },
      token,
    ).then(
      (r) => r !== undefined,
      (e: unknown) => {
        if (e instanceof BootstrapHTTPError && [400, 404].includes(e.status)) return false;
        throw e;
      },
    );
    if (!exists)
      await api(`auth/approle/role/${role}/custom-secret-id`, { secret_id: secretID }, token);
    const login = { role_id: data.role_id, secret_id: secretID };
    await privateWrite(loginPath, login);
    return login;
  }

  async function provisionPolicies(token: string) {
    await Promise.all([
      api("sys/policies/acl/kabiro-environments", { policy: openBaoPolicy }, token),
      api("sys/policies/acl/kabiro-backup", { policy: backupPolicy }, token),
    ]);
    await Promise.all([
      api("auth/approle/role/kabiro-environments", applicationRole, token),
      api("auth/approle/role/kabiro-backup", backupRole, token),
    ]);
    await ensureLogin("kabiro-backup", backupFile, file("openbao-backup-secret-id.json"), token);
  }

  const needsPolicySync = async () =>
    (await retained(policyFile)) !== openBaoPolicyVersion ||
    (await retained(backupFile)) === null ||
    (await retained(adminFile)) === null;

  if (bootstrap.root_token) {
    const root = bootstrap.root_token;
    const [mountsRaw, authRaw] = await Promise.all([
      api("sys/mounts", undefined, root),
      api("sys/auth", undefined, root),
    ]);
    const mounts = z.record(z.string(), z.unknown()).parse(mountsRaw);
    const auth = z.record(z.string(), z.unknown()).parse(authRaw);
    await Promise.all([
      mounts["kabiro/"]
        ? Promise.resolve()
        : api("sys/mounts/kabiro", { type: "kv", options: { version: "2" } }, root),
      auth["approle/"] ? Promise.resolve() : api("sys/auth/approle", { type: "approle" }, root),
    ]);
    await Promise.all([
      api("sys/policies/acl/kabiro-admin", { policy: adminPolicy }, root),
      api("sys/policies/acl/kabiro-environments", { policy: openBaoPolicy }, root),
      api("sys/policies/acl/kabiro-backup", { policy: backupPolicy }, root),
    ]);
    await Promise.all([
      api("auth/approle/role/kabiro-admin", adminRole, root),
      api("auth/approle/role/kabiro-environments", applicationRole, root),
      api("auth/approle/role/kabiro-backup", backupRole, root),
    ]);
    await Promise.all([
      ensureLogin("kabiro-backup", backupFile, file("openbao-backup-secret-id.json"), root),
      ensureLogin("kabiro-environments", loginFile, file("openbao-secret-id.json"), root),
      ensureLogin("kabiro-admin", adminFile, file("openbao-admin-secret-id.json"), root),
    ]);
    await writeFile(policyFile, openBaoPolicyVersion, { mode: 0o600 });
  } else if (await needsPolicySync()) {
    const adminRaw = await retained(adminFile);
    if (adminRaw) {
      const { auth } = clientTokenSchema.parse(
        await api("auth/approle/login", loginSchema.parse(JSON.parse(adminRaw))),
      );
      try {
        await provisionPolicies(auth.client_token);
        await writeFile(policyFile, openBaoPolicyVersion, { mode: 0o600 });
      } finally {
        await api("auth/token/revoke-self", {}, auth.client_token).catch(() => undefined);
      }
    }
  }
  if (await needsPolicySync())
    throw new Error(
      "OpenBao policy update requires its retained administrator AppRole; data was preserved",
    );

  const oldToken = (await retained(tokenFile))?.trim();
  const renewed = oldToken
    ? await api("auth/token/renew-self", {}, oldToken).then(
        () => true,
        () => false,
      )
    : false;
  if (!renewed) {
    const loginRaw = await retained(loginFile);
    if (!loginRaw) throw new Error("OpenBao AppRole login is unavailable; keys were preserved");
    const { auth } = clientTokenSchema.parse(
      await api("auth/approle/login", loginSchema.parse(JSON.parse(loginRaw))),
    );
    await atomicWrite(tokenFile, auth.client_token);
  }
  if (bootstrap.root_token) {
    await api("auth/token/revoke-self", {}, bootstrap.root_token);
    await privateWrite(bootstrapFile, { keys_base64: bootstrap.keys_base64, root_token: "" });
  }
  return {
    tokenFile,
    backup: loginSchema.parse(JSON.parse((await retained(backupFile)) ?? "null")),
  };
}
