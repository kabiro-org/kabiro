import { and, desc, eq, exists, sql as expression, gt, inArray, isNull, ne, or } from "drizzle-orm";
import { z } from "zod";
import { emergencyAdministratorID } from "#auth/policy";
import { activeSessionPolicyWhere } from "#auth/session-access";
import type { createDatabase } from "#db/client";
import {
  authSession,
  authUser,
  change,
  developmentWorkspace,
  project,
  projectMembership,
  runtimeAttempt,
  ticket,
  userSSHKey,
} from "#db/schema";
import { parseSystemContract } from "#domain/system-contract";
import { createForgejoClient } from "#forge/forge";
import { boundForgeRepositoryFromURL } from "#forge/repository";
import { CommandError } from "../../shared/command-error";
import { runBounded } from "../../shared/run-bounded";
import { createAccessController } from "./controller";

type Grant = {
  attemptID: string;
  channel: "app" | "ide";
  appChannel?: string;
  userID: string;
  sessionID?: string;
  sshKeyID?: string;
  expires: number;
  mode: "embedded" | "top-level";
};
type StoredGrant = Grant & { verified: boolean };

const STATIC_EXT_RE =
  /\.(?:js|mjs|cjs|ts|tsx|jsx|css|scss|less|wasm|map|svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|otf|eot|mp3|mp4|webm)$/i;
const STATIC_PATH_RE =
  /(?:^|\/)(?:@vite\/|@fs\/|@id\/|@react-refresh|node_modules\/|assets\/|__kabiro\/review-bridge\.js$)/;
const SUBRESOURCE_DESTS = new Set([
  "script",
  "style",
  "image",
  "font",
  "worker",
  "sharedworker",
  "serviceworker",
  "manifest",
  "audio",
  "video",
  "track",
]);

function isStaticSubresourceRequest(request: Request): boolean {
  if (
    (request.method !== "GET" && request.method !== "HEAD") ||
    request.headers.get("upgrade")?.toLowerCase() === "websocket"
  )
    return false;
  const dest = request.headers.get("sec-fetch-dest")?.toLowerCase();
  if (dest) {
    if (SUBRESOURCE_DESTS.has(dest)) return true;
    if (dest === "document" || dest === "iframe" || dest === "empty") return false;
  }
  try {
    const { pathname } = new URL(request.url);
    return STATIC_EXT_RE.test(pathname) || STATIC_PATH_RE.test(pathname);
  } catch {
    return false;
  }
}

export function readGrantCookies(request: Request, cookieName: string): string[] {
  const header = request.headers.get("cookie");
  if (!header) return [];
  const prefix = `${cookieName}=`;
  return header
    .split(";")
    .map((p) => p.trim())
    .filter((p) => p.startsWith(prefix) && p.length > prefix.length)
    .map((p) => p.slice(prefix.length));
}

export function buildGrantRedeemResponse(options: {
  url: URL;
  cookieName: string;
  accessToken: string;
  cookiePath: string;
  embedded: boolean;
  clearPaths?: readonly string[] | undefined;
  noStore?: boolean | undefined;
}): Response {
  const attrs = options.embedded
    ? "HttpOnly; SameSite=None; Secure; Partitioned"
    : `HttpOnly; SameSite=Lax${options.url.protocol === "https:" ? "; Secure" : ""}`;
  const headers = new Headers({
    location: options.url.toString(),
    "referrer-policy": "no-referrer",
    ...(options.noStore ? { "cache-control": "no-store" } : {}),
    "set-cookie": `${options.cookieName}=${options.accessToken}; Path=${options.cookiePath}; ${attrs}; Max-Age=28800`,
  });
  for (const path of options.clearPaths ?? [])
    headers.append("set-cookie", `${options.cookieName}=; Path=${path}; ${attrs}; Max-Age=0`);
  return new Response(null, { status: 302, headers });
}

