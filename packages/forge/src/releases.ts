import { createHash } from "node:crypto";
import { z } from "zod";
import type { ForgeRepository } from "./contracts";
import {
  basicAuth,
  collectPages,
  createAllow404Request,
  createForgeTransport,
  permissionSchema,
  RESTRICTED_ACCOUNT_PATCH,
  readBoundedResponseBytes,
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
const seg = encodeURIComponent;

// Native Forgejo publication and machine access. No consumer endpoints are accepted.
export function createForgejoReleases(options: {
  apiURL: string;
  token: string;
  adminToken?: string;
  fetch?: typeof fetch;
}) {
  const origin = new URL("/", options.apiURL);
  const send = options.fetch ?? fetch;
  const transport = createForgeTransport({
    apiURL: options.apiURL,
    token: options.token,
    timeoutMs: 15_000,
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
  const request = createAllow404Request(
    transport,
    (status) => `Forgejo publication operation failed (${status})`,
  );
  const repoPath = (repo: ForgeRepository) => `repos/${seg(repo.owner)}/${seg(repo.name)}`;
  const adminReq = (route: string, method = "GET", body?: unknown) => {
    if (!options.adminToken)
      throw new Error("Forgejo machine access administration is unavailable");
    return request(route, method, body, `Bearer ${options.adminToken}`);
  };
  const adminJson = async <T>(
    route: string,
    schema: z.ZodType<T>,
    method = "GET",
    body?: unknown,
  ) => schema.parse(await (await adminReq(route, method, body)).json());

  const pages = (route: string) =>
    collectPages({
      overflowMessage: "Forgejo publication inventory exceeds its bound",
      async fetchPage(page) {
        const res = await request(
          `${route}${route.includes("?") ? "&" : "?"}limit=50&page=${page}`,
        );
        if (!res.ok) throw new Error("Forgejo publication inventory is unavailable");
        const data = await res.json();
        return z.array(z.unknown()).parse(Array.isArray(data) ? data : (data?.workflow_runs ?? []));
      },
    });

  async function verifyReleaseMatch(
    repo: ForgeRepository,
    tag: string,
    expected: { version: string; sha: string; notes: string },
    rawRelease: unknown,
    opts: { requireTagOk?: boolean; mismatchMessage: string },
  ) {
    const value = releaseRecordSchema.parse(rawRelease);
    const tagRes = await request(`${repoPath(repo)}/tags/${tag}`);
    if (opts.requireTagOk && !tagRes.ok) throw new Error("Release tag readback is unavailable");
    const actual = tagCommitSchema.parse(await tagRes.json());
    if (
      actual.commit.sha !== expected.sha ||
      value.draft ||
      value.name !== expected.version ||
      value.body !== expected.notes
    )
      throw new Error(opts.mismatchMessage);
    return value.html_url;
  }

  return {
    configuredAccess: Boolean(options.adminToken),
    async dispatch(repo: ForgeRepository, sha: string, id: string, version: string, owner: string) {
      const res = await request(
        `${repoPath(repo)}/actions/workflows/kabiro-release.yml/dispatches`,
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
      (await pages(`${repoPath(repo)}/actions/runs?head_sha=${sha}`)).map(readRun),
    async run(repo: ForgeRepository, id: number) {
      const res = await request(`${repoPath(repo)}/actions/runs/${id}`);
      return res.ok ? readRun(await res.json()) : null;
    },
    async jobs(repo: ForgeRepository, label: string) {
      // This API expects all labels a runner offers, not a search intersection.
      const labels =
        label && label !== "kabiro-publication" ? `kabiro-publication,${label}` : label;
      const res = await request(
        `${repoPath(repo)}/actions/runners/jobs${labels ? `?labels=${seg(labels)}` : ""}`,
      );
      if (!res.ok) throw new Error("Publication jobs are unavailable");
      return (
        z
          .array(jobSchema)
          .nullable()
          .parse(await res.json()) ?? []
      );
    },
    async attestTask(repo: ForgeRepository, handle: string, expected: PublicationRun) {
      const current = (await this.jobs(repo, "")).find(
        (v) => v.handle === handle && v.status === "running",
      );
      if (!current?.task_id) return false;
      const running = z
        .array(taskSchema)
        .parse(await pages(`${repoPath(repo)}/actions/tasks?status=running`))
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
      const userRoute = `users/${seg(username)}`;
      let res = await adminReq(userRoute);
      if (res.status === 404) {
        await adminReq("admin/users", "POST", {
          username,
          password,
          email: `${username}@kabiro.invalid`,
          restricted: true,
          must_change_password: false,
          send_notify: false,
          visibility: "private",
        });
        res = await adminReq(userRoute);
      }
      const account = userSchema.parse(await res.json());
      if (
        account.login !== username ||
        account.email !== `${username}@kabiro.invalid` ||
        account.is_admin ||
        account.source_id !== 0 ||
        !account.restricted
      )
        throw new Error("Existing native identity is not the intended restricted Kabiro machine");
      const configured = await adminJson(
        `admin/users/${seg(username)}`,
        z.looseObject({ is_admin: z.boolean(), restricted: z.boolean() }),
        "PATCH",
        { active: true, prohibit_login: false, ...RESTRICTED_ACCOUNT_PATCH },
      );
      if (configured.is_admin || !configured.restricted)
        throw new Error("Machine account restriction was not confirmed");
      return account.id;
    },
    async ensurePackageOwner(owner: string) {
      const orgRoute = `orgs/${seg(owner)}`;
      if ((await adminReq(orgRoute)).status === 404)
        await adminReq("orgs", "POST", {
          username: owner,
          visibility: "private",
          repo_admin_change_team_access: false,
        });
      const org = await adminJson(
        orgRoute,
        z.looseObject({ username: z.string(), visibility: z.string() }),
      );
      if (org.username !== owner || org.visibility !== "private")
        throw new Error("Private package owner was not confirmed");
    },
    async packageGrant(owner: string, username: string, write: boolean) {
      await this.ensurePackageOwner(owner);
      const route = `orgs/${seg(owner)}/teams`;
      const teams = await adminJson(`${route}?limit=50`, z.array(teamSchema));
      const name = write ? "Publishers" : "Readers";
      const permission = write ? "write" : "read";
      const team =
        teams.find((v) => v.name === name) ??
        (await adminJson(route, teamSchema, "POST", {
          name,
          permission,
          includes_all_repositories: false,
          can_create_org_repo: false,
          units: ["repo.packages"],
        }));
      if (team.permission !== permission)
        throw new Error("Package team permission differs from intent");
      await adminReq(`teams/${team.id}/members/${seg(username)}`, "PUT");
      if ((await adminReq(`orgs/${seg(owner)}/members/${seg(username)}`)).status !== 204)
        throw new Error("Private package membership was not confirmed");
    },
    async gitGrant(repo: ForgeRepository, username: string) {
      const collab = `${repoPath(repo)}/collaborators/${seg(username)}`;
      await adminReq(collab, "PUT", { permission: "read" });
      if ((await adminJson(`${collab}/permission`, permissionSchema)).permission !== "read")
        throw new Error("Read-only repository grant was not confirmed");
    },
    async issueToken(
      repo: ForgeRepository,
      username: string,
      password: string,
      scope: "git" | "packages" | "publish",
      name: string,
    ) {
      const res = await request(
        `users/${seg(username)}/tokens`,
        "POST",
        {
          name,
          scopes: [TOKEN_SCOPES[scope]],
          ...(scope === "git" ? { repositories: [repo] } : {}),
        },
        basicAuth(username, password),
      );
      if (!res.ok) throw new Error("Machine token was not confirmed");
      return z.looseObject({ id: z.number(), sha1: z.string().min(1) }).parse(await res.json());
    },
    async revokeMachine(repo: ForgeRepository, owner: string, username: string) {
      // Remove current ACLs, not only the PAT. Existing OCI bearers must lose owner access too.
      const collab = `${repoPath(repo)}/collaborators/${seg(username)}`;
      const member = `orgs/${seg(owner)}/members/${seg(username)}`;
      await adminReq(collab, "DELETE");
      await adminReq(member, "DELETE");
      const grant = await adminReq(`${collab}/permission`);
      if (grant.ok && permissionSchema.parse(await grant.json()).permission !== "none")
        throw new Error("Repository revocation was not confirmed");
      if ((await adminReq(member)).status !== 404)
        throw new Error("Package membership revocation was not confirmed");
      await adminReq(`admin/users/${seg(username)}`, "PATCH", {
        active: false,
        prohibit_login: true,
      });
    },
    async protectReleaseTags(repo: ForgeRepository) {
      const res = await request(`${repoPath(repo)}/tag_protections`);
      if (!res.ok) throw new Error("Release tag protection is unavailable");
      const rule = z
        .array(
          z.looseObject({
            name_pattern: z.string(),
            whitelist_usernames: z.array(z.string()).nullable(),
            whitelist_teams: z.array(z.string()).nullable(),
          }),
        )
        .parse(await res.json())
        .find((v) => v.name_pattern === "v*");
      if (
        rule &&
        (JSON.stringify(rule.whitelist_usernames) !== JSON.stringify([repo.owner]) ||
          (rule.whitelist_teams?.length ?? 0) !== 0)
      )
        throw new Error("Release tag protection differs from Kabiro ownership");
      if (!rule) {
        const created = await request(`${repoPath(repo)}/tag_protections`, "POST", {
          name_pattern: "v*",
          whitelist_usernames: [repo.owner],
          whitelist_teams: [],
        });
        if (!created.ok) throw new Error("Release tag protection was not confirmed");
      }
    },
    async ensureRelease(repo: ForgeRepository, version: string, sha: string, notes: string) {
      const tag = `v${version}`;
      await this.protectReleaseTags(repo);
      const existingTag = await request(`${repoPath(repo)}/tags/${tag}`);
      if (existingTag.ok && tagCommitSchema.parse(await existingTag.json()).commit.sha !== sha)
        throw new Error("Existing version identifies another source commit");
      const existing = await request(`${repoPath(repo)}/releases/tags/${tag}`);
      if (existing.ok)
        return verifyReleaseMatch(repo, tag, { version, sha, notes }, await existing.json(), {
          mismatchMessage: "Existing release differs from immutable intent",
        });
      const res = await request(`${repoPath(repo)}/releases`, "POST", {
        tag_name: tag,
        target_commitish: sha,
        name: version,
        body: notes,
        draft: false,
        prerelease: false,
      });
      if (!res.ok) throw new Error("Native release was not confirmed");
      return verifyReleaseMatch(repo, tag, { version, sha, notes }, await res.json(), {
        requireTagOk: true,
        mismatchMessage: "Published source differs from the recorded intent",
      });
    },
    versionExists: async (
      owner: string,
      name: string,
      version: string,
      type: "container" | "generic" = "container",
    ) =>
      (await adminReq(`packages/${seg(owner)}/${type}/${seg(name)}/${seg(version)}`)).status !==
      404,
    async genericFile(
      owner: string,
      name: string,
      version: string,
      filename: string,
      username: string,
      token: string,
    ) {
      const res = await request(
        `packages/${seg(owner)}/generic/${seg(name)}/${seg(version)}/files`,
        "GET",
        undefined,
        basicAuth(username, token),
      );
      if (!res.ok) throw new Error("Expected generic package is unavailable");
      const file = z
        .array(z.looseObject({ name: z.string(), sha256: z.string().regex(/^[a-f0-9]{64}$/) }))
        .parse(await res.json())
        .find((v) => v.name === filename);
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
        `/v2/token?service=container_registry&scope=${seg(`repository:${owner}/${name}:pull`)}`,
        { authorization: basicAuth(username, token) },
        "Registry authentication was not confirmed",
      );
      const { token: bearer } = z.looseObject({ token: z.string() }).parse(await auth.json());
      const res = await fetchRegistry(
        `/v2/${seg(owner)}/${seg(name)}/manifests/${seg(version)}`,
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
