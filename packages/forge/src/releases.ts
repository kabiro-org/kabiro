import type { ForgeRepository } from "./contracts";
import {
  basicAuth,
  boundedJson,
  collectPages,
  createForgeTransport,
  type ForgeClientOptions,
  nullOnNotFound,
  RESTRICTED_ACCOUNT_PATCH,
  repositoryPath,
  requireFound,
  segment,
} from "./forge-http";

export type PublicationRun = {
  id: number;
  index_in_repo: number;
  commit_sha: string;
  event: string;
  event_payload: string;
  workflow_id: string;
  status: string;
  html_url: string;
  trigger_user: { login: string };
};

type RawRun = PublicationRun & { trigger_event?: string };
type PublicationJob = {
  id: number;
  handle: string;
  name: string;
  task_id: number;
  runs_on: string[];
  status: string;
};

const readRun = ({ trigger_event, ...value }: RawRun): PublicationRun => ({
  ...value,
  // On the pinned Forgejo, dispatch has an empty webhook event. The trigger is authoritative.
  event: trigger_event === "workflow_dispatch" ? trigger_event : value.event,
});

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

// Native Forgejo publication and machine access. No consumer endpoints are accepted.
export function createForgejoReleases(
  options: ForgeClientOptions & { readonly adminToken?: string },
) {
  const makeTransport = (token: string) =>
    createForgeTransport({
      ...options,
      token,
      timeoutMs: options.timeoutMs ?? 15_000,
      formatError:
        options.formatError ?? ((status) => `Forgejo publication operation failed (${status})`),
    });
  const transport = makeTransport(options.token);
  const adminTransport = options.adminToken ? makeTransport(options.adminToken) : undefined;
  const admin = () => {
    if (!adminTransport) throw new Error("Forgejo machine access administration is unavailable");
    return adminTransport;
  };
  const reqJson = <T>(path: string, msg: string, init?: RequestInit) =>
    requireFound(() => transport.json<T>(path, init), msg);
  const reqJsonBody = <T>(path: string, payload: unknown, msg: string, init?: RequestInit) =>
    requireFound(() => transport.jsonBody<T>(path, "POST", payload, init), msg);

  async function registryResponse(urlPath: string, headers: Record<string, string>, err: string) {
    const res = await transport.send(urlPath, { headers });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error(err);
    }
    return res;
  }

  return {
    configuredAccess: Boolean(options.adminToken),
    async dispatch(repo: ForgeRepository, sha: string, id: string, version: string, owner: string) {
      const res = await transport.sendBody(
        `${repositoryPath(repo)}/actions/workflows/kabiro-release.yml/dispatches`,
        "POST",
        {
          ref: sha,
          return_run_info: true,
          inputs: { kabiro_release_id: id, version, package_owner: owner },
        },
      );
      if (res.status !== 201) throw new Error("Forgejo did not confirm the publication run");
      return (await res.json()) as { id: number; run_number: number; jobs: string[] };
    },
    runs: async (repo: ForgeRepository, sha: string) =>
      (
        await collectPages({
          overflowMessage: "Forgejo publication inventory exceeds its bound",
          async fetchPage(page) {
            const data = await reqJson<RawRun[] | { workflow_runs?: RawRun[] }>(
              `${repositoryPath(repo)}/actions/runs?head_sha=${segment(sha)}&limit=50&page=${page}`,
              "Forgejo publication inventory is unavailable",
            );
            return Array.isArray(data) ? data : (data?.workflow_runs ?? []);
          },
        })
      ).map(readRun),
    run: (repo: ForgeRepository, id: number) =>
      nullOnNotFound(async () =>
        readRun(await transport.json<RawRun>(`${repositoryPath(repo)}/actions/runs/${id}`)),
      ),
    async jobs(repo: ForgeRepository, label: string) {
      // This API expects all labels a runner offers, not a search intersection.
      const labels =
        label && label !== "kabiro-publication" ? `kabiro-publication,${label}` : label;
      return (
        (await reqJson<PublicationJob[] | null>(
          `${repositoryPath(repo)}/actions/runners/jobs${labels ? `?labels=${segment(labels)}` : ""}`,
          "Publication jobs are unavailable",
        )) ?? []
      );
    },
    async ensureMachine(username: string, password: string) {
      const a = admin();
      const user = segment(username);
      const account =
        (await nullOnNotFound(() => a.json<{ id: number }>(`users/${user}`))) ??
        (await a.jsonBody<{ id: number }>("admin/users", "POST", {
          username,
          password,
          email: `${username}@kabiro.invalid`,
          restricted: true,
          must_change_password: false,
          send_notify: false,
          visibility: "private",
        }));
      await a.sendBody(`admin/users/${user}`, "PATCH", {
        active: true,
        prohibit_login: false,
        ...RESTRICTED_ACCOUNT_PATCH,
      });
      return account.id;
    },
    async packageGrant(owner: string, username: string, write: boolean) {
      const a = admin();
      const org = `orgs/${segment(owner)}`;
      if ((await nullOnNotFound(() => a.response(org))) === null)
        await a.sendBody("orgs", "POST", {
          username: owner,
          visibility: "private",
          repo_admin_change_team_access: false,
        });
      const route = `${org}/teams`;
      const teams = await a.json<Array<{ id: number; name: string }>>(`${route}?limit=50`);
      const name = write ? "Publishers" : "Readers";
      const team =
        teams.find((v) => v.name === name) ??
        (await a.jsonBody<{ id: number; name: string }>(route, "POST", {
          name,
          permission: write ? "write" : "read",
          includes_all_repositories: false,
          can_create_org_repo: false,
          units: ["repo.packages"],
        }));
      await a.sendBody(`teams/${team.id}/members/${segment(username)}`, "PUT");
    },
    gitGrant: async (repo: ForgeRepository, username: string) => {
      await admin().sendBody(`${repositoryPath(repo)}/collaborators/${segment(username)}`, "PUT", {
        permission: "read",
      });
    },
    issueToken: (
      repo: ForgeRepository,
      username: string,
      password: string,
      scope: "git" | "packages" | "publish",
      name: string,
    ) =>
      reqJsonBody<{ id: number; sha1: string }>(
        `users/${segment(username)}/tokens`,
        {
          name,
          scopes: [TOKEN_SCOPES[scope]],
          ...(scope === "git" ? { repositories: [repo] } : {}),
        },
        "Machine token was not confirmed",
        { headers: { authorization: basicAuth(username, password) } },
      ),
    async revokeMachine(repo: ForgeRepository, owner: string, username: string) {
      // Remove current ACLs, not only the PAT. Existing OCI bearers must lose owner access too.
      const a = admin();
      const user = segment(username);
      await Promise.all([
        a.deleteOptional(`${repositoryPath(repo)}/collaborators/${user}`),
        a.deleteOptional(`orgs/${segment(owner)}/members/${user}`),
      ]);
      await a.sendBody(`admin/users/${user}`, "PATCH", { active: false, prohibit_login: true });
    },
    async protectReleaseTags(repo: ForgeRepository) {
      const route = `${repositoryPath(repo)}/tag_protections`;
      const rules = await reqJson<Array<{ name_pattern: string }>>(
        route,
        "Release tag protection is unavailable",
      );
      if (!rules.some((v) => v.name_pattern === "v*"))
        await requireFound(
          () =>
            transport.sendBody(route, "POST", {
              name_pattern: "v*",
              whitelist_usernames: [repo.owner],
              whitelist_teams: [],
            }),
          "Release tag protection was not confirmed",
        );
    },
    async ensureRelease(repo: ForgeRepository, version: string, sha: string, notes: string) {
      const base = repositoryPath(repo);
      const tag = `v${version}`;
      await this.protectReleaseTags(repo);
      const existingTag = await nullOnNotFound(() =>
        transport.json<{ commit: { sha: string } }>(`${base}/tags/${segment(tag)}`),
      );
      if (existingTag && existingTag.commit.sha !== sha)
        throw new Error("Existing version identifies another source commit");
      const existing = await nullOnNotFound(() =>
        transport.json<{ html_url: string }>(`${base}/releases/tags/${segment(tag)}`),
      );
      if (existing !== null) return existing.html_url;
      return (
        await reqJsonBody<{ html_url: string }>(
          `${base}/releases`,
          {
            tag_name: tag,
            target_commitish: sha,
            name: version,
            body: notes,
            draft: false,
            prerelease: false,
          },
          "Native release was not confirmed",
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
      const files = await reqJson<Array<{ name: string; sha256: string }>>(
        `packages/${segment(owner)}/generic/${segment(name)}/${segment(version)}/files`,
        "Expected generic package is unavailable",
        { headers: { authorization: basicAuth(username, token) } },
      );
      const file = files.find((v) => v.name === filename);
      if (!file || !/^[a-f0-9]{64}$/.test(file.sha256))
        throw new Error("Expected release file is unavailable");
      return `sha256:${file.sha256}`;
    },
    async manifest(owner: string, name: string, version: string, username: string, token: string) {
      const auth = await registryResponse(
        `/v2/token?service=container_registry&scope=${segment(`repository:${owner}/${name}:pull`)}`,
        { authorization: basicAuth(username, token) },
        "Registry authentication was not confirmed",
      );
      const { token: bearer } = (await auth.json()) as { token: string };
      const res = await registryResponse(
        `/v2/${segment(owner)}/${segment(name)}/manifests/${segment(version)}`,
        { authorization: `Bearer ${bearer}`, accept: MANIFEST_ACCEPT },
        "Expected release artifact is unavailable",
      );
      const digest = res.headers.get("docker-content-digest");
      if (!digest) {
        await res.body?.cancel();
        throw new Error("Registry manifest digest is unavailable");
      }
      const value = (await boundedJson(res, 4_194_304, "Registry manifest")) as {
        config?: { mediaType?: string };
      };
      return {
        digest,
        helm: value.config?.mediaType === "application/vnd.cncf.helm.config.v1+json",
      };
    },
  };
}
