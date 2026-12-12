import { expect, spyOn, test } from "bun:test";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import {
  adminPolicy,
  backupPolicy,
  bootstrapOpenBao,
  openBaoPolicy,
  openBaoPolicyVersion,
} from "./openbao-bootstrap";

const allowed = (policy: string, path: string, cap: string) =>
  [...policy.matchAll(/path "([^"]+)" \{ capabilities = \[([^\]]*)\] \}/g)].some(
    (m) => m[1] === path && m[2]?.includes(`"${cap}"`),
  );

class Bao {
  initialized = false;
  sealed = true;
  rootActive = true;
  initializedCount = 0;
  secretsCreated: Record<string, number> = {};
  tokensCreated = 0;
  secretIDs: Record<string, string> = {};
  policies: Record<string, string> = {};
  roles: Record<string, unknown> = {};
  tokens: Record<string, string> = {};
  lose: string | null = null;
  reject: string | null = null;
  mounts: Record<string, unknown> = {};
  auth: Record<string, unknown> = {};
  calls: string[] = [];

  fetch = async (url: URL, opts: RequestInit) => {
    const path = url.pathname.replace("/v1/", "");
    this.calls.push(path);
    if (path === this.reject) return new Response(null, { status: 403 });
    const body = opts.body ? JSON.parse(String(opts.body)) : undefined;
    const tok = new Headers(opts.headers).get("X-Vault-Token") ?? "";
    const ok = (v?: unknown) =>
      v === undefined ? new Response(null, { status: 204 }) : Response.json(v);
    const deny = () => new Response(null, { status: 403 });
    const id = this.tokens[tok];
    const authz = (cap: string) =>
      tok === "bootstrap-root-token"
        ? this.rootActive
        : id === "root"
          ? true
          : id === "kabiro-admin"
            ? allowed(adminPolicy, path, cap)
            : false;
    let res: Response;
    switch (true) {
      case path === "sys/seal-status":
        return ok({ initialized: this.initialized, sealed: this.sealed });
      case path === "sys/init":
        this.initialized = true;
        this.initializedCount++;
        this.tokens["bootstrap-root-token"] = "root";
        res = ok({ keys_base64: ["retained-unseal-key"], root_token: "bootstrap-root-token" });
        break;
      case path === "sys/unseal":
        expect(body.key).toBe("retained-unseal-key");
        this.sealed = false;
        return ok();
      case path === "sys/health":
        return ok({ initialized: true, sealed: this.sealed });
      case path === "auth/token/lookup-self":
        return this.rootActive ? ok({ data: {} }) : deny();
      case path === "sys/mounts":
        return authz("read") ? ok(this.mounts) : deny();
      case path === "sys/mounts/kabiro":
        if (!authz("update")) return deny();
        this.mounts["kabiro/"] = {};
        return ok();
      case path === "sys/auth":
        return authz("read") ? ok(this.auth) : deny();
      case path === "sys/auth/approle":
        if (!authz("update")) return deny();
        this.auth["approle/"] = {};
        return ok();
      case path.startsWith("sys/policies/acl/"):
        if (!authz("update")) return deny();
        this.policies[path.split("/").pop() as string] = body.policy;
        res = ok();
        break;
      case /^auth\/approle\/role\/[^/]+$/.test(path):
        if (!authz("update")) return deny();
        this.roles[path.split("/").pop() as string] = body;
        return ok();
      case /^auth\/approle\/role\/[^/]+\/role-id$/.test(path):
        return authz("read") ? ok({ data: { role_id: `id-of-${path.split("/")[3]}` } }) : deny();
      case /^auth\/approle\/role\/[^/]+\/secret-id\/lookup$/.test(path):
        if (!authz("update")) return deny();
        return body.secret_id === this.secretIDs[path.split("/")[3] as string]
          ? ok({ data: {} })
          : ok();
      case /^auth\/approle\/role\/[^/]+\/custom-secret-id$/.test(path): {
        if (!authz("update")) return deny();
        const name = path.split("/")[3] as string;
        this.secretIDs[name] = body.secret_id;
        this.secretsCreated[name] = (this.secretsCreated[name] ?? 0) + 1;
        res = ok({ data: {} });
        break;
      }
      case path === "auth/approle/login": {
        const name = String(body.role_id).replace("id-of-", "");
        expect(body.secret_id).toBe(this.secretIDs[name]);
        this.tokensCreated++;
        const clientTok =
          name === "kabiro-environments" ? "scoped-application-token" : `${name}-token`;
        this.tokens[clientTok] = name;
        return ok({ auth: { client_token: clientTok } });
      }
      case path === "auth/token/renew-self":
        expect(tok).toBe("scoped-application-token");
        return ok();
      case path === "auth/token/revoke-self":
        if (tok === "bootstrap-root-token") this.rootActive = false;
        else if (!authz("update")) return deny();
        delete this.tokens[tok];
        res = ok();
        break;
      default:
        throw new Error(`Unexpected endpoint: ${path}`);
    }
    if (path === this.lose) {
      this.lose = null;
      throw new Error("Response lost after the native operation");
    }
    return res;
  };
}

