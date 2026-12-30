import { expect, spyOn, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import {
  adminPolicy,
  bootstrapOpenBao,
  openBaoPolicy,
  openBaoPolicyVersion,
  unsealOpenBao,
} from "./openbao-bootstrap";

const allowed = (policy: string, path: string, cap: string) =>
  [...policy.matchAll(/path "([^"]+)" \{ capabilities = \[([^\]]*)\] \}/g)].some(
    (m) => m[1] === path && m[2]?.includes(`"${cap}"`),
  );

type Input = Parameters<typeof bootstrapOpenBao>[0];

class Bao {
  initialized = false;
  sealed = true;
  rootActive = true;
  inits = 0;
  toks = 0;
  secrets: Record<string, number> = {};
  sids: Record<string, string> = {};
  policies: Record<string, string> = {};
  roles: Record<string, unknown> = {};
  tokens: Record<string, string> = {};
  mounts: Record<string, unknown> = {};
  auth: Record<string, unknown> = {};
  lose: string | null = null;
  reject: string | null = null;
  calls: string[] = [];

  fetch = async (url: URL, opts: RequestInit) => {
    const path = url.pathname.replace("/v1/", "");
    this.calls.push(path);
    if (path === this.reject) return new Response(null, { status: 403 });
    const body = (opts.body ? JSON.parse(String(opts.body)) : {}) as Record<string, string>;
    const tok = new Headers(opts.headers).get("X-Vault-Token") ?? "";
    const ok = (v?: unknown) =>
      v === undefined ? new Response(null, { status: 204 }) : Response.json(v);
    const deny = () => new Response(null, { status: 403 });
    const id = this.tokens[tok];
    const can = (cap: string) =>
      tok === "bootstrap-root-token"
        ? this.rootActive
        : id === "root" || (id === "kabiro-admin" && allowed(adminPolicy, path, cap));
    const allow = (cap: string, fn: () => unknown) => (can(cap) ? ok(fn()) : deny());
    const setRec = (rec: Record<string, unknown>, k: string, v: unknown) =>
      allow("update", () => void Reflect.set(rec, k, v));
    const routes: Record<string, () => Response> = {
      "sys/seal-status": () => ok({ initialized: this.initialized, sealed: this.sealed }),
      "sys/health": () => ok({ initialized: true, sealed: this.sealed }),
      "sys/init": () => {
        this.initialized = true;
        this.inits++;
        this.tokens["bootstrap-root-token"] = "root";
        return ok({ keys_base64: ["retained-unseal-key"], root_token: "bootstrap-root-token" });
      },
      "sys/unseal": () => {
        expect(body["key"]).toBe("retained-unseal-key");
        this.sealed = false;
        return ok();
      },
      "auth/token/lookup-self": () => (this.rootActive ? ok({ data: {} }) : deny()),
      "sys/mounts": () => allow("read", () => this.mounts),
      "sys/mounts/kabiro": () => setRec(this.mounts, "kabiro/", {}),
      "sys/auth": () => allow("read", () => this.auth),
      "sys/auth/approle": () => setRec(this.auth, "approle/", {}),
      "auth/approle/login": () => {
        const name = String(body["role_id"]).replace("id-of-", "");
        expect(body["secret_id"]).toBe(this.sids[name]);
        this.toks++;
        const ct = name === "kabiro-environments" ? "scoped-application-token" : `${name}-token`;
        this.tokens[ct] = name;
        return ok({ auth: { client_token: ct } });
      },
      "auth/token/renew-self": () => {
        expect(tok).toBe("scoped-application-token");
        return ok();
      },
      "auth/token/revoke-self": () => {
        if (tok === "bootstrap-root-token") this.rootActive = false;
        else if (!can("update")) return deny();
        delete this.tokens[tok];
        return ok();
      },
    };
    let res: Response | undefined = routes[path]?.();
    if (!res && path.startsWith("sys/policies/acl/"))
      res = setRec(this.policies, path.slice(17), body["policy"] ?? "");
    const m = !res ? path.match(/^auth\/approle\/role\/([^/]+)(?:\/(.+))?$/) : null;
    if (m) {
      const [, name = "", sub] = m;
      if (!sub) res = setRec(this.roles, name, body);
      else if (sub === "role-id")
        res = allow("read", () => ({ data: { role_id: `id-of-${name}` } }));
      else if (sub === "secret-id/lookup")
        res = allow("update", () =>
          body["secret_id"] === this.sids[name] ? { data: {} } : undefined,
        );
      else if (sub === "custom-secret-id")
        res = allow("update", () => {
          this.sids[name] = body["secret_id"] ?? "";
          this.secrets[name] = (this.secrets[name] ?? 0) + 1;
          return { data: {} };
        });
    }
    if (!res) throw new Error(`Unexpected endpoint: ${path}`);
    if (path === this.lose) {
      this.lose = null;
      throw new Error("Response lost after the native operation");
    }
    return res;
  };
}

