import type { ForgeRepository } from "./contracts";
import {
  actionsPath,
  createForgeTransport,
  type ForgeClientOptions,
  nullOnNotFound,
  repositoryPath,
  segment,
} from "./forge-http";

const SCOPES = {
  git: "read:repository",
  publish: "write:package",
  packages: "read:package",
} as const;
const MANIFEST_ACCEPT =
  "application/vnd.oci.image.manifest.v1+json, application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.v2+json, application/vnd.docker.distribution.manifest.list.v2+json";
const RESTRICTED = {
  active: true,
  prohibit_login: false,
  admin: false,
  restricted: true,
  allow_create_organization: false,
  allow_git_hook: false,
  allow_import_local: false,
  max_repo_creation: 0,
  visibility: "private",
} as const;
const basic = (u: string, s: string) => `Basic ${Buffer.from(`${u}:${s}`).toString("base64")}`;

export function createForgejoReleases(
  options: ForgeClientOptions & { readonly adminToken?: string },
) {
  const http = createForgeTransport({
    ...options,
    timeoutMs: options.timeoutMs ?? 15_000,
    formatError: options.formatError ?? ((s) => `Forgejo publication operation failed (${s})`),
  });
  const auth = () => {
    if (!options.adminToken)
      throw new Error("Forgejo machine access administration is unavailable");
    return { authorization: `Bearer ${options.adminToken}` };
  };
  const init = (method = "GET", body?: unknown) => ({
    headers: auth(),
    method,
    ...(body !== undefined ? { body } : {}),
  });
  const admin = <T = unknown>(p: string, m = "GET", b?: unknown) => http.json<T>(p, init(m, b));
  const adminRes = (p: string, m = "GET", b?: unknown) => http.response(p, init(m, b));

  return {
    configuredAccess: Boolean(options.adminToken),
    dispatch: (repo: ForgeRepository, ref: string, id: string, version: string, owner: string) =>
      http.json<{ id: number; run_number: number; jobs: string[] }>(
        actionsPath(repo, "/workflows/kabiro-release.yml/dispatches"),
        {
          method: "POST",
          body: {
            ref,
            return_run_info: true,
            inputs: { kabiro_release_id: id, version, package_owner: owner },
          },
        },
      ),
    run: (repo: ForgeRepository, id: number) =>
      nullOnNotFound(() =>
        http.json<{ id: number; status: string; html_url: string }>(
          actionsPath(repo, `/runs/${id}`),
        ),
      ),
    async jobs(repo: ForgeRepository, label: string) {
      const l = label && label !== "kabiro-publication" ? `kabiro-publication,${label}` : label;
      const q = l ? `?labels=${segment(l)}` : "";
      return (
        (await http.json<Array<{ id: number; handle: string; status: string }> | null>(
          actionsPath(repo, `/runners/jobs${q}`),
        )) ?? []
      );
    },
    async ensureMachine(username: string, password: string) {
      const u = segment(username);
      const acct =
        (await nullOnNotFound(() => admin<{ id: number }>(`users/${u}`))) ??
        (await admin<{ id: number }>("admin/users", "POST", {
          username,
          password,
          email: `${username}@kabiro.invalid`,
          restricted: true,
          must_change_password: false,
          send_notify: false,
          visibility: "private",
        }));
      await adminRes(`admin/users/${u}`, "PATCH", RESTRICTED);
      return acct.id;
    },
    async packageGrant(owner: string, username: string, write: boolean) {
      const org = `orgs/${segment(owner)}`;
      if ((await nullOnNotFound(() => adminRes(org))) === null)
        await adminRes("orgs", "POST", {
          username: owner,
          visibility: "private",
          repo_admin_change_team_access: false,
        });
      const [route, name] = [`${org}/teams`, write ? "Publishers" : "Readers"];
      const team =
        (await admin<Array<{ id: number; name: string }>>(`${route}?limit=50`)).find(
          (v) => v.name === name,
        ) ??
        (await admin<{ id: number }>(route, "POST", {
          name,
          permission: write ? "write" : "read",
          includes_all_repositories: false,
          can_create_org_repo: false,
          units: ["repo.packages"],
        }));
      await adminRes(`teams/${team.id}/members/${segment(username)}`, "PUT");
    },
    gitGrant: async (repo: ForgeRepository, username: string) =>
      void (await adminRes(repositoryPath(repo, `/collaborators/${segment(username)}`), "PUT", {
        permission: "read",
      })),
    issueToken: (
      repo: ForgeRepository,
      username: string,
      password: string,
      scope: "git" | "packages" | "publish",
      name: string,
    ) =>
      http.json<{ id: number; sha1: string }>(`users/${segment(username)}/tokens`, {
        method: "POST",
        headers: { authorization: basic(username, password) },
        body: {
          name,
          scopes: [SCOPES[scope]],
          ...(scope === "git" ? { repositories: [repo] } : {}),
        },
      }),
    async revokeMachine(repo: ForgeRepository, owner: string, username: string) {
      const [headers, u] = [auth(), segment(username)];
      await Promise.all([
        http.del(repositoryPath(repo, `/collaborators/${u}`), { headers }),
        http.del(`orgs/${segment(owner)}/members/${u}`, { headers }),
      ]);
      await adminRes(`admin/users/${u}`, "PATCH", { active: false, prohibit_login: true });
    },
    async protectReleaseTags(repo: ForgeRepository) {
      const route = repositoryPath(repo, "/tag_protections");
      if (
        !(await http.json<Array<{ name_pattern: string }>>(route)).some(
          (v) => v.name_pattern === "v*",
        )
      )
        await http.response(route, {
          method: "POST",
          body: { name_pattern: "v*", whitelist_usernames: [repo.owner], whitelist_teams: [] },
        });
    },
    async ensureRelease(repo: ForgeRepository, version: string, sha: string, body: string) {
      const tag = `v${version}`;
      await this.protectReleaseTags(repo);
      const t = await nullOnNotFound(() =>
        http.json<{ commit: { sha: string } }>(repositoryPath(repo, `/tags/${segment(tag)}`)),
      );
      if (t && t.commit.sha !== sha)
        throw new Error("Existing version identifies another source commit");
      const cur = await nullOnNotFound(() =>
        http.json<{ html_url: string }>(repositoryPath(repo, `/releases/tags/${segment(tag)}`)),
      );
      if (cur) return cur.html_url;
      return (
        await http.json<{ html_url: string }>(repositoryPath(repo, "/releases"), {
          method: "POST",
          body: {
            tag_name: tag,
            target_commitish: sha,
            name: version,
            body,
            draft: false,
            prerelease: false,
          },
        })
      ).html_url;
    },
    async manifest(owner: string, name: string, version: string, username: string, token: string) {
      const { token: bearer } = await http.json<{ token: string }>(
        `/v2/token?service=container_registry&scope=${segment(`repository:${owner}/${name}:pull`)}`,
        { headers: { authorization: basic(username, token) } },
      );
      const res = await http.response(
        `/v2/${segment(owner)}/${segment(name)}/manifests/${segment(version)}`,
        {
          headers: { authorization: `Bearer ${bearer}`, accept: MANIFEST_ACCEPT },
        },
      );
      const digest = res.headers.get("docker-content-digest");
      if (!digest) {
        await res.body?.cancel();
        throw new Error("Registry manifest digest is unavailable");
      }
      const val = (await res.json()) as { config?: { mediaType?: string } };
      return { digest, helm: val.config?.mediaType === "application/vnd.cncf.helm.config.v1+json" };
    },
  };
}
