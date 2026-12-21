import type { ForgeRepository } from "./contracts";
import {
  actionsPath,
  createForgeTransport,
  type ForgeClientOptions,
  type ForgeRequestInit,
  nullOnNotFound,
  onNotFound,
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
  const adminInit = () => {
    if (!options.adminToken)
      throw new Error("Forgejo machine access administration is unavailable");
    return { headers: { authorization: `Bearer ${options.adminToken}` } };
  };
  const aReq = (path: string, method = "GET", body?: unknown) =>
    transport.response(path, { ...adminInit(), method, ...(body !== undefined ? { body } : {}) });
  const aJson = <T>(path: string, method = "GET", body?: unknown) =>
    transport.json<T>(path, { ...adminInit(), method, ...(body !== undefined ? { body } : {}) });
  const must = <T>(path: string, msg: string, init?: ForgeRequestInit) =>
    onNotFound(
      () => transport.json<T>(path, init),
      () => {
        throw new Error(msg);
      },
    );
  const regRes = async (path: string, headers: Record<string, string>, err: string) => {
    const res = await transport.send(path, { headers });
    if (res.ok) return res;
    await res.body?.cancel().catch(() => {});
    throw new Error(err);
  };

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
        (await must<Array<{
          id: number;
          handle: string;
          name: string;
          task_id: number;
          runs_on: string[];
          status: string;
        }> | null>(
          actionsPath(repo, `/runners/jobs${labels ? `?labels=${segment(labels)}` : ""}`),
          "Publication jobs are unavailable",
        )) ?? []
      );
    },
    async ensureMachine(username: string, password: string) {
      const user = segment(username);
      const account =
        (await nullOnNotFound(() => aJson<{ id: number }>(`users/${user}`))) ??
        (await aJson<{ id: number }>("admin/users", "POST", {
          username,
          password,
          email: `${username}@kabiro.invalid`,
          restricted: true,
          must_change_password: false,
          send_notify: false,
          visibility: "private",
        }));
      await aReq(`admin/users/${user}`, "PATCH", RESTRICTED_PATCH);
      return account.id;
    },
    async packageGrant(owner: string, username: string, write: boolean) {
      const org = `orgs/${segment(owner)}`;
      if ((await nullOnNotFound(() => aReq(org))) === null)
        await aReq("orgs", "POST", {
          username: owner,
          visibility: "private",
          repo_admin_change_team_access: false,
        });
      const [route, name] = [`${org}/teams`, write ? "Publishers" : "Readers"];
      const teams = await aJson<Array<{ id: number; name: string }>>(`${route}?limit=50`);
      const team =
        teams.find((v) => v.name === name) ??
        (await aJson<{ id: number; name: string }>(route, "POST", {
          name,
          permission: write ? "write" : "read",
          includes_all_repositories: false,
          can_create_org_repo: false,
          units: ["repo.packages"],
        }));
      await aReq(`teams/${team.id}/members/${segment(username)}`, "PUT");
    },
    gitGrant: async (repo: ForgeRepository, username: string) =>
      void (await aReq(repositoryPath(repo, `/collaborators/${segment(username)}`), "PUT", {
        permission: "read",
      })),
    issueToken: (
      repo: ForgeRepository,
      username: string,
      password: string,
      scope: "git" | "packages" | "publish",
      name: string,
    ) =>
      must<{ id: number; sha1: string }>(
        `users/${segment(username)}/tokens`,
        "Machine token was not confirmed",
        {
          method: "POST",
          body: {
            name,
            scopes: [TOKEN_SCOPES[scope]],
            ...(scope === "git" ? { repositories: [repo] } : {}),
          },
          headers: { authorization: basicAuth(username, password) },
        },
      ),
    async revokeMachine(repo: ForgeRepository, owner: string, username: string) {
      const [init, user] = [adminInit(), segment(username)];
      await Promise.all([
        transport.del(repositoryPath(repo, `/collaborators/${user}`), init),
        transport.del(`orgs/${segment(owner)}/members/${user}`, init),
      ]);
      await aReq(`admin/users/${user}`, "PATCH", { active: false, prohibit_login: true });
    },
    async protectReleaseTags(repo: ForgeRepository) {
      const route = repositoryPath(repo, "/tag_protections");
      const rules = await must<Array<{ name_pattern: string }>>(
        route,
        "Release tag protection is unavailable",
      );
      if (!rules.some((v) => v.name_pattern === "v*"))
        await must(route, "Release tag protection was not confirmed", {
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
        await must<{ html_url: string }>(
          repositoryPath(repo, "/releases"),
          "Native release was not confirmed",
          {
            method: "POST",
            body: {
              tag_name: tag,
              target_commitish: sha,
              name: version,
              body: notes,
              draft: false,
              prerelease: false,
            },
          },
        )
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
      const files = await must<Array<{ name: string; sha256: string }>>(
        `packages/${segment(owner)}/generic/${segment(name)}/${segment(version)}/files`,
        "Expected generic package is unavailable",
        { headers: { authorization: basicAuth(username, token) } },
      );
      const file = files.find((v) => v.name === filename);
      if (!file?.sha256) throw new Error("Expected release file is unavailable");
      return `sha256:${file.sha256}`;
    },
    async manifest(owner: string, name: string, version: string, username: string, token: string) {
      const auth = await regRes(
        `/v2/token?service=container_registry&scope=${segment(`repository:${owner}/${name}:pull`)}`,
        { authorization: basicAuth(username, token) },
        "Registry authentication was not confirmed",
      );
      const { token: bearer } = (await auth.json()) as { token: string };
      const res = await regRes(
        `/v2/${segment(owner)}/${segment(name)}/manifests/${segment(version)}`,
        { authorization: `Bearer ${bearer}`, accept: MANIFEST_ACCEPT },
        "Expected release artifact is unavailable",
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