function stripInternalAppPrefix(url: URL, attemptID: string, appChannel: string) {
  const prefixes = [
    `/runtime/${attemptID}/preview/${appChannel}`,
    ...(appChannel === "app" ? [`/runtime/${attemptID}/app`] : []),
  ];
  for (const p of prefixes) {
    if (url.pathname === p || url.pathname.startsWith(`${p}/`)) {
      url.pathname = url.pathname.slice(p.length) || "/";
      return;
    }
  }
}

const matchesScope = <T extends Grant>(
  g: T | undefined,
  attemptID: string,
  channel: "app" | "ide",
  appChannel: string,
): g is T =>
  Boolean(
    g &&
      g.attemptID === attemptID &&
      g.channel === channel &&
      (channel !== "app" || (g.appChannel ?? "app") === appChannel),
  );

export type RuntimeIdentityPolicy = {
  readonly companySignIn: boolean;
  readonly emergencyOnly: boolean;
};
export type RuntimeIdentityPolicyReader = () =>
  | Promise<RuntimeIdentityPolicy>
  | RuntimeIdentityPolicy;
export interface RuntimeAccessOptions {
  now?: () => number;
  policy?: RuntimeIdentityPolicyReader;
}

export function createGrantCache<T extends { expires: number }>(options: {
  maxGrants?: number;
  now?: () => number;
  onRevoke?: (token: string) => void;
}) {
  const grants = new Map<string, T>();
  const now = options.now ?? Date.now;
  const maxGrants = options.maxGrants ?? 4_096;
  const revoke = (token: string) => {
    grants.delete(token);
    options.onRevoke?.(token);
  };
  return {
    get: (token: string) => grants.get(token),
    has: (token: string) => {
      const g = grants.get(token);
      return Boolean(g && g.expires > now());
    },
    size: () => grants.size,
    entries: () => [...grants],
    values: () => grants.values(),
    issue(grant: T) {
      const t = now();
      for (const [token, g] of [...grants]) if (g.expires <= t) revoke(token);
      while (grants.size >= maxGrants) {
        const oldest = grants.keys().next().value;
        if (oldest === undefined) break;
        revoke(oldest);
      }
      const token = crypto.randomUUID();
      grants.set(token, grant);
      return token;
    },
    replace(oldToken: string, nextGrant: T) {
      if (!grants.delete(oldToken)) return undefined;
      const token = crypto.randomUUID();
      grants.set(token, nextGrant);
      return token;
    },
    revoke,
    revokeWhere(predicate: (grant: T) => boolean) {
      for (const [token, grant] of [...grants]) if (predicate(grant)) revoke(token);
    },
  };
}