async function fx(run: (input: Input, bao: Bao) => Promise<void>) {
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

const rd = (dir: string, name: string) => readFile(resolve(dir, name), "utf8");

test.each([false, true])(
  "credentials persist before root revocation (persistence failure=%s)",
  (fail) =>
    fx(async (input, bao) => {
      const snapshots: Record<string, string>[] = [];
      const onPersist = async () => {
        const names = (await readdir(input.directory)).filter((name) => !name.endsWith(".tmp"));
        const snapshot = Object.fromEntries(
          await Promise.all(names.map(async (name) => [name, await rd(input.directory, name)])),
        );
        if (snapshot["kabiro-login.json"]) {
          expect(snapshot["kabiro-admin-login.json"]).toBeDefined();
          expect(snapshot["kabiro-token"]).toBe("scoped-application-token");
          expect(snapshot["kabiro-policy-version"]).toBe(openBaoPolicyVersion);
          if (fail && bao.rootActive) throw new Error("Secret persistence failed");
        }
        snapshots.push(snapshot);
      };
      const bootstrap = () =>
        bootstrapOpenBao({
          ...input,
          onPersist,
          fetch: (url, options) => {
            if (url.pathname === "/v1/auth/token/revoke-self" && bao.rootActive) {
              const saved = snapshots.at(-1);
              expect(JSON.parse(saved?.["bootstrap.json"] ?? "null").root_token).toBe(
                "bootstrap-root-token",
              );
              expect(saved?.["kabiro-login.json"]).toBeDefined();
              expect(saved?.["kabiro-admin-login.json"]).toBeDefined();
            }
            return bao.fetch(url, options);
          },
        });
      if (fail) {
        await expect(bootstrap()).rejects.toThrow("Secret persistence failed");
        expect(bao.rootActive).toBe(true);
        expect(bao.calls).not.toContain("auth/token/revoke-self");
        await bootstrapOpenBao({ ...input, onPersist: async () => {} });
      } else {
        await bootstrap();
        expect(snapshots).toHaveLength(3);
        expect(JSON.parse(snapshots.at(-1)?.["bootstrap.json"] ?? "null").root_token).toBe("");
      }
      expect(bao.rootActive).toBe(false);
      expect((await readdir(input.directory)).some((name) => name.endsWith(".tmp"))).toBe(false);
    }),
);

test("first bootstrap configures roles/policies, timeouts, root revocation, and restart renewal", () =>
  fx(async (input, bao) => {
    const deadlines = new WeakMap<AbortSignal, number>();
    const sp = spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const sig = new AbortController().signal;
      deadlines.set(sig, ms);
      return sig;
    });
    const obs: Record<string, number | undefined> = {};
    try {
      expect(await unsealOpenBao(input)).toBe("uninitialized");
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
      expect(JSON.parse(await rd(input.directory, "bootstrap.json")).root_token).toBe("");
      expect(bao.policies).toEqual({
        "kabiro-environments": openBaoPolicy,
        "kabiro-admin": adminPolicy,
      });
      expect(adminPolicy).not.toMatch(/sys\/mounts|kabiro-admin|snapshot/);
      expect(await unsealOpenBao(input)).toBe("already-unsealed");
      bao.sealed = true;
      expect(await unsealOpenBao(input)).toBe("unsealed");
      bao.sealed = true;
      bao.calls.length = 0;
      await bootstrapOpenBao(input);
      expect([bao.inits, bao.secrets["kabiro-environments"], bao.toks]).toEqual([1, 1, 1]);
      expect(bao.calls.some((c) => /approle\/role|policies/.test(c))).toBe(false);
    } finally {
      sp.mockRestore();
    }
  }));

