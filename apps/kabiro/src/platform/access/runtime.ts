import { and, desc, eq, exists, sql as expression, gt, inArray, isNull, ne, or } from "drizzle-orm";
import { z } from "zod";
import { emergencyAdministratorID } from "#auth/policy";
import { activeSessionPolicyWhere } from "#auth/session-access";
import type { createDatabase } from "#db/client";
import {
  accountAccess,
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

type StoredGrant = Grant & {
  verifiedAt: number;
};

const SUBRESOURCE_VERIFY_TTL_MS = 10_000;
const STATIC_SUBRESOURCE_EXT_RE =
  /\.(?:js|mjs|cjs|ts|tsx|jsx|css|scss|less|wasm|map|svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|otf|eot|mp3|mp4|webm)$/i;
const STATIC_SUBRESOURCE_PATH_RE =
  /(?:^|\/)(?:@vite\/|@fs\/|@id\/|@react-refresh|node_modules\/|assets\/|__kabiro\/review-bridge\.js$)/;
const SUBRESOURCE_FETCH_DESTS = new Set([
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
  if (request.method !== "GET" && request.method !== "HEAD") return false;
  if (request.headers.get("upgrade")?.toLowerCase() === "websocket") return false;
  const fetchDest = request.headers.get("sec-fetch-dest")?.toLowerCase();
  if (fetchDest) {
    if (SUBRESOURCE_FETCH_DESTS.has(fetchDest)) return true;
    if (fetchDest === "document" || fetchDest === "iframe" || fetchDest === "empty") return false;
  }
  try {
    const { pathname } = new URL(request.url);
    return STATIC_SUBRESOURCE_EXT_RE.test(pathname) || STATIC_SUBRESOURCE_PATH_RE.test(pathname);
  } catch {
    return false;
  }
}

export function readGrantCookies(request: Request, cookieName: string): string[] {
  const header = request.headers.get("cookie");
  if (!header) return [];
  const values: string[] = [];
  for (const part of header.split(";")) {
    const trimmed = part.trim();
    const sep = trimmed.indexOf("=");
    if (sep <= 0) continue;
    if (trimmed.slice(0, sep) === cookieName) {
      const value = trimmed.slice(sep + 1);
      if (value) values.push(value);
    }
  }
  return values;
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
  const attributes = options.embedded
    ? "HttpOnly; SameSite=None; Secure; Partitioned"
    : `HttpOnly; SameSite=Lax${options.url.protocol === "https:" ? "; Secure" : ""}`;
  const headers = new Headers({
    location: options.url.toString(),
    "referrer-policy": "no-referrer",
    ...(options.noStore ? { "cache-control": "no-store" } : {}),
    "set-cookie": `${options.cookieName}=${options.accessToken}; Path=${options.cookiePath}; ${attributes}; Max-Age=28800`,
  });
  for (const path of options.clearPaths ?? [])
    headers.append("set-cookie", `${options.cookieName}=; Path=${path}; ${attributes}; Max-Age=0`);
  return new Response(null, { status: 302, headers });
}

function matchesGrantScope<T extends Grant>(
  grant: T | undefined,
  attemptID: string,
  channel: "app" | "ide",
  appChannel: string,
): grant is T {
  if (!grant || grant.attemptID !== attemptID || grant.channel !== channel) return false;
  return channel !== "app" || (grant.appChannel ?? "app") === appChannel;
}

function stripInternalAppPrefix(url: URL, attemptID: string, appChannel: string) {
  // Transport normalizes isolated-host requests to internal runtime routes.
  // Redemption must not send that internal prefix back to the App router.
  const prefixes = [
    `/runtime/${attemptID}/preview/${appChannel}`,
    ...(appChannel === "app" ? [`/runtime/${attemptID}/app`] : []),
  ];
  for (const prefix of prefixes) {
    if (url.pathname === prefix || url.pathname.startsWith(`${prefix}/`)) {
      url.pathname = url.pathname.slice(prefix.length) || "/";
      return;
    }
  }
}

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

export function createRuntimeAccess(
  database: ReturnType<typeof createDatabase>,
  onRevoke: (token: string) => void,
  options?: RuntimeAccessOptions,
) {
  const grants = new Map<string, StoredGrant>();
  const now = options?.now ?? Date.now;
  const MAX_GRANTS = 4_096;

  const revoke = (token: string) => {
    grants.delete(token);
    onRevoke(token);
  };

  function prune() {
    const t = now();
    for (const [token, grant] of grants) if (grant.expires <= t) grants.delete(token);
    while (grants.size >= MAX_GRANTS) {
      const oldest = grants.keys().next().value;
      if (oldest === undefined) break;
      revoke(oldest);
    }
  }

  async function isGrantValid(
    grant: Grant,
    resolvedPolicy?: RuntimeIdentityPolicy,
  ): Promise<boolean> {
    if (grant.expires <= now()) return false;
    const currentPolicy = resolvedPolicy ?? (await options?.policy?.());
    if (currentPolicy?.emergencyOnly && grant.userID !== emergencyAdministratorID) return false;
    if (!grant.sshKeyID && !grant.sessionID) return false;
    const restricted =
      Boolean(currentPolicy?.companySignIn) && grant.userID !== emergencyAdministratorID;
    const db = database.db;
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
        administratorSince: accountAccess.administratorSince,
        role: projectMembership.role,
        workspaceKind: developmentWorkspace.kind,
        workspaceOwnerId: developmentWorkspace.ownerUserId,
      })
      .from(runtimeAttempt)
      .innerJoin(project, eq(project.id, runtimeAttempt.projectId))
      .innerJoin(authUser, eq(authUser.id, grant.userID))
      .innerJoin(accountAccess, eq(accountAccess.userId, authUser.id))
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
          isNull(accountAccess.disabledAt),
          isNull(accountAccess.directoryDisabledAt),
          credentialExists,
        ),
      )
      .limit(1);
    if (!row) return false;
    const isAdmin = Boolean(row.administratorSince);
    const canDevelop = isAdmin || row.role === "developer";
    if (row.workspaceKind === "personal") {
      return canDevelop && row.workspaceOwnerId === grant.userID;
    }
    return grant.channel === "ide" ? canDevelop : isAdmin || row.role !== null;
  }

  return {
    async issue(grant: Grant) {
      if (!(await isGrantValid(grant)))
        throw new CommandError("forbidden", "Runtime access required");
      prune();
      const token = crypto.randomUUID();
      grants.set(token, { ...grant, verifiedAt: now() });
      return token;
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
        const grant = grants.get(token);
        if (!matchesGrantScope(grant, attemptID, channel, appChannel)) continue;
        if (grant.expires <= currentNow) {
          revoke(token);
          continue;
        }
        if (
          subresource &&
          grant.verifiedAt > 0 &&
          currentNow - grant.verifiedAt < SUBRESOURCE_VERIFY_TTL_MS
        ) {
          return token;
        }
        if (!(await isGrantValid(grant)) || grants.get(token) !== grant) {
          revoke(token);
          continue;
        }
        grant.verifiedAt = now();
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
      const grant = token ? grants.get(token) : undefined;
      if (!token || !matchesGrantScope(grant, attemptID, channel, appChannel)) return undefined;
      if (!(await isGrantValid(grant)) || grants.get(token) !== grant) {
        revoke(token);
        return undefined;
      }
      grants.delete(token);
      const accessToken = crypto.randomUUID();
      grants.set(accessToken, { ...grant, verifiedAt: now() });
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
    has(token: string) {
      const grant = grants.get(token);
      return Boolean(grant && grant.expires > now());
    },
    async user(token: string) {
      const grant = grants.get(token);
      if (!grant || !(await isGrantValid(grant)) || grants.get(token) !== grant)
        throw new CommandError("forbidden", "Runtime access revoked");
      grant.verifiedAt = now();
      return grant.userID;
    },
    revoke,
    invalidateVerification() {
      for (const grant of grants.values()) grant.verifiedAt = 0;
    },
    revokeAttempt(attemptID: string) {
      for (const [token, grant] of [...grants]) {
        if (grant.attemptID === attemptID) revoke(token);
      }
    },
    async revokeMember(projectID: string, userID: string) {
      const attempts = await database.db
        .select({ id: runtimeAttempt.id })
        .from(runtimeAttempt)
        .where(eq(runtimeAttempt.projectId, projectID));
      const ids = new Set(attempts.map((attempt) => attempt.id));
      for (const [token, grant] of [...grants]) {
        if (grant.userID === userID && ids.has(grant.attemptID)) revoke(token);
      }
    },
    async sweep(): Promise<boolean> {
      if (grants.size === 0) return false;
      const currentPolicy = await options?.policy?.();
      let revoked = false;
      await runBounded([...grants], 8, async ([token, grant]) => {
        if (grants.get(token) !== grant) return;
        if (!(await isGrantValid(grant, currentPolicy))) {
          if (grants.get(token) === grant) {
            revoke(token);
            revoked = true;
          }
          return;
        }
        grant.verifiedAt = now();
      });
      return revoked;
    },
  };
}

