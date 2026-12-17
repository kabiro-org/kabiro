import type { ForgeRepository } from "./contracts";
import {
  basicAuth,
  boundedJson,
  collectPages,
  createForgeTransport,
  nullOnNotFound,
  onNotFound,
  RESTRICTED_ACCOUNT_PATCH,
  repositoryPath,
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

function readRun(raw: RawRun): PublicationRun {
  const { trigger_event, ...value } = raw;
  // On the pinned Forgejo, dispatch has an empty webhook event. The trigger is authoritative.
  return { ...value, event: trigger_event === "workflow_dispatch" ? trigger_event : value.event };
}

const TOKEN_SCOPES = {
  git: "read:repository",
  publish: "write:package",
  packages: "read:package",
} as const;

// Native Forgejo publication and machine access. No consumer endpoints are accepted.
export function createForgejoReleases(options: {
  apiURL: string;
  token: string;
  adminToken?: string;
  fetch?: typeof fetch;
}) {
  const origin = new URL("/", options.apiURL);
  const send = options.fetch ?? fetch;
  const makeTransport = (token: string) =>
    createForgeTransport({
      apiURL: options.apiURL,
      token,
      timeoutMs: 15_000,
      formatError: (status) => `Forgejo publication operation failed (${status})`,
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
  const transport = makeTransport(options.token);
  const adminTransport = options.adminToken ? makeTransport(options.adminToken) : undefined;
  const admin = () => {
    if (!adminTransport) throw new Error("Forgejo machine access administration is unavailable");
    return adminTransport;
  };
  const requireFound = <T>(fn: () => Promise<T>, message: string): Promise<T> =>
    onNotFound(fn, () => {
      throw new Error(message);
    });

  const pages = (path: string) =>
    collectPages({
      overflowMessage: "Forgejo publication inventory exceeds its bound",
      async fetchPage(page) {
        const data = await requireFound(
          () =>
            transport.json<RawRun[] | { workflow_runs?: RawRun[] }>(
              `${path}${path.includes("?") ? "&" : "?"}limit=50&page=${page}`,
            ),
          "Forgejo publication inventory is unavailable",
        );
        return Array.isArray(data) ? data : (data?.workflow_runs ?? []);
      },
    });

  const fetchRegistry = async (urlPath: string, headers: Record<string, string>, err: string) => {
    const res = await send(new URL(urlPath, origin), {
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error(err);
    }
    return res;
  };

  async function ensurePackageOwner(owner: string) {
    if ((await nullOnNotFound(() => admin().response(`orgs/${segment(owner)}`))) === null)
      await admin().sendBody("orgs", "POST", {
        username: owner,
        visibility: "private",
        repo_admin_change_team_access: false,
      });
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
      (await pages(`${repositoryPath(repo)}/actions/runs?head_sha=${segment(sha)}`)).map(readRun),
    run: (repo: ForgeRepository, id: number) =>
      nullOnNotFound(async () =>
        readRun(await transport.json<RawRun>(`${repositoryPath(repo)}/actions/runs/${id}`)),
      ),
    async jobs(repo: ForgeRepository, label: string) {
      // This API expects all labels a runner offers, not a search intersection.
      const labels =
        label && label !== "kabiro-publication" ? `kabiro-publication,${label}` : label;
      return (
        (await requireFound(
          () =>
            transport.json<PublicationJob[] | null>(
              `${repositoryPath(repo)}/actions/runners/jobs${labels ? `?labels=${segment(labels)}` : ""}`,
            ),
          "Publication jobs are unavailable",
        )) ?? []
      );
    },
    async attestTask(repo: ForgeRepository, handle: string, expected: PublicationRun) {
      return (
        expected.status === "running" &&
        (await this.jobs(repo, "")).some((v) => v.handle === handle && v.status === "running")
      );
    },
    async ensureMachine(username: string, password: string) {
      const existing = await nullOnNotFound(() =>
        admin().json<{ id: number }>(`users/${segment(username)}`),
      );
      const account =
        existing ??
        (await admin().jsonBody<{ id: number }>("admin/users", "POST", {
          username,
          password,
          email: `${username}@kabiro.invalid`,
          restricted: true,
          must_change_password: false,
          send_notify: false,
          visibility: "private",
        }));
      await admin().sendBody(`admin/users/${segment(username)}`, "PATCH", {
        active: true,
        prohibit_login: false,
        ...RESTRICTED_ACCOUNT_PATCH,
      });
      return account.id;
    },
    async packageGrant(owner: string, username: string, write: boolean) {
      await ensurePackageOwner(owner);
      const route = `orgs/${segment(owner)}/teams`;
      const teams = await admin().json<Array<{ id: number; name: string }>>(`${route}?limit=50`);
      const name = write ? "Publishers" : "Readers";
      const team =
        teams.find((v) => v.name === name) ??
        (await admin().jsonBody<{ id: number; name: string }>(route, "POST", {
          name,
          permission: write ? "write" : "read",
          includes_all_repositories: false,
          can_create_org_repo: false,
          units: ["repo.packages"],
        }));
      await admin().sendBody(`teams/${team.id}/members/${segment(username)}`, "PUT");
    },
    async gitGrant(repo: ForgeRepository, username: string) {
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
      requireFound(
        () =>
          transport.jsonBody<{ id: number; sha1: string }>(
            `users/${segment(username)}/tokens`,
            "POST",
            {
              name,
              scopes: [TOKEN_SCOPES[scope]],
              ...(scope === "git" ? { repositories: [repo] } : {}),
            },
            { headers: { authorization: basicAuth(username, password) } },
          ),
        "Machine token was not confirmed",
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
      const rules = await requireFound(
        () =>
          transport.json<Array<{ name_pattern: string }>>(
            `${repositoryPath(repo)}/tag_protections`,
          ),
        "Release tag protection is unavailable",
      );
      if (!rules.some((v) => v.name_pattern === "v*"))
        await requireFound(
          () =>
            transport.sendBody(`${repositoryPath(repo)}/tag_protections`, "POST", {
              name_pattern: "v*",
              whitelist_usernames: [repo.owner],
              whitelist_teams: [],
            }),
          "Release tag protection was not confirmed",
        );
    },
    async ensureRelease(repo: ForgeRepository, version: string, sha: string, notes: string) {
      const tag = `v${version}`;
      await this.protectReleaseTags(repo);
      const existingTag = await nullOnNotFound(() =>
        transport.json<{ commit: { sha: string } }>(`${repositoryPath(repo)}/tags/${segment(tag)}`),
      );
      if (existingTag && existingTag.commit.sha !== sha)
        throw new Error("Existing version identifies another source commit");
      const existing = await nullOnNotFound(() =>
        transport.json<{ html_url: string }>(
          `${repositoryPath(repo)}/releases/tags/${segment(tag)}`,
        ),
      );
      if (existing !== null) return existing.html_url;
      const created = await requireFound(
        () =>
          transport.jsonBody<{ html_url: string }>(`${repositoryPath(repo)}/releases`, "POST", {
            tag_name: tag,
            target_commitish: sha,
            name: version,
            body: notes,
            draft: false,
            prerelease: false,
          }),
        "Native release was not confirmed",
      );
      return created.html_url;
    },
    versionExists: async (
      owner: string,
      name: string,
      version: string,
      type: "container" | "generic" = "container",
    ) =>
      (await nullOnNotFound(() =>
        admin().response(`packages/${segment(owner)}/${type}/${segment(name)}/${segment(version)}`),
      )) !== null,
    async genericFile(
      owner: string,
      name: string,
      version: string,
      filename: string,
      username: string,
      token: string,
    ) {
      const files = await requireFound(
        () =>
          transport.json<Array<{ name: string; sha256: string }>>(
            `packages/${segment(owner)}/generic/${segment(name)}/${segment(version)}/files`,
            { headers: { authorization: basicAuth(username, token) } },
          ),
        "Expected generic package is unavailable",
      );
      const file = files.find((v) => v.name === filename);
      if (!file || !/^[a-f0-9]{64}$/.test(file.sha256))
        throw new Error("Expected release file is unavailable");
      return `sha256:${file.sha256}`;
    },
    async manifest(owner: string, name: string, version: string, username: string, token: string) {
      const scope = `repository:${owner}/${name}:pull`;
      const auth = await fetchRegistry(
        `/v2/token?service=container_registry&scope=${segment(scope)}`,
        { authorization: basicAuth(username, token) },
        "Registry authentication was not confirmed",
      );
      const { token: bearer } = (await auth.json()) as { token: string };
      const res = await fetchRegistry(
        `/v2/${segment(owner)}/${segment(name)}/manifests/${segment(version)}`,
        {
          authorization: `Bearer ${bearer}`,
          accept:
            "application/vnd.oci.image.manifest.v1+json, application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.v2+json, application/vnd.docker.distribution.manifest.list.v2+json",
        },
        "Expected release artifact is unavailable",
      );
      const digest = res.headers.get("docker-content-digest");
      if (!digest) throw new Error("Registry manifest digest is unavailable");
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