test.each([
  ["kabiro-environments", "auth/approle/role/kabiro-environments/custom-secret-id"],
  ["kabiro-admin", "auth/approle/role/kabiro-admin/custom-secret-id"],
  ["root-revoke", "auth/token/revoke-self"],
] as const)("interrupted initial bootstrap recovers after lost %s response", (kind, endpoint) =>
  fx(async (input, bao) => {
    bao.lose = endpoint;
    await expect(bootstrapOpenBao(input)).rejects.toThrow("Response lost");
    await bootstrapOpenBao(input);
    expect(kind === "root-revoke" ? bao.toks : bao.secrets[kind]).toBe(1);
    expect([bao.inits, bao.rootActive]).toEqual([1, false]);
  }),
);

test("policy upgrades and lost upgrade responses recover via admin without root", () =>
  fx(async (input, bao) => {
    await bootstrapOpenBao(input);
    await writeFile(resolve(input.directory, "kabiro-policy-version"), "older-policy");
    bao.policies = {};
    bao.roles = {};
    bao.calls.length = 0;
    bao.lose = "sys/policies/acl/kabiro-environments";
    await expect(bootstrapOpenBao(input)).rejects.toThrow("Response lost");
    expect(bao.tokens["kabiro-admin-token"]).toBeUndefined();
    await bootstrapOpenBao(input);
    expect(await rd(input.directory, "kabiro-policy-version")).toBe(openBaoPolicyVersion);
    expect(bao.secrets).toEqual({ "kabiro-environments": 1, "kabiro-admin": 1 });
    expect(bao.calls.some((c) => /generate-root|sys\/mounts|sys\/auth$/.test(c))).toBe(false);
  }));

test.each<[string, (input: Input, bao: Bao) => Promise<void>]>([
  [
    "missing admin",
    async (input, bao) => {
      await bootstrapOpenBao(input);
      await rm(resolve(input.directory, "kabiro-admin-login.json"));
      await writeFile(resolve(input.directory, "kabiro-policy-version"), "older-policy");
      bao.calls.length = 0;
      await expect(bootstrapOpenBao(input)).rejects.toThrow("retained administrator AppRole");
      expect(bao.calls).toEqual(["sys/seal-status", "sys/health"]);
    },
  ],
  [
    "lost init",
    async (input, bao) => {
      bao.lose = "sys/init";
      await expect(bootstrapOpenBao(input)).rejects.toThrow("Response lost");
      await expect(bootstrapOpenBao(input)).rejects.toThrow("original unseal material");
      expect(bao.inits).toBe(1);
    },
  ],
  [
    "refused login, nonrenewable token, and reset store",
    async (input, bao) => {
      await bootstrapOpenBao(input);
      await writeFile(resolve(input.directory, "kabiro-policy-version"), "older-policy");
      bao.reject = "auth/approle/login";
      await expect(bootstrapOpenBao(input)).rejects.toThrow("returned HTTP 403");
      await writeFile(resolve(input.directory, "kabiro-policy-version"), openBaoPolicyVersion);
      bao.reject = "auth/token/renew-self";
      await bootstrapOpenBao(input);
      expect(bao.toks).toBe(2);
      bao.initialized = false;
      bao.reject = null;
      await expect(bootstrapOpenBao(input)).rejects.toThrow("retained keys were preserved");
    },
  ],
])("failure safety: %s", (_name, scenario) => fx(scenario));
