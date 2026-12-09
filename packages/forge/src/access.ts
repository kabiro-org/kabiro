import { z } from "zod";
import {
  collectPages,
  createAllow404Request,
  createForgeTransport,
  permissionSchema,
  posInt,
  RESTRICTED_ACCOUNT_PATCH,
} from "./forge-http";

const accountSchema = z.looseObject({
  id: posInt,
  login: z.string(),
  login_name: z.string(),
  source_id: z.int(),
  active: z.boolean(),
  prohibit_login: z.boolean(),
  is_admin: z.boolean(),
  restricted: z.boolean(),
});
const protectionSchema = z.looseObject({
  rule_name: z.string(),
  enable_push: z.boolean(),
  enable_push_whitelist: z.boolean(),
  push_whitelist_usernames: z.array(z.string()).nullable(),
  push_whitelist_teams: z.array(z.string()).nullable(),
  push_whitelist_deploy_keys: z.boolean(),
  enable_merge_whitelist: z.boolean(),
  merge_whitelist_usernames: z.array(z.string()).nullable(),
  merge_whitelist_teams: z.array(z.string()).nullable(),
  apply_to_admins: z.boolean(),
  protected_file_patterns: z.string().optional(),
});
const repositoryIdentitySchema = z.looseObject({
  private: z.boolean(),
  name: z.string(),
  owner: z.looseObject({ login: z.string() }),
});
const repositorySearchSchema = z.looseObject({ data: z.array(repositoryIdentitySchema) });
const seg = encodeURIComponent;

export function forgeUsername(userID: string) {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(userID))
    throw new Error("Kabiro identity must be a UUID");
  return `kabiro-${userID.replaceAll("-", "").toLowerCase()}`;
}

function isBranchProtectionConfirmed(
  observed: z.infer<typeof protectionSchema>,
  desired: {
    enable_push: boolean;
    enable_push_whitelist: boolean;
    push_whitelist_usernames: string[];
  },
  input: { branch: string; merger: string; protectedFiles?: string },
): boolean {
  return (
    observed.rule_name === input.branch &&
    observed.enable_push === desired.enable_push &&
    observed.enable_push_whitelist === desired.enable_push_whitelist &&
    JSON.stringify([...(observed.push_whitelist_usernames ?? [])].sort()) ===
      JSON.stringify(desired.push_whitelist_usernames) &&
    (observed.push_whitelist_teams?.length ?? 0) === 0 &&
    (observed.merge_whitelist_teams?.length ?? 0) === 0 &&
    !observed.push_whitelist_deploy_keys &&
    observed.enable_merge_whitelist &&
    JSON.stringify(observed.merge_whitelist_usernames) === JSON.stringify([input.merger]) &&
    observed.apply_to_admins &&
    (input.protectedFiles === undefined ||
      observed.protected_file_patterns === input.protectedFiles)
  );
}

