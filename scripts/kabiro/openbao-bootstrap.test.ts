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
    if (path === "sys/seal-status")
      return ok({ initialized: this.initialized, sealed: this.sealed });
    if (path === "sys/init") {
      this.initialized = true;
      this.initializedCount++;
      this.tokens["bootstrap-root-token"] = "root";
      res = ok({ keys_base64: ["retained-unseal-key"], root_token: "bootstrap-root-token" });
    } else if (path === "sys/unseal") {
      expect(body.key).toBe("retained-unseal-key");
      this.sealed = false;
      return ok();
    } else if (path === "sys/health") return ok({ initialized: true, sealed: this.sealed });
    else if (path === "auth/token/lookup-self") return this.rootActive ? ok({ data: {} }) : deny();
    else if (path === "sys/mounts") return authz("read") ? ok(this.mounts) : deny();
    else if (path === "sys/mounts/kabiro") {
      if (!authz("update")) return deny();
      this.mounts["kabiro/"] = {};
      return ok();
    } else if (path === "sys/auth") return authz("read") ? ok(this.auth) : deny();
    else if (path === "sys/auth/approle") {
      if (!authz("update")) return deny();
      this.auth["approle/"] = {};
      return ok();
    } else if (path.startsWith("sys/policies/acl/")) {
      if (!authz("update")) return deny();
      this.policies[path.split("/").pop() ?? ""] = body.policy;
      res = ok();
    } else if (/^auth\/approle\/role\/[^/]+$/.test(path)) {
      if (!authz("update")) return deny();
      this.roles[path.split("/").pop() ?? ""] = body;
      return ok();
    } else if (/^auth\/approle\/role\/[^/]+\/role-id$/.test(path))
      return authz("read") ? ok({ data: { role_id: `id-of-${path.split("/")[3]}` } }) : deny();
    else if (/^auth\/approle\/role\/[^/]+\/secret-id\/lookup$/.test(path)) {
      if (!authz("update")) return deny();
      return body.secret_id === this.secretIDs[path.split("/")[3] ?? ""] ? ok({ data: {} }) : ok();
    } else if (/^auth\/approle\/role\/[^/]+\/custom-secret-id$/.test(path)) {
      if (!authz("update")) return deny();
      const name = path.split("/")[3] ?? "";
      this.secretIDs[name] = body.secret_id;
      this.secretsCreated[name] = (this.secretsCreated[name] ?? 0) + 1;
      res = ok({ data: {} });
    } else if (path === "auth/approle/login") {
      const name = String(body.role_id).replace("id-of-", "");
      expect(body.secret_id).toBe(this.secretIDs[name]);
      this.tokensCreated++;
      const clientTok =
        name === "kabiro-environments" ? "scoped-application-token" : `${name}-token`;
      this.tokens[clientTok] = name;
      return ok({ auth: { client_token: clientTok } });
    } else if (path === "auth/token/renew-self") {
      expect(tok).toBe("scoped-application-token");
      return ok();
    } else if (path === "auth/token/revoke-self") {
      if (tok === "bootstrap-root-token") this.rootActive = false;
      else if (!authz("update")) return deny();
      delete this.tokens[tok];
      res = ok();
    } else throw new Error(`Unexpected endpoint: ${path}`);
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

const rdText = (dir: string, name: string) => readFile(resolve(dir, name), "utf8");
const rdLogin = async (dir: string, name: string) =>
  JSON.parse(await rdText(dir, name)) as { role_id: string; secret_id: string };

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
      const res = await bootstrapOpenBao({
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
      expect(adminPolicy).not.toMatch(/sys\/mounts|kabiro-admin|snapshot/);
      expect(bao.roles["kabiro-backup"]).toMatchObject({
        token_no_default_policy: true,
        token_max_ttl: "2h",
      });
      expect(res.backup).toEqual(await rdLogin(input.directory, "kabiro-backup-login.json"));

      bao.sealed = true;
      bao.calls.length = 0;
      expect((await bootstrapOpenBao(input)).backup).toEqual(res.backup);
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
    await expect(bootstrapOpenBao(input)).rejects.toThrow("Response lost");
    await bootstrapOpenBao(input);
    expect(kind === "root-revoke" ? bao.tokensCreated : bao.secretsCreated[kind]).toBe(1);
    expect([bao.initializedCount, bao.rootActive]).toEqual([1, false]);
  }),
);

test("policy upgrades, lost upgrade responses, and missing backup login recover via admin without root", () =>
  fx(async (input, bao) => {
    const first = await bootstrapOpenBao(input);
    await writeFile(resolve(input.directory, "kabiro-policy-version"), "older-policy");
    bao.policies = {};
    bao.roles = {};
    bao.lose = "sys/policies/acl/kabiro-backup";
    await expect(bootstrapOpenBao(input)).rejects.toThrow("Response lost");
    expect(bao.tokens["kabiro-admin-token"]).toBeUndefined();
    expect((await bootstrapOpenBao(input)).backup).toEqual(first.backup);
    expect(await rdText(input.directory, "kabiro-policy-version")).toBe(openBaoPolicyVersion);
    expect(bao.secretsCreated).toEqual({
      "kabiro-environments": 1,
      "kabiro-backup": 1,
      "kabiro-admin": 1,
    });

    await rm(resolve(input.directory, "kabiro-backup-login.json"));
    bao.calls.length = 0;
    expect((await bootstrapOpenBao(input)).backup).toEqual(first.backup);
    expect([bao.secretsCreated["kabiro-backup"], bao.tokens["kabiro-admin-token"]]).toEqual([
      1,
      undefined,
    ]);
    expect(bao.calls.some((c) => /generate-root|sys\/mounts|sys\/auth$/.test(c))).toBe(false);
  }));

test("missing admin, lost init, refused login, nonrenewable token, and reset store behave safely", async () => {
  await fx(async (input, bao) => {
    await bootstrapOpenBao(input);
    await rm(resolve(input.directory, "kabiro-admin-login.json"));
    await writeFile(resolve(input.directory, "kabiro-policy-version"), "older-policy");
    bao.calls.length = 0;
    await expect(bootstrapOpenBao(input)).rejects.toThrow("retained administrator AppRole");
    expect(bao.calls).toEqual(["sys/seal-status", "sys/health"]);
  });

  await fx(async (input, bao) => {
    bao.lose = "sys/init";
    await expect(bootstrapOpenBao(input)).rejects.toThrow("Response lost");
    await expect(bootstrapOpenBao(input)).rejects.toThrow("original unseal material");
    expect(bao.initializedCount).toBe(1);
  });

  await fx(async (input, bao) => {
    await bootstrapOpenBao(input);
    await writeFile(resolve(input.directory, "kabiro-policy-version"), "older-policy");
    bao.reject = "auth/approle/login";
    await expect(bootstrapOpenBao(input)).rejects.toThrow("returned HTTP 403");

    await writeFile(resolve(input.directory, "kabiro-policy-version"), openBaoPolicyVersion);
    bao.reject = "auth/token/renew-self";
    await bootstrapOpenBao(input);
    expect(bao.tokensCreated).toBe(2);

    bao.initialized = false;
    bao.reject = null;
    await expect(bootstrapOpenBao(input)).rejects.toThrow("retained keys were preserved");
  });
});