async function fx(run: (input: Parameters<typeof bootstrapOpenBao>[0], bao: Bao) => Promise<void>) {
  const directory = await mkdtemp(resolve(tmpdir(), "kabiro-bao-bootstrap-"));
  try {
    const caFile = resolve(directory, "ca.crt");
    await writeFile(caFile, "test CA");
    const bao = new Bao();
    await run(
      { directory, caFile, address: "https://openbao.portable.svc:8200", fetch: bao.fetch },
      bao,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const secrets = async (dir: string) => {
  const rd = async (n: string) =>
    JSON.parse(await readFile(resolve(dir, n), "utf8")) as { role_id: string; secret_id: string };
  return {
    backup: await rd("kabiro-backup-login.json"),
    admin: await rd("kabiro-admin-login.json"),
  };
};
const boot = bootstrapOpenBao;
const rdText = (dir: string, name: string) => readFile(resolve(dir, name), "utf8");

test("first bootstrap configures least-privilege roles/policies, timeouts, root revocation, and restart renewal", () =>
  fx(async (input, bao) => {
    const deadlines = new WeakMap<AbortSignal, number>();
    const sp = spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const sig = new AbortController().signal;
      deadlines.set(sig, ms);
      return sig;
    });
    const obs: Record<string, number | undefined> = {};
    try {
      const res = await boot({
        ...input,
        fetch: (u, o) => {
          obs[u.pathname] = o.signal ? deadlines.get(o.signal) : undefined;
          return bao.fetch(u, o);
        },
      });
      expect(obs["/v1/sys/init"]).toBeGreaterThan(90_000);
      expect([obs["/v1/sys/seal-status"], obs["/v1/sys/health"]]).toEqual([10_000, 1_000]);
      expect(await readFile(res.tokenFile, "utf8")).toBe("scoped-application-token");
      expect((await stat(res.tokenFile)).mode & 0o777).toBe(0o600);
      expect(JSON.parse(await rdText(input.directory, "bootstrap.json")).root_token).toBe("");
      expect(bao.policies).toEqual({
        "kabiro-backup": backupPolicy,
        "kabiro-environments": openBaoPolicy,
        "kabiro-admin": adminPolicy,
      });
      for (const [path, caps] of [
        ["kabiro/data/deploy-targets/*", ["create", "read", "update", "delete"]],
        ["kabiro/data/deploy-oidc/*", ["create", "read", "update"]],
        ["kabiro/data/agent-runtimes/*", ["create", "read", "update", "delete"]],
      ] as const) {
        for (const cap of caps) expect(allowed(openBaoPolicy, path, cap)).toBe(true);
      }
      expect(allowed(openBaoPolicy, "kabiro/data/deploy-oidc/*", "delete")).toBe(false);
      expect(backupPolicy).toContain(
        'path "sys/storage/raft/snapshot" { capabilities = ["read"] }',
      );
      expect(backupPolicy).toContain('path "auth/token/renew-self" { capabilities = ["update"] }');
      expect(backupPolicy.split("\n")).toHaveLength(2);
      expect(adminPolicy).not.toMatch(/sys\/mounts|kabiro-admin|snapshot/);
      expect(bao.roles["kabiro-backup"]).toMatchObject({
        token_policies: ["kabiro-backup"],
        token_no_default_policy: true,
        token_max_ttl: "2h",
      });
      expect(bao.roles["kabiro-admin"]).toMatchObject({ token_max_ttl: "15m" });
      const files = await secrets(input.directory);
      expect(res.backup).toEqual(files.backup);
      expect(res.backup).toEqual({
        role_id: "id-of-kabiro-backup",
        secret_id: bao.secretIDs["kabiro-backup"] as string,
      });
      expect(files.admin.secret_id).toBe(bao.secretIDs["kabiro-admin"] as string);
      for (const n of ["kabiro-backup-login.json", "kabiro-admin-login.json"])
        expect((await stat(resolve(input.directory, n))).mode & 0o777).toBe(0o600);

      bao.sealed = true;
      bao.calls.length = 0;
      expect((await boot(input)).backup).toEqual(res.backup);
      expect([
        bao.initializedCount,
        bao.secretsCreated["kabiro-environments"],
        bao.tokensCreated,
      ]).toEqual([1, 1, 1]);
      expect(bao.calls.some((c) => c.includes("approle/role") || c.includes("policies"))).toBe(
        false,
      );
    } finally {
      sp.mockRestore();
    }
  }));

test.each([
  ["kabiro-environments", "auth/approle/role/kabiro-environments/custom-secret-id"],
  ["kabiro-backup", "auth/approle/role/kabiro-backup/custom-secret-id"],
  ["kabiro-admin", "auth/approle/role/kabiro-admin/custom-secret-id"],
  ["root-revoke", "auth/token/revoke-self"],
] as const)("interrupted initial bootstrap recovers after lost %s response", (kind, endpoint) =>
  fx(async (input, bao) => {
    bao.lose = endpoint;
    await expect(boot(input)).rejects.toThrow("Response lost");
    await boot(input);
    expect(kind === "root-revoke" ? bao.tokensCreated : bao.secretsCreated[kind]).toBe(1);
    expect([bao.initializedCount, bao.rootActive]).toEqual([1, false]);
  }),
);

test("policy upgrades, lost upgrade responses, and missing backup login recover via admin without root", () =>
  fx(async (input, bao) => {
    const first = await boot(input);
    const before = await secrets(input.directory);
    await writeFile(resolve(input.directory, "kabiro-policy-version"), "older-policy");
    bao.policies = {};
    bao.roles = {};
    bao.calls.length = 0;
    bao.lose = "sys/policies/acl/kabiro-backup";
    await expect(boot(input)).rejects.toThrow("Response lost");
    expect(bao.tokens["kabiro-admin-token"]).toBeUndefined();
    expect(await rdText(input.directory, "kabiro-policy-version")).toBe("older-policy");
    expect((await boot(input)).backup).toEqual(first.backup);
    expect(await secrets(input.directory)).toEqual(before);
    expect(await rdText(input.directory, "kabiro-policy-version")).toBe(openBaoPolicyVersion);
    expect([bao.policies["kabiro-environments"], bao.policies["kabiro-backup"]]).toEqual([
      openBaoPolicy,
      backupPolicy,
    ]);
    expect(bao.secretsCreated).toEqual({
      "kabiro-environments": 1,
      "kabiro-backup": 1,
      "kabiro-admin": 1,
    });
    expect(bao.tokens["kabiro-admin-token"]).toBeUndefined();
    expect(Object.values(bao.tokens)).not.toContain("root");
    expect(bao.calls.some((c) => /generate-root|sys\/mounts|sys\/auth$/.test(c))).toBe(false);

    await rm(resolve(input.directory, "kabiro-backup-login.json"));
    bao.calls.length = 0;
    expect((await boot(input)).backup).toEqual(first.backup);
    expect([bao.secretsCreated["kabiro-backup"], bao.tokens["kabiro-admin-token"]]).toEqual([
      1,
      undefined,
    ]);
    expect(bao.calls.some((c) => /generate-root|sys\/mounts|sys\/auth$/.test(c))).toBe(false);
  }));

test("missing admin, lost init, refused admin login, nonrenewable app token, and empty store behave safely", async () => {
  for (const ver of ["older-policy", openBaoPolicyVersion]) {
    await fx(async (input, bao) => {
      await boot(input);
      await rm(resolve(input.directory, "kabiro-admin-login.json"));
      await writeFile(resolve(input.directory, "kabiro-policy-version"), ver);
      const names = [
        "bootstrap.json",
        "kabiro-login.json",
        "kabiro-token",
        "kabiro-backup-login.json",
        "kabiro-policy-version",
      ];
      const before = await Promise.all(names.map((n) => rdText(input.directory, n)));
      bao.calls.length = 0;
      await expect(boot(input)).rejects.toThrow("retained administrator AppRole");
      expect(await Promise.all(names.map((n) => rdText(input.directory, n)))).toEqual(before);
      expect([bao.calls, bao.initializedCount]).toEqual([["sys/seal-status", "sys/health"], 1]);
      expect(Object.values(bao.tokens)).not.toContain("root");
    });
  }

  await fx(async (input, bao) => {
    bao.lose = "sys/init";
    await expect(boot(input)).rejects.toThrow("Response lost");
    await expect(boot(input)).rejects.toThrow("original unseal material");
    expect(bao.initializedCount).toBe(1);
  });

  await fx(async (input, bao) => {
    await boot(input);
    const before = await secrets(input.directory);
    await writeFile(resolve(input.directory, "kabiro-policy-version"), "older-policy");
    bao.reject = "auth/approle/login";
    bao.calls.length = 0;
    await expect(boot(input)).rejects.toThrow("returned HTTP 403");
    expect(await secrets(input.directory)).toEqual(before);
    expect(await rdText(input.directory, "kabiro-policy-version")).toBe("older-policy");
    expect(bao.calls).toEqual(["sys/seal-status", "sys/health", "auth/approle/login"]);

    await writeFile(resolve(input.directory, "kabiro-policy-version"), openBaoPolicyVersion);
    bao.reject = "auth/token/renew-self";
    bao.calls.length = 0;
    await boot(input);
    expect([bao.tokensCreated, await secrets(input.directory)]).toEqual([2, before]);
    expect(bao.calls).toEqual([
      "sys/seal-status",
      "sys/health",
      "auth/token/renew-self",
      "auth/approle/login",
    ]);

    const keys = await rdText(input.directory, "bootstrap.json");
    bao.initialized = false;
    bao.reject = null;
    bao.calls.length = 0;
    await expect(boot(input)).rejects.toThrow("retained keys were preserved");
    expect([
      await rdText(input.directory, "bootstrap.json"),
      bao.calls,
      bao.initializedCount,
    ]).toEqual([keys, ["sys/seal-status"], 1]);
  });
});