// Native Forgejo administration is a separate infrastructure credential, never a user token.
export function createForgejoAccess(options: {
  apiURL: string;
  token: string;
  fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
}) {
  const request = createAllow404Request(
    createForgeTransport({
      apiURL: options.apiURL,
      token: options.token,
      ...(options.fetch ? { fetch: options.fetch } : {}),
    }),
    (status) => `Forge access operation failed with HTTP ${status}`,
  );
  const reqJson = async <T>(path: string, schema: z.ZodType<T>, method = "GET", body?: unknown) =>
    schema.parse(await (await request(path, method, body)).json());

  async function readAccount(username: string) {
    const res = await request(`users/${seg(username)}`);
    return res.status === 404 ? undefined : accountSchema.parse(await res.json());
  }
  const pages = (path: string) =>
    collectPages({
      overflowMessage: "Forge access inventory exceeds its bound",
      async fetchPage(page) {
        const res = await request(`${path}?limit=50&page=${page}`);
        if (res.status === 404) throw new Error("Forge access inventory is unavailable");
        return z.array(z.unknown()).parse(await res.json());
      },
    });

  async function createAccountRecord(
    username: string,
    input: { userID: string; sourceID: number; email: string; name: string },
  ) {
    try {
      const res = await request("admin/users", "POST", {
        username,
        email: input.email,
        full_name: input.name,
        source_id: input.sourceID,
        login_name: input.userID,
        restricted: true,
        must_change_password: false,
        send_notify: false,
        visibility: "private",
      });
      if (res.status === 404) throw new Error("Forge administration is unavailable");
      return accountSchema.parse(await res.json());
    } catch (cause) {
      const existing = await readAccount(username);
      if (!existing) throw cause;
      return existing;
    }
  }

  async function verifyRepositoryPermission(path: string, enabled: boolean) {
    const res = await request(`${path}/permission`);
    if (res.status === 404) {
      if (enabled) throw new Error("Forge repository grant is missing");
      return;
    }
    const { permission } = permissionSchema.parse(await res.json());
    if (enabled) {
      if (permission !== "write")
        throw new Error("Forge repository grant differs from Kabiro permission");
      return;
    }
    if (!["none", "", "read"].includes(permission))
      throw new Error("Forge repository grant differs from Kabiro permission");
    if (permission === "read")
      throw new Error("Forge repository retains an alternative read grant");
  }

  return {
    readAccount,
    async ensureAccount(input: {
      userID: string;
      sourceID: number;
      email: string;
      name: string;
      enabled: boolean;
      suspended?: boolean;
    }) {
      const username = forgeUsername(input.userID);
      let existing = await readAccount(username);
      if (!existing && !input.enabled && !input.suspended) return undefined;
      if (!existing) existing = await createAccountRecord(username, input);
      if (
        existing.login !== username ||
        existing.source_id !== input.sourceID ||
        existing.login_name !== input.userID
      )
        throw new Error("Forge identity differs from the recorded Kabiro identity");
      const active = input.enabled || input.suspended === true;
      const observed = await reqJson(`admin/users/${seg(username)}`, accountSchema, "PATCH", {
        source_id: input.sourceID,
        login_name: input.userID,
        full_name: input.name,
        active,
        prohibit_login: !input.enabled,
        hide_email: true,
        ...RESTRICTED_ACCOUNT_PATCH,
      });
      if (
        observed.active !== active ||
        observed.prohibit_login === input.enabled ||
        observed.is_admin ||
        !observed.restricted
      )
        throw new Error("Forge account prohibition was not confirmed");
      return observed.id;
    },
    async removeAlternativeGrants(
      userID: string,
      allowed: readonly { owner: string; name: string }[] = [],
    ) {
      const username = forgeUsername(userID);
      const person = await readAccount(username);
      if (!person) return;
      const orgs = z
        .array(z.looseObject({ username: z.string() }))
        .parse(await pages(`users/${seg(username)}/orgs`));
      for (const org of orgs)
        await request(`orgs/${seg(org.username)}/members/${seg(username)}`, "DELETE");
      if ((await pages(`users/${seg(username)}/orgs`)).length)
        throw new Error("Forge organization grants remain active");
      // Inventory first. Removing grants while paging changes the result offsets.
      const repositories = await collectPages({
        overflowMessage: "Forge repository grants exceed their inventory bound",
        fetchPage: async (page) =>
          (
            await reqJson(
              `repos/search?uid=${person.id}&private=true&limit=50&page=${page}`,
              repositorySearchSchema,
            )
          ).data,
      });
      for (const repo of repositories) {
        if (repo.owner.login === username)
          throw new Error("Kabiro identities must not own native repositories");
        if (allowed.some((g) => g.owner === repo.owner.login && g.name === repo.name)) continue;
        const path = `repos/${seg(repo.owner.login)}/${seg(repo.name)}/collaborators/${seg(username)}`;
        await request(path, "DELETE");
        const perm = await request(`${path}/permission`);
        if (perm.status !== 404 && repo.private) {
          if (!["none", ""].includes(permissionSchema.parse(await perm.json()).permission))
            throw new Error("Forge repository retains an unapproved grant");
        }
      }
    },
    async repositoryGrant(owner: string, repository: string, userID: string, enabled: boolean) {
      if (enabled) {
        const res = await request(`repos/${seg(owner)}/${seg(repository)}`);
        if (res.status === 404) throw new Error("Kabiro repository is missing");
        const observed = repositoryIdentitySchema.parse(await res.json());
        if (!observed.private || observed.name !== repository || observed.owner.login !== owner)
          throw new Error("Kabiro repository must have its exact private identity");
      }
      const path = `repos/${seg(owner)}/${seg(repository)}/collaborators/${seg(forgeUsername(userID))}`;
      await request(
        path,
        enabled ? "PUT" : "DELETE",
        enabled ? { permission: "write" } : undefined,
      );
      await verifyRepositoryPermission(path, enabled);
    },
    async protectBranch(input: {
      owner: string;
      repository: string;
      branch: string;
      writers: readonly string[];
      merger: string;
      protectedFiles?: string;
    }) {
      const path = `repos/${seg(input.owner)}/${seg(input.repository)}/branch_protections`;
      const desired = {
        enable_push: input.writers.length > 0,
        enable_push_whitelist: input.writers.length > 0,
        push_whitelist_usernames: [...input.writers].sort(),
        push_whitelist_teams: [],
        push_whitelist_deploy_keys: false,
        enable_merge_whitelist: true,
        merge_whitelist_usernames: [input.merger],
        merge_whitelist_teams: [],
        apply_to_admins: true,
        ...(input.protectedFiles !== undefined
          ? { protected_file_patterns: input.protectedFiles }
          : {}),
      };
      const rulePath = `${path}/${seg(input.branch)}`;
      const isNew = (await request(rulePath)).status === 404;
      try {
        await request(isNew ? path : rulePath, isNew ? "POST" : "PATCH", {
          ...desired,
          rule_name: input.branch,
        });
      } catch (cause) {
        if ((await request(rulePath)).status === 404) throw cause;
      }
      if (!isBranchProtectionConfirmed(await reqJson(rulePath, protectionSchema), desired, input))
        throw new Error("Forge branch writer protection was not confirmed");
    },
  };
}

// Served by Forgejo's native custom-public-assets handler, on the Forge origin.
// Top-level navigation also sends its SameSite=Lax browser cookie across origins.
export function forgeBrowserLogoutPage(kabiroURL: string) {
  const target = new URL(kabiroURL);
  if (target.username || target.password || !["http:", "https:"].includes(target.protocol))
    throw new Error("Kabiro logout destination is invalid");
  const destination = JSON.stringify(target.origin).replaceAll("<", "\\u003c");
  return `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="referrer" content="no-referrer"><title>Signing out</title>
<body><p role="status">Signing out of Git…</p>
<script type="module">
try {
  const response = await fetch('/user/logout', { method: 'POST', credentials: 'same-origin', cache: 'no-store' });
  if (!response.ok) throw new Error('Sign-out failed');
  const check = await fetch('/user/settings', { credentials: 'same-origin', cache: 'no-store' });
  if (new URL(check.url).pathname !== '/user/login') throw new Error('Sign-out is unconfirmed');
  location.replace(${destination});
} catch {
  document.querySelector('[role="status"]').textContent = 'Git sign-out could not be confirmed. Reload to retry.';
}
</script></body></html>`;
}
