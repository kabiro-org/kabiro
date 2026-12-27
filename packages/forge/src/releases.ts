import type { ForgeRepository } from "./contracts";
import {
  actionsPath,
  createForgeTransport,
  type ForgeClientOptions,
  nullOnNotFound,
  repositoryPath,
  segment,
} from "./forge-http";

const TOKEN_SCOPES = {
  git: "read:repository",
  publish: "write:package",
  packages: "read:package",
} as const;
const MANIFEST_ACCEPT = [
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
].join(", ");
const RESTRICTED_PATCH = {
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
const basicAuth = (u: string, s: string) => `Basic ${Buffer.from(`${u}:${s}`).toString("base64")}`;

export function createForgejoReleases(
  options: ForgeClientOptions & { readonly adminToken?: string },
) {
  const transport = createForgeTransport({
    ...options,
    timeoutMs: options.timeoutMs ?? 15_000,
    formatError: options.formatError ?? ((s) => `Forgejo publication operation failed (${s})`),
  });
  const adminHeaders = () => {
    if (!options.adminToken)
      throw new Error("Forgejo machine access administration is unavailable");
    return { authorization: `Bearer ${options.adminToken}` };
  };
  const admin = <T = unknown>(path: string, method = "GET", body?: unknown) =>
    transport.json<T>(path, {
      headers: adminHeaders(),
      method,
      ...(body !== undefined ? { body } : {}),
    });
  const adminVoid = (path: string, method = "GET", body?: unknown) =>
    transport.response(path, {
      headers: adminHeaders(),
      method,
      ...(body !== undefined ? { body } : {}),
    });

  return {
    configuredAccess: Boolean(options.adminToken),
    dispatch: (repo: ForgeRepository, sha: string, id: string, version: string, owner: string) =>
      transport.json<{ id: number; run_number: number; jobs: string[] }>(
        actionsPath(repo, "/workflows/kabiro-release.yml/dispatches"),
        {
          method: "POST",
          body: {
            ref: sha,
            return_run_info: true,
            inputs: { kabiro_release_id: id, version, package_owner: owner },
          },
        },
      ),
    run: (repo: ForgeRepository, id: number) =>
      nullOnNotFound(() =>
        transport.json<{ id: number; status: string; html_url: string }>(
          actionsPath(repo, `/runs/${id}`),
        ),
      ),
    async jobs(repo: ForgeRepository, label: string) {
      const labels =
        label && label !== "kabiro-publication" ? `kabiro-publication,${label}` : label;
      return (
        (await transport.json<Array<{
          id: number;
          handle: string;
          name: string;
          task_id: number;
          runs_on: string[];
          status: string;
        }> | null>(
          actionsPath(repo, `/runners/jobs${labels ? `?labels=${segment(labels)}` : ""}`),
        )) ?? []
      );
    },
    async ensureMachine(username: string, password: string) {
      const user = segment(username);
      const account =
        (await nullOnNotFound(() => admin<{ id: number }>(`users/${user}`))) ??
        (await admin<{ id: number }>("admin/users", "POST", {
          username,
          password,
          email: `${username}@kabiro.invalid`,
          restricted: true,
          must_change_password: false,
          send_notify: false,
          visibility: "private",
        }));
      await adminVoid(`admin/users/${user}`, "PATCH", RESTRICTED_PATCH);
      return account.id;
    },
    async packageGrant(owner: string, username: string, write: boolean) {
      const org = `orgs/${segment(owner)}`;
      if ((await nullOnNotFound(() => adminVoid(org))) === null)
        await adminVoid("orgs", "POST", {
          username: owner,
          visibility: "private",
          repo_admin_change_team_access: false,
        });
      const [route, name] = [`${org}/teams`, write ? "Publishers" : "Readers"];
      const teams = await admin<Array<{ id: number; name: string }>>(`${route}?limit=50`);
      const team =
        teams.find((v) => v.name === name) ??
        (await admin<{ id: number; name: string }>(route, "POST", {
          name,
          permission: write ? "write" : "read",
          includes_all_repositories: false,
          can_create_org_repo: false,
          units: ["repo.packages"],
        }));
      await adminVoid(`teams/${team.id}/members/${segment(username)}`, "PUT");
    },
    gitGrant: async (repo: ForgeRepository, username: string) =>
      void (await adminVoid(repositoryPath(repo, `/collaborators/${segment(username)}`), "PUT", {
        permission: "read",
      })),
    issueToken: (
      repo: ForgeRepository,
      username: string,
      password: string,
      scope: "git" | "packages" | "publish",
      name: string,
    ) =>
      transport.json<{ id: number; sha1: string }>(`users/${segment(username)}/tokens`, {
        method: "POST",
        body: {
          name,
          scopes: [TOKEN_SCOPES[scope]],
          ...(scope === "git" ? { repositories: [repo] } : {}),
        },
        headers: { authorization: basicAuth(username, password) },
      }),
    async revokeMachine(repo: ForgeRepository, owner: string, username: string) {
      const [headers, user] = [adminHeaders(), segment(username)];
      await Promise.all([
        transport.del(repositoryPath(repo, `/collaborators/${user}`), { headers }),
        transport.del(`orgs/${segment(owner)}/members/${user}`, { headers }),
      ]);
      await adminVoid(`admin/users/${user}`, "PATCH", { active: false, prohibit_login: true });
    },
    async protectReleaseTags(repo: ForgeRepository) {
      const route = repositoryPath(repo, "/tag_protections");
      const rules = await transport.json<Array<{ name_pattern: string }>>(route);
      if (!rules.some((v) => v.name_pattern === "v*"))
        await transport.response(route, {
          method: "POST",
          body: { name_pattern: "v*", whitelist_usernames: [repo.owner], whitelist_teams: [] },
        });
    },
    async ensureRelease(repo: ForgeRepository, version: string, sha: string, notes: string) {
      const tag = `v${version}`;
      await this.protectReleaseTags(repo);
      const existingTag = await nullOnNotFound(() =>
        transport.json<{ commit: { sha: string } }>(repositoryPath(repo, `/tags/${segment(tag)}`)),
      );
      if (existingTag && existingTag.commit.sha !== sha)
        throw new Error("Existing version identifies another source commit");
      const existing = await nullOnNotFound(() =>
        transport.json<{ html_url: string }>(
          repositoryPath(repo, `/releases/tags/${segment(tag)}`),
        ),
      );
      if (existing !== null) return existing.html_url;
      return (
        await transport.json<{ html_url: string }>(repositoryPath(repo, "/releases"), {
          method: "POST",
          body: {
            tag_name: tag,
            target_commitish: sha,
            name: version,
            body: notes,
            draft: false,
            prerelease: false,
          },
        })
      ).html_url;
    },
    async genericFile(
      owner: string,
      name: string,
      version: string,
      filename: string,
      username: string,
      token: string,
    ) {
      const files = await transport.json<Array<{ name: string; sha256: string }>>(
        `packages/${segment(owner)}/generic/${segment(name)}/${segment(version)}/files`,
        { headers: { authorization: basicAuth(username, token) } },
      );
      const file = files.find((v) => v.name === filename);
      if (!file?.sha256) throw new Error("Expected release file is unavailable");
      return `sha256:${file.sha256}`;
    },
    async manifest(owner: string, name: string, version: string, username: string, token: string) {
      const { token: bearer } = await transport.json<{ token: string }>(
        `/v2/token?service=container_registry&scope=${segment(`repository:${owner}/${name}:pull`)}`,
        { headers: { authorization: basicAuth(username, token) } },
      );
      const res = await transport.response(
        `/v2/${segment(owner)}/${segment(name)}/manifests/${segment(version)}`,
        { headers: { authorization: `Bearer ${bearer}`, accept: MANIFEST_ACCEPT } },
      );
      const digest = res.headers.get("docker-content-digest");
      if (!digest) {
        await res.body?.cancel();
        throw new Error("Registry manifest digest is unavailable");
      }
      const value = (await res.json()) as { config?: { mediaType?: string } };
      return {
        digest,
        helm: value.config?.mediaType === "application/vnd.cncf.helm.config.v1+json",
      };
    },
  };
}
