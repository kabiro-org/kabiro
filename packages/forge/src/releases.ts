import { createHash } from "node:crypto";
import { z } from "zod";
import type { ForgeRepository } from "./contracts";
import {
  basicAuth,
  collectPages,
  createForgeTransport,
  isNotFound,
  nullOnNotFound,
  permissionSchema,
  RESTRICTED_ACCOUNT_PATCH,
  readBoundedResponseBytes,
  repositoryPath,
  segment,
} from "./forge-http";

const userSchema = z.looseObject({
  id: z.number(),
  login: z.string(),
  email: z.string(),
  is_admin: z.boolean(),
  source_id: z.number(),
  restricted: z.boolean(),
});
const runSchema = z.object({
  id: z.number(),
  index_in_repo: z.number(),
  commit_sha: z.string(),
  event: z.string(),
  trigger_event: z.string(),
  event_payload: z.string(),
  workflow_id: z.string(),
  status: z.string(),
  html_url: z.string(),
  trigger_user: z.looseObject({ login: z.string() }),
});
export type PublicationRun = Omit<z.output<typeof runSchema>, "trigger_event">;
function readRun(input: unknown): PublicationRun {
  const { trigger_event, ...value } = runSchema.parse(input);
  // On the pinned Forgejo, dispatch has an empty webhook event. The trigger is authoritative.
  return { ...value, event: trigger_event === "workflow_dispatch" ? trigger_event : value.event };
}
const jobSchema = z.looseObject({
  id: z.number(),
  handle: z.string(),
  name: z.string(),
  task_id: z.number(),
  runs_on: z.array(z.string()),
  status: z.string(),
});
const taskSchema = z.looseObject({
  id: z.number(),
  run_number: z.number(),
  head_sha: z.string(),
  event: z.string(),
  workflow_id: z.string(),
  status: z.string(),
});
const teamSchema = z.looseObject({ id: z.number(), name: z.string(), permission: z.string() });
const tagCommitSchema = z.looseObject({ commit: z.looseObject({ sha: z.string() }) });
const releaseRecordSchema = z.looseObject({
  html_url: z.string(),
  draft: z.boolean(),
  name: z.string(),
  body: z.string(),
});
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
  const formatError = (status: number) => `Forgejo publication operation failed (${status})`;
  const makeTransport = (token: string) =>
    createForgeTransport({
      apiURL: options.apiURL,
      token,
      timeoutMs: 15_000,
      formatError,
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
  const transport = makeTransport(options.token);
  const adminTransport = options.adminToken ? makeTransport(options.adminToken) : undefined;
  const admin = () => {
    if (!adminTransport) throw new Error("Forgejo machine access administration is unavailable");
    return adminTransport;
  };
  const sendBody = (
    t: ReturnType<typeof createForgeTransport>,
    path: string,
    method: string,
    body?: unknown,
  ) => t.response(path, { method, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const requireFound = async <T>(fn: () => Promise<T>, message: string): Promise<T> => {
    try {
      return await fn();
    } catch (cause) {
      if (isNotFound(cause)) throw new Error(message);
      throw cause;
    }
  };
  const pages = (path: string) =>
    collectPages({
      overflowMessage: "Forgejo publication inventory exceeds its bound",
      async fetchPage(page) {
        const data = await requireFound(
          () => transport.json(`${path}${path.includes("?") ? "&" : "?"}limit=50&page=${page}`),
          "Forgejo publication inventory is unavailable",
        );
        return z
          .array(z.unknown())
          .parse(
            Array.isArray(data)
              ? data
              : ((data as { workflow_runs?: unknown } | null)?.workflow_runs ?? []),
          );
      },
    });

  async function verifyReleaseMatch(
    repo: ForgeRepository,
    tag: string,
    expected: { version: string; sha: string; notes: string },
    rawRelease: unknown,
    mismatchMessage: string,
  ) {
    const value = releaseRecordSchema.parse(rawRelease);
    const actual = await requireFound(
      () => transport.parse(`${repositoryPath(repo)}/tags/${segment(tag)}`, tagCommitSchema),
      "Release tag readback is unavailable",
    );
    if (
      actual.commit.sha !== expected.sha ||
      value.draft ||
      value.name !== expected.version ||
      value.body !== expected.notes
    )
      throw new Error(mismatchMessage);
    return value.html_url;
  }

  async function ensurePackageOwner(owner: string) {
    const orgRoute = `orgs/${segment(owner)}`;
    if ((await nullOnNotFound(() => admin().response(orgRoute))) === null)
      await sendBody(admin(), "orgs", "POST", {
        username: owner,
        visibility: "private",
        repo_admin_change_team_access: false,
      });
    const org = await admin().parse(
      orgRoute,
      z.looseObject({ username: z.string(), visibility: z.string() }),
    );
    if (org.username !== owner || org.visibility !== "private")
      throw new Error("Private package owner was not confirmed");
  }

  return {
    configuredAccess: Boolean(options.adminToken),
    async dispatch(repo: ForgeRepository, sha: string, id: string, version: string, owner: string) {
      const res = await sendBody(
        transport,
        `${repositoryPath(repo)}/actions/workflows/kabiro-release.yml/dispatches`,
        "POST",
        {
          ref: sha,
          return_run_info: true,
          inputs: { kabiro_release_id: id, version, package_owner: owner },
        },
      );
      if (res.status !== 201) throw new Error("Forgejo did not confirm the publication run");
      return z
        .object({ id: z.number(), run_number: z.number(), jobs: z.array(z.string()) })
        .parse(await res.json());
    },
    runs: async (repo: ForgeRepository, sha: string) =>
      (await pages(`${repositoryPath(repo)}/actions/runs?head_sha=${segment(sha)}`)).map(readRun),
    run: (repo: ForgeRepository, id: number) =>
      nullOnNotFound(async () =>
        readRun(await transport.json(`${repositoryPath(repo)}/actions/runs/${id}`)),
      ),
    async jobs(repo: ForgeRepository, label: string) {
      // This API expects all labels a runner offers, not a search intersection.
      const labels =
        label && label !== "kabiro-publication" ? `kabiro-publication,${label}` : label;
      return (
        (await requireFound(
          () =>
            transport.parse(
              `${repositoryPath(repo)}/actions/runners/jobs${labels ? `?labels=${segment(labels)}` : ""}`,
              z.array(jobSchema).nullable(),
            ),
          "Publication jobs are unavailable",
        )) ?? []
      );
    },
    async attestTask(repo: ForgeRepository, handle: string, expected: PublicationRun) {
      const current = (await this.jobs(repo, "")).find(
        (v) => v.handle === handle && v.status === "running",
      );
      if (!current?.task_id) return false;
      const running = z
        .array(taskSchema)
        .parse(await pages(`${repositoryPath(repo)}/actions/tasks?status=running`))
        .find((v) => v.id === current.task_id);
      return Boolean(
        running &&
          running.run_number === expected.index_in_repo &&
          running.head_sha === expected.commit_sha &&
          running.workflow_id === expected.workflow_id &&
          running.event === "workflow_dispatch" &&
          expected.status === "running",
      );
    },
    async ensureMachine(username: string, password: string) {
      const userRoute = `users/${segment(username)}`;
      let account = await nullOnNotFound(() => admin().parse(userRoute, userSchema));
      if (!account) {
        await sendBody(admin(), "admin/users", "POST", {
          username,
          password,
          email: `${username}@kabiro.invalid`,
          restricted: true,
          must_change_password: false,
          send_notify: false,
          visibility: "private",
        });
        account = await admin().parse(userRoute, userSchema);
      }
      if (
        account.login !== username ||
        account.email !== `${username}@kabiro.invalid` ||
        account.is_admin ||
        account.source_id !== 0 ||
        !account.restricted
      )
        throw new Error("Existing native identity is not the intended restricted Kabiro machine");
      const configured = await admin().parseBody(
        `admin/users/${segment(username)}`,
        "PATCH",
        { active: true, prohibit_login: false, ...RESTRICTED_ACCOUNT_PATCH },
        z.looseObject({ is_admin: z.boolean(), restricted: z.boolean() }),
      );
      if (configured.is_admin || !configured.restricted)
        throw new Error("Machine account restriction was not confirmed");
      return account.id;
    },
    async packageGrant(owner: string, username: string, write: boolean) {
      await ensurePackageOwner(owner);
      const route = `orgs/${segment(owner)}/teams`;
      const teams = await admin().parse(`${route}?limit=50`, z.array(teamSchema));
      const name = write ? "Publishers" : "Readers";
      const permission = write ? "write" : "read";
      const team =
        teams.find((v) => v.name === name) ??
        (await admin().parseBody(
          route,
          "POST",
          {
            name,
            permission,
            includes_all_repositories: false,
            can_create_org_repo: false,
            units: ["repo.packages"],
          },
          teamSchema,
        ));
      if (team.permission !== permission)
        throw new Error("Package team permission differs from intent");
      await sendBody(admin(), `teams/${team.id}/members/${segment(username)}`, "PUT");
      if (
        (
          await nullOnNotFound(() =>
            admin().response(`orgs/${segment(owner)}/members/${segment(username)}`),
          )
        )?.status !== 204
      )
        throw new Error("Private package membership was not confirmed");
    },
    async gitGrant(repo: ForgeRepository, username: string) {
      const collab = `${repositoryPath(repo)}/collaborators/${segment(username)}`;
      await sendBody(admin(), collab, "PUT", { permission: "read" });
      if ((await admin().parse(`${collab}/permission`, permissionSchema)).permission !== "read")
        throw new Error("Read-only repository grant was not confirmed");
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
          transport.parseBody(
            `users/${segment(username)}/tokens`,
            "POST",
            {
              name,
              scopes: [TOKEN_SCOPES[scope]],
              ...(scope === "git" ? { repositories: [repo] } : {}),
            },
            z.looseObject({ id: z.number(), sha1: z.string().min(1) }),
            { headers: { authorization: basicAuth(username, password) } },
          ),
        "Machine token was not confirmed",
      ),
    async revokeMachine(repo: ForgeRepository, owner: string, username: string) {
      // Remove current ACLs, not only the PAT. Existing OCI bearers must lose owner access too.
      const collab = `${repositoryPath(repo)}/collaborators/${segment(username)}`;
      const member = `orgs/${segment(owner)}/members/${segment(username)}`;
      await admin().deleteOptional(collab);
      await admin().deleteOptional(member);
      const grant = await nullOnNotFound(() =>
        admin().parse(`${collab}/permission`, permissionSchema),
      );
      if (grant && grant.permission !== "none")
        throw new Error("Repository revocation was not confirmed");
      if ((await nullOnNotFound(() => admin().response(member))) !== null)
        throw new Error("Package membership revocation was not confirmed");
      await sendBody(admin(), `admin/users/${segment(username)}`, "PATCH", {
        active: false,
        prohibit_login: true,
      });
    },
    async protectReleaseTags(repo: ForgeRepository) {
      const rules = await requireFound(
        () =>
          transport.parse(
            `${repositoryPath(repo)}/tag_protections`,
            z.array(
              z.looseObject({
                name_pattern: z.string(),
                whitelist_usernames: z.array(z.string()).nullable(),
                whitelist_teams: z.array(z.string()).nullable(),
              }),
            ),
          ),
        "Release tag protection is unavailable",
      );
      const rule = rules.find((v) => v.name_pattern === "v*");
      if (
        rule &&
        (JSON.stringify(rule.whitelist_usernames) !== JSON.stringify([repo.owner]) ||
          (rule.whitelist_teams?.length ?? 0) !== 0)
      )
        throw new Error("Release tag protection differs from Kabiro ownership");
      if (!rule)
        await requireFound(
          () =>
            sendBody(transport, `${repositoryPath(repo)}/tag_protections`, "POST", {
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
        transport.parse(`${repositoryPath(repo)}/tags/${segment(tag)}`, tagCommitSchema),
      );
      if (existingTag && existingTag.commit.sha !== sha)
        throw new Error("Existing version identifies another source commit");
      const existing = await nullOnNotFound(() =>
        transport.json(`${repositoryPath(repo)}/releases/tags/${segment(tag)}`),
      );
      if (existing !== null)
        return verifyReleaseMatch(
          repo,
          tag,
          { version, sha, notes },
          existing,
          "Existing release differs from immutable intent",
        );
      const created = await requireFound(
        () =>
          transport.jsonBody(`${repositoryPath(repo)}/releases`, "POST", {
            tag_name: tag,
            target_commitish: sha,
            name: version,
            body: notes,
            draft: false,
            prerelease: false,
          }),
        "Native release was not confirmed",
      );
      return verifyReleaseMatch(
        repo,
        tag,
        { version, sha, notes },
        created,
        "Published source differs from the recorded intent",
      );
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
          transport.parse(
            `packages/${segment(owner)}/generic/${segment(name)}/${segment(version)}/files`,
            z.array(
              z.looseObject({ name: z.string(), sha256: z.string().regex(/^[a-f0-9]{64}$/) }),
            ),
            { headers: { authorization: basicAuth(username, token) } },
          ),
        "Expected generic package is unavailable",
      );
      const file = files.find((v) => v.name === filename);
      if (!file) throw new Error("Expected release file is unavailable");
      return `sha256:${file.sha256}`;
    },
    async manifest(owner: string, name: string, version: string, username: string, token: string) {
      const fetchRegistry = async (
        urlPath: string,
        headers: Record<string, string>,
        err: string,
      ) => {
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
      const auth = await fetchRegistry(
        `/v2/token?service=container_registry&scope=${segment(`repository:${owner}/${name}:pull`)}`,
        { authorization: basicAuth(username, token) },
        "Registry authentication was not confirmed",
      );
      const { token: bearer } = z.looseObject({ token: z.string() }).parse(await auth.json());
      const res = await fetchRegistry(
        `/v2/${segment(owner)}/${segment(name)}/manifests/${segment(version)}`,
        {
          authorization: `Bearer ${bearer}`,
          accept:
            "application/vnd.oci.image.manifest.v1+json, application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.v2+json, application/vnd.docker.distribution.manifest.list.v2+json",
        },
        "Expected release artifact is unavailable",
      );
      const bytes = await readBoundedResponseBytes(res, 4_194_304, "Registry manifest");
      const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
      if (res.headers.get("docker-content-digest") !== digest)
        throw new Error("Registry manifest digest mismatch");
      const value = z
        .looseObject({ config: z.looseObject({ mediaType: z.string() }).optional() })
        .parse(JSON.parse(Buffer.from(bytes).toString()));
      return {
        digest,
        helm: value.config?.mediaType === "application/vnd.cncf.helm.config.v1+json",
      };
    },
  };
}
