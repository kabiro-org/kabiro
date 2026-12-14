import { z } from "zod";
import {
  branchProtectionPath,
  collectPages,
  createForgeTransport,
  isNotFound,
  mapBounded,
  nullOnNotFound,
  posInt,
  RESTRICTED_ACCOUNT_PATCH,
  repositoryPath,
  segment,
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
const repositoryIdentitySchema = z.looseObject({
  private: z.boolean(),
  name: z.string(),
  owner: z.looseObject({ login: z.string() }),
});
const repositorySearchSchema = z.looseObject({ data: z.array(repositoryIdentitySchema) });
const orgListSchema = z.array(z.looseObject({ username: z.string() }));

export function forgeUsername(userID: string) {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(userID))
    throw new Error("Kabiro identity must be a UUID");
  return `kabiro-${userID.replaceAll("-", "").toLowerCase()}`;
}

// Native Forgejo administration is a separate infrastructure credential, never a user token.
export function createForgejoAccess(options: {
  apiURL: string;
  token: string;
  fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
}) {
  const transport = createForgeTransport({
    apiURL: options.apiURL,
    token: options.token,
    formatError: (status) => `Forge access operation failed with HTTP ${status}`,
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });

  const readAccount = async (username: string) =>
    (await nullOnNotFound(() => transport.parse(`users/${segment(username)}`, accountSchema))) ??
    undefined;

  const listOrgs = (username: string) =>
    collectPages({
      overflowMessage: "Forge access inventory exceeds its bound",
      async fetchPage(page) {
        const result = await nullOnNotFound(() =>
          transport.parse(`users/${segment(username)}/orgs?limit=50&page=${page}`, orgListSchema),
        );
        if (!result) throw new Error("Forge access inventory is unavailable");
        return result;
      },
    });

  async function createAccountRecord(
    username: string,
    input: { userID: string; sourceID: number; email: string; name: string },
  ) {
    try {
      return await transport.parseBody(
        "admin/users",
        "POST",
        {
          username,
          email: input.email,
          full_name: input.name,
          source_id: input.sourceID,
          login_name: input.userID,
          restricted: true,
          must_change_password: false,
          send_notify: false,
          visibility: "private",
        },
        accountSchema,
      );
    } catch (cause) {
      const existing = await readAccount(username);
      if (existing) return existing;
      if (isNotFound(cause)) throw new Error("Forge administration is unavailable");
      throw cause;
    }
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
      const observed = await transport.parseBody(
        `admin/users/${segment(username)}`,
        "PATCH",
        {
          source_id: input.sourceID,
          login_name: input.userID,
          full_name: input.name,
          active,
          prohibit_login: !input.enabled,
          hide_email: true,
          ...RESTRICTED_ACCOUNT_PATCH,
        },
        accountSchema,
      );
      return observed.id;
    },
    async removeAlternativeGrants(
      userID: string,
      allowed: readonly { owner: string; name: string }[] = [],
    ) {
      const username = forgeUsername(userID);
      const person = await readAccount(username);
      if (!person) return;
      const orgs = await listOrgs(username);
      await mapBounded(orgs, 6, (org) =>
        transport.deleteOptional(`orgs/${segment(org.username)}/members/${segment(username)}`),
      );
      // Inventory first. Removing grants while paging changes the result offsets.
      const repositories = await collectPages({
        overflowMessage: "Forge repository grants exceed their inventory bound",
        fetchPage: async (page) =>
          (
            await transport.parse(
              `repos/search?uid=${person.id}&private=true&limit=50&page=${page}`,
              repositorySearchSchema,
            )
          ).data,
      });
      const toRemove = [];
      for (const repo of repositories) {
        if (repo.owner.login === username)
          throw new Error("Kabiro identities must not own native repositories");
        if (!allowed.some((g) => g.owner === repo.owner.login && g.name === repo.name)) {
          toRemove.push(repo);
        }
      }
      await mapBounded(toRemove, 6, (repo) =>
        transport.deleteOptional(
          `${repositoryPath({ owner: repo.owner.login, name: repo.name })}/collaborators/${segment(username)}`,
        ),
      );
    },
    async repositoryGrant(owner: string, repository: string, userID: string, enabled: boolean) {
      const path = `${repositoryPath({ owner, name: repository })}/collaborators/${segment(forgeUsername(userID))}`;
      if (enabled) {
        await transport.response(path, {
          method: "PUT",
          body: JSON.stringify({ permission: "write" }),
        });
      } else {
        await transport.deleteOptional(path);
      }
    },
    async protectBranch(input: {
      owner: string;
      repository: string;
      branch: string;
      writers: readonly string[];
      merger: string;
      protectedFiles?: string;
    }) {
      const repo = { owner: input.owner, name: input.repository };
      const endpoint = branchProtectionPath(repo, input.branch);
      const existing = await nullOnNotFound(() => transport.json(endpoint, { method: "GET" }));
      await transport.jsonBody(
        existing === null ? branchProtectionPath(repo) : endpoint,
        existing === null ? "POST" : "PATCH",
        {
          rule_name: input.branch,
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
        },
      );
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