export function createRuntimeAccess(
  database: ReturnType<typeof createDatabase>,
  onRevoke: (token: string) => void,
  options?: RuntimeAccessOptions,
) {
  const now = options?.now ?? Date.now;
  const cache = createGrantCache<StoredGrant>({ now, onRevoke });

  async function isGrantValid(
    grant: Grant,
    resolvedPolicy?: RuntimeIdentityPolicy,
  ): Promise<boolean> {
    if (grant.expires <= now() || (!grant.sshKeyID && !grant.sessionID)) return false;
    const currentPolicy = resolvedPolicy ?? (await options?.policy?.());
    if (currentPolicy?.emergencyOnly && grant.userID !== emergencyAdministratorID) return false;
    const db = database.db;
    const restricted =
      Boolean(currentPolicy?.companySignIn) && grant.userID !== emergencyAdministratorID;
    const credentialExists = grant.sshKeyID
      ? and(
          exists(
            db
              .select({ id: userSSHKey.id })
              .from(userSSHKey)
              .where(and(eq(userSSHKey.id, grant.sshKeyID), eq(userSSHKey.userId, grant.userID))),
          ),
          ...(restricted
            ? [
                exists(
                  db
                    .select({ id: authSession.id })
                    .from(authSession)
                    .where(
                      and(
                        eq(authSession.userId, grant.userID),
                        gt(authSession.expiresAt, expression`now()`),
                        eq(authSession.loginMethod, "sso"),
                        gt(authSession.authenticatedAt, expression`now()-interval '24 hours'`),
                      ),
                    ),
                ),
              ]
            : []),
        )
      : exists(
          db
            .select({ id: authSession.id })
            .from(authSession)
            .where(activeSessionPolicyWhere(grant.userID, currentPolicy, grant.sessionID)),
        );
    const [row] = await db
      .select({
        administratorSince: authUser.administratorSince,
        role: projectMembership.role,
        workspaceKind: developmentWorkspace.kind,
        workspaceOwnerId: developmentWorkspace.ownerUserId,
      })
      .from(runtimeAttempt)
      .innerJoin(project, eq(project.id, runtimeAttempt.projectId))
      .innerJoin(authUser, eq(authUser.id, grant.userID))
      .leftJoin(developmentWorkspace, eq(developmentWorkspace.id, runtimeAttempt.workspaceId))
      .leftJoin(
        projectMembership,
        and(
          eq(projectMembership.projectId, runtimeAttempt.projectId),
          eq(projectMembership.userId, authUser.id),
        ),
      )
      .where(
        and(
          eq(runtimeAttempt.id, grant.attemptID),
          isNull(authUser.disabledAt),
          isNull(authUser.directoryDisabledAt),
          credentialExists,
        ),
      )
      .limit(1);
    if (!row) return false;
    const isAdmin = Boolean(row.administratorSince);
    const canDevelop = isAdmin || row.role === "developer";
    if (row.workspaceKind === "personal")
      return canDevelop && row.workspaceOwnerId === grant.userID;
    return grant.channel === "ide" ? canDevelop : isAdmin || row.role !== null;
  }

  return {
    async issue(grant: Grant) {
      if (!(await isGrantValid(grant)))
        throw new CommandError("forbidden", "Runtime access required");
      return cache.issue({ ...grant, verified: true });
    },
    async authorize(
      request: Request,
      attemptID: string,
      channel: "app" | "ide",
      appChannel = "app",
    ) {
      const subresource = isStaticSubresourceRequest(request);
      const currentNow = now();
      for (const token of readGrantCookies(request, "kabiro_runtime_access")) {
        const grant = cache.get(token);
        if (!matchesScope(grant, attemptID, channel, appChannel)) continue;
        if (grant.expires <= currentNow) {
          cache.revoke(token);
          continue;
        }
        if (subresource && grant.verified) return token;
        if (!(await isGrantValid(grant)) || cache.get(token) !== grant) {
          cache.revoke(token);
          continue;
        }
        grant.verified = true;
        return token;
      }
      return undefined;
    },
    async redeem(
      url: URL,
      attemptID: string,
      channel: "app" | "ide",
      cookiePath: string,
      appChannel = "app",
    ) {
      const token = url.searchParams.get("kabiro-grant");
      const grant = token ? cache.get(token) : undefined;
      if (!token || !matchesScope(grant, attemptID, channel, appChannel)) return undefined;
      if (!(await isGrantValid(grant)) || cache.get(token) !== grant) {
        cache.revoke(token);
        return undefined;
      }
      const accessToken = cache.replace(token, { ...grant, verified: true });
      if (!accessToken) return undefined;
      url.searchParams.delete("kabiro-grant");
      if (channel === "app" && cookiePath === "/")
        stripInternalAppPrefix(url, attemptID, appChannel);
      return buildGrantRedeemResponse({
        url,
        cookieName: "kabiro_runtime_access",
        accessToken,
        cookiePath,
        embedded: grant.mode === "embedded",
        noStore: true,
        clearPaths:
          channel === "app" && cookiePath === "/"
            ? [`/runtime/${attemptID}/app/`, `/runtime/${attemptID}/preview/${appChannel}/`]
            : undefined,
      });
    },
    has: cache.has,
    async user(token: string) {
      const grant = cache.get(token);
      if (!grant || !(await isGrantValid(grant)) || cache.get(token) !== grant)
        throw new CommandError("forbidden", "Runtime access revoked");
      grant.verified = true;
      return grant.userID;
    },
    revoke: cache.revoke,
    invalidateVerification() {
      for (const grant of cache.values()) grant.verified = false;
    },
    revokeAttempt: (attemptID: string) => cache.revokeWhere((g) => g.attemptID === attemptID),
    async revokeMember(projectID: string, userID: string) {
      const attempts = await database.db
        .select({ id: runtimeAttempt.id })
        .from(runtimeAttempt)
        .where(eq(runtimeAttempt.projectId, projectID));
      const ids = new Set(attempts.map((a) => a.id));
      cache.revokeWhere((g) => g.userID === userID && ids.has(g.attemptID));
    },
    async sweep(): Promise<boolean> {
      if (cache.size() === 0) return false;
      const currentPolicy = await options?.policy?.();
      let revoked = false;
      await runBounded(cache.entries(), 8, async ([token, grant]) => {
        if (cache.get(token) !== grant) return;
        if (!(await isGrantValid(grant, currentPolicy))) {
          if (cache.get(token) === grant) {
            cache.revoke(token);
            revoked = true;
          }
          return;
        }
        grant.verified = true;
      });
      return revoked;
    },
  };
}