export type PreviewProcess = { state: string; exitCode?: number };

const declaredApps = z.array(z.string().regex(/^app(?:-[a-z][a-z0-9-]{0,26})?$/)).max(64);
const COMMIT_SHA_RE = /^[0-9a-f]{40}$/i;
const MAX_CONTRACT_APP_CACHE = 500;
type ContractApp = { channel: string; label: string; port: number };

export function createProjectAppPreviews(
  database: ReturnType<typeof createDatabase>,
  channels: (attemptID: string) => readonly string[],
  processes: (attemptID: string, channel: string) => PreviewProcess | undefined = () => undefined,
  options?: { forge?: ReturnType<typeof createForgejoClient> },
) {
  const access = createAccessController(database);
  const commitContractCache = new Map<string, readonly ContractApp[]>();
  const commitContractInFlight = new Map<string, Promise<readonly ContractApp[]>>();

  function source(repositoryURL: string) {
    const apiURL = process.env["KABIRO_FORGEJO_API_URL"];
    const owner = process.env["KABIRO_FORGEJO_OWNER"];
    const token = process.env["KABIRO_FORGEJO_TOKEN"];
    if (!apiURL || !owner || !token) throw new Error("Kabiro Forgejo is unavailable");
    return {
      repository: boundForgeRepositoryFromURL(
        repositoryURL,
        { apiURL, publicURL: process.env["KABIRO_FORGEJO_PUBLIC_URL"], owner },
        () =>
          new CommandError(
            "forbidden",
            "Project source must belong to the configured Kabiro Forgejo.",
          ),
      ),
      forge: options?.forge ?? createForgejoClient({ apiURL, token }),
    };
  }

  async function fetchContractApps(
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

  function contractApps(repositoryURL: string, revision: string): Promise<readonly ContractApp[]> {
    if (!COMMIT_SHA_RE.test(revision)) return fetchContractApps(repositoryURL, revision);
    const key = `${repositoryURL}\0${revision.toLowerCase()}`;
    const cached = commitContractCache.get(key);
    if (cached) {
      commitContractCache.delete(key);
      commitContractCache.set(key, cached);
      return Promise.resolve(cached);
    }
    const pending = commitContractInFlight.get(key);
    if (pending) return pending;
    const promise = fetchContractApps(repositoryURL, revision)
      .then((apps) => {
        if (commitContractCache.size >= MAX_CONTRACT_APP_CACHE) {
          const oldest = commitContractCache.keys().next().value;
          if (oldest !== undefined) commitContractCache.delete(oldest);
        }
        commitContractCache.set(key, apps);
        return apps;
      })
      .finally(() => {
        if (commitContractInFlight.get(key) === promise) commitContractInFlight.delete(key);
      });
    commitContractInFlight.set(key, promise);
    return promise;
  }

  return async (projectID: string, userID: string) => {
    const canDevelop = await access.canDevelop(userID, projectID);
    const db = database.db;
    const nonPersonalCondition = and(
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
                  nonPersonalCondition,
                )
              : nonPersonalCondition,
          ),
        )
        .orderBy(desc(runtimeAttempt.createdAt))
        .limit(100),
    ]);
    const development: {
      attemptID: string;
      projectID: string;
      channel: string;
      label: string;
      state: string;
      port?: number;
      process?: PreviewProcess;
    }[] = [];
    const stagingRead = staging
      ? (async () => {
          let revision = staging.revision;
          if (!revision) {
            const { repository, forge } = source(staging.repositoryURL);
            const defaultBranch = await forge.getDefaultBranchCached(repository);
            const branch =
              defaultBranch.name === staging.defaultBranch
                ? defaultBranch
                : await forge.getBranch(repository, staging.defaultBranch);
            if (!branch) throw new Error("Project Preview source branch is unavailable");
            revision = branch.headSha;
          }
          return contractApps(staging.repositoryURL, revision);
        })()
      : null;
    stagingRead?.catch(() => {});
    const nameReads = new Map<string, ReturnType<typeof contractApps>>();
    const grouped: (typeof development)[] = Array.from({ length: attempts.length }, () => []);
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
        const process = processes(attempt.id, channel);
        return {
          attemptID: attempt.id,
          projectID,
          channel,
          label: `${declared?.label ?? (channel === "app" ? "App" : channel.slice(4))} · ${
            attempt.title ?? attempt.owner ?? "Development"
          }`,
          state: attempt.state,
          ...(declared ? { port: declared.port } : {}),
          ...(process ? { process } : {}),
        };
      });
    });
    for (const entries of grouped) development.push(...entries);
    if (!staging || !stagingRead) return development;
    const apps = await stagingRead;
    const usable = ["starting", "ready", "paused"].includes(staging.state ?? "");
    return [
      ...apps.map(({ channel, label, port }) => {
        const process =
          usable && staging.attemptID ? processes(staging.attemptID, channel) : undefined;
        return {
          ...(usable && staging.attemptID ? { attemptID: staging.attemptID } : {}),
          projectID,
          channel,
          label: `Staging · ${label}`,
          state: staging.state ?? "not-started",
          port,
          ...(process ? { process } : {}),
        };
      }),
      ...development,
    ];
  };
}