export type PreviewProcess = { state: string; exitCode?: number };
const declaredApps = z.array(z.string().regex(/^app(?:-[a-z][a-z0-9-]{0,26})?$/)).max(64);
type ContractApp = { channel: string; label: string; port: number };

export function createProjectAppPreviews(
  database: ReturnType<typeof createDatabase>,
  channels: (attemptID: string) => readonly string[],
  processes: (attemptID: string, channel: string) => PreviewProcess | undefined = () => undefined,
  options?: { forge?: ReturnType<typeof createForgejoClient> },
) {
  const access = createAccessController(database);
  let fallbackForge: { key: string; client: ReturnType<typeof createForgejoClient> } | undefined;

  function source(repositoryURL: string) {
    const apiURL = process.env["KABIRO_FORGEJO_API_URL"];
    const owner = process.env["KABIRO_FORGEJO_OWNER"];
    if (!apiURL || !owner) throw new Error("Kabiro Forgejo is unavailable");
    const repository = boundForgeRepositoryFromURL(
      repositoryURL,
      { apiURL, publicURL: process.env["KABIRO_FORGEJO_PUBLIC_URL"], owner },
      () =>
        new CommandError(
          "forbidden",
          "Project source must belong to the configured Kabiro Forgejo.",
        ),
    );
    if (options?.forge) return { repository, forge: options.forge };
    const token = process.env["KABIRO_FORGEJO_TOKEN"];
    if (!token) throw new Error("Kabiro Forgejo is unavailable");
    const key = `${apiURL}\0${token}`;
    if (fallbackForge?.key !== key)
      fallbackForge = { key, client: createForgejoClient({ apiURL, token }) };
    return { repository, forge: fallbackForge.client };
  }

  async function contractApps(
    repositoryURL: string,
    revision: string,
  ): Promise<readonly ContractApp[]> {
    const { repository, forge } = source(repositoryURL);
    const contract = parseSystemContract(
      await forge.getFile(repository, ".kabiro/system.json", revision),
    );
    return contract.apps.map((app) => ({
      channel: app.id === contract.primaryApp ? "app" : `app-${app.id}`,
      label: app.label,
      port: app.port,
    }));
  }

  return async (projectID: string, userID: string) => {
    const canDevelop = await access.canDevelop(userID, projectID);
    const db = database.db;
    const nonPersonal = and(
      ne(developmentWorkspace.kind, "personal"),
      eq(change.runtimeAttemptId, runtimeAttempt.id),
      isNull(ticket.trashedAt),
    );
    const [[staging], attempts] = await Promise.all([
      db
        .select({
          repositoryURL: project.repositoryUrl,
          defaultBranch: project.defaultBranch,
          revision: expression<string | null>`${project.stagingPreview}->>'revision'`,
          attemptID: runtimeAttempt.id,
          state: runtimeAttempt.state,
        })
        .from(project)
        .leftJoin(
          runtimeAttempt,
          eq(
            runtimeAttempt.id,
            expression<string>`(${project.stagingPreview}->>'runtimeAttemptId')::uuid`,
          ),
        )
        .where(
          and(
            eq(project.id, projectID),
            or(
              expression<boolean>`(${project.stagingPreview}->>'runtimeAttemptId') IS NOT NULL`,
              expression<boolean>`${project.setupReadiness}->'configuration'->>'state' = 'ready'`,
            ),
          ),
        ),
      db
        .select({
          id: runtimeAttempt.id,
          owner: authUser.name,
          title: ticket.title,
          apps: runtimeAttempt.declaredApps,
          state: runtimeAttempt.state,
          revision: runtimeAttempt.revision,
          repositoryURL: project.repositoryUrl,
        })
        .from(runtimeAttempt)
        .innerJoin(project, eq(project.id, runtimeAttempt.projectId))
        .innerJoin(developmentWorkspace, eq(developmentWorkspace.id, runtimeAttempt.workspaceId))
        .leftJoin(authUser, eq(authUser.id, developmentWorkspace.ownerUserId))
        .leftJoin(change, eq(change.id, developmentWorkspace.changeId))
        .leftJoin(ticket, eq(ticket.id, change.ticketId))
        .where(
          and(
            eq(runtimeAttempt.projectId, projectID),
            inArray(runtimeAttempt.state, ["starting", "ready", "paused"]),
            canDevelop
              ? or(
                  and(
                    eq(developmentWorkspace.kind, "personal"),
                    eq(developmentWorkspace.ownerUserId, userID),
                  ),
                  nonPersonal,
                )
              : nonPersonal,
          ),
        )
        .orderBy(desc(runtimeAttempt.createdAt))
        .limit(100),
    ]);

    const stagingRead = staging
      ? (async () => {
          let revision = staging.revision;
          if (!revision) {
            const { repository, forge } = source(staging.repositoryURL);
            const def = await forge.getDefaultBranchCached(repository);
            const branch =
              def.name === staging.defaultBranch
                ? def
                : await forge.getBranch(repository, staging.defaultBranch);
            if (!branch) throw new Error("Project Preview source branch is unavailable");
            revision = branch.headSha;
          }
          return contractApps(staging.repositoryURL, revision);
        })()
      : null;
    stagingRead?.catch(() => {});

    const nameReads = new Map<string, ReturnType<typeof contractApps>>();
    const grouped: Array<
      Array<{
        attemptID: string;
        projectID: string;
        channel: string;
        label: string;
        state: string;
        port?: number;
        process?: PreviewProcess;
      }>
    > = Array.from({ length: attempts.length }, () => []);
    await runBounded(attempts, 4, async (attempt, index) => {
      const retained = declaredApps.parse(attempt.apps);
      const visible = retained.length ? retained : channels(attempt.id);
      if (!visible.length) return;
      const key = `${attempt.repositoryURL}:${attempt.revision}`;
      let names = nameReads.get(key);
      if (!names) {
        names = contractApps(attempt.repositoryURL, attempt.revision).catch(() => []);
        nameReads.set(key, names);
      }
      const labels = await names;
      grouped[index] = visible.map((channel) => {
        const declared = labels.find((app) => app.channel === channel);
        const proc = processes(attempt.id, channel);
        return {
          attemptID: attempt.id,
          projectID,
          channel,
          label: `${declared?.label ?? (channel === "app" ? "App" : channel.slice(4))} · ${attempt.title ?? attempt.owner ?? "Development"}`,
          state: attempt.state,
          ...(declared ? { port: declared.port } : {}),
          ...(proc ? { process: proc } : {}),
        };
      });
    });
    const development = grouped.flat();
    if (!staging || !stagingRead) return development;
    const apps = await stagingRead;
    const usable = ["starting", "ready", "paused"].includes(staging.state ?? "");
    return [
      ...apps.map(({ channel, label, port }) => {
        const proc =
          usable && staging.attemptID ? processes(staging.attemptID, channel) : undefined;
        return {
          ...(usable && staging.attemptID ? { attemptID: staging.attemptID } : {}),
          projectID,
          channel,
          label: `Staging · ${label}`,
          state: staging.state ?? "not-started",
          port,
          ...(proc ? { process: proc } : {}),
        };
      }),
      ...development,
    ];
  };
}
