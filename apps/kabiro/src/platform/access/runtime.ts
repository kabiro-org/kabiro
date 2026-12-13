import {
  and,
  desc,
  eq,
  exists,
  sql as expression,
  gt,
  inArray,
  isNotNull,
  isNull,
  ne,
  or,
} from "drizzle-orm";
import { z } from "zod";
import { emergencyAdministratorID } from "#auth/policy";
import { hasActivePolicySession } from "#auth/session-access";
import { type createDatabase, drizzleTransaction } from "#db/client";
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

const DEFAULT_VALIDATION_CACHE_TTL_MS = 10_000;
const STATIC_ASSET_PATH =
  /\.(?:m?js|cjs|css|map|wasm|woff2?|ttf|otf|eot|svg|png|jpe?g|gif|ico|webp|avif)$/i;

function isCacheableAssetRequest(request: Request, url?: URL) {
  if (
    (request.method !== "GET" && request.method !== "HEAD") ||
    request.headers.has("upgrade") ||
    request.headers.get("sec-fetch-mode") === "navigate"
  )
    return false;
  try {
    const pathname = url ? url.pathname : new URL(request.url).pathname;
    if (
      pathname.includes("/__kabiro/") ||
      pathname.startsWith("/api/") ||
      pathname.startsWith("/_server/")
    )
      return false;
    return STATIC_ASSET_PATH.test(pathname);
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

type CachedGrantEntry<TGrant, TMeta> = {
  grant: TGrant;
  validUntil?: number;
  meta?: TMeta;
};

export function createGrantValidationCache<TGrant extends { expires: number }, TMeta = undefined>(
  onRevoke: (token: string) => void,
  options?: { now?: () => number; validationCacheTTLMS?: number },
) {
  const now = options?.now ?? Date.now;
  const ttlMS = options?.validationCacheTTLMS ?? DEFAULT_VALIDATION_CACHE_TTL_MS;
  const entries = new Map<string, CachedGrantEntry<TGrant, TMeta>>();
  let validationEpoch = 0;

  function markValidated(token: string, grant: TGrant, meta?: TMeta) {
    const t = now();
    const until = Math.min(t + ttlMS, grant.expires);
    entries.set(
      token,
      ttlMS > 0 && until > t
        ? { grant, validUntil: until, ...(meta !== undefined ? { meta } : {}) }
        : { grant },
    );
  }
  function forget(token: string) {
    validationEpoch++;
    entries.delete(token);
    onRevoke(token);
  }
  function invalidate(predicate?: (grant: TGrant, token: string) => boolean) {
    validationEpoch++;
    for (const [token, entry] of entries) {
      if (!predicate || predicate(entry.grant, token)) {
        delete entry.validUntil;
        delete entry.meta;
      }
    }
  }
  return {
    now,
    entries,
    epoch: () => validationEpoch,
    get: (token: string) => entries.get(token)?.grant,
    set: (token: string, grant: TGrant) => entries.set(token, { grant }),
    markValidated,
    forget,
    invalidate,
    has: (token: string) => {
      const grant = entries.get(token)?.grant;
      return Boolean(grant && grant.expires > now());
    },
    readCached(token: string, request: Request, url?: URL) {
      if (!isCacheableAssetRequest(request, url)) return undefined;
      const entry = entries.get(token);
      const t = now();
      if (!entry?.validUntil || entry.validUntil <= t || entry.grant.expires <= t) return undefined;
      return { grant: entry.grant, meta: entry.meta };
    },
    deleteUnrevoked: (token: string) => entries.delete(token),
    prune(maxGrants: number) {
      const t = now();
      for (const [token, entry] of entries) if (entry.grant.expires <= t) entries.delete(token);
      while (entries.size >= maxGrants) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        forget(oldest);
      }
    },
  };
}

function matchesGrantScope(
  grant: Grant | undefined,
  attemptID: string,
  channel: "app" | "ide",
  appChannel: string,
): grant is Grant {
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
  validationCacheTTLMS?: number;
  policy?: RuntimeIdentityPolicyReader;
}

export function createRuntimeAccess(
  database: ReturnType<typeof createDatabase>,
  onRevoke: (token: string) => void,
  options?: RuntimeAccessOptions,
) {
  const access = createAccessController(database);
  const cache = createGrantValidationCache<Grant>(onRevoke, options);
  const { entries, now } = cache;
  const revoke = cache.forget;

  async function validCredential(
    grant: Grant,
    currentPolicy: RuntimeIdentityPolicy | undefined,
  ): Promise<boolean> {
    const restricted =
      Boolean(currentPolicy?.companySignIn) && grant.userID !== emergencyAdministratorID;
    const db = drizzleTransaction(database.client);
    if (grant.sshKeyID) {
      const keys = await db
        .select({ id: userSSHKey.id })
        .from(userSSHKey)
        .where(and(eq(userSSHKey.id, grant.sshKeyID), eq(userSSHKey.userId, grant.userID)))
        .limit(1);
      if (!keys.length) return false;
      if (!restricted) return true;
      const ssoSessions = await db
        .select({ id: authSession.id })
        .from(authSession)
        .where(
          and(
            eq(authSession.userId, grant.userID),
            gt(authSession.expiresAt, expression`now()`),
            eq(authSession.loginMethod, "sso"),
            gt(authSession.authenticatedAt, expression`now()-interval '24 hours'`),
          ),
        )
        .limit(1);
      return ssoSessions.length > 0;
    }
    if (!grant.sessionID) return false;
    return hasActivePolicySession(database.db, {
      userId: grant.userID,
      sessionId: grant.sessionID,
      policy: currentPolicy,
    });
  }
  async function valid(grant: Grant) {
    if (grant.expires <= now()) return false;
    const currentPolicy = await options?.policy?.();
    if (currentPolicy?.emergencyOnly && grant.userID !== emergencyAdministratorID) return false;
    if (!(await validCredential(grant, currentPolicy))) return false;
    try {
      await access.requireRuntime(grant.userID, grant.attemptID, grant.channel);
      return true;
    } catch (cause) {
      if (cause instanceof CommandError) return false;
      throw cause;
    }
  }
  const MAX_GRANTS = 4_096;
  return {
    async issue(grant: Grant) {
      if (!(await valid(grant))) throw new CommandError("forbidden", "Runtime access required");
      cache.prune(MAX_GRANTS);
      const token = crypto.randomUUID();
      cache.set(token, grant);
      return token;
    },
    async authorize(
      request: Request,
      attemptID: string,
      channel: "app" | "ide",
      appChannel = "app",
    ) {
      for (const token of readGrantCookies(request, "kabiro_runtime_access")) {
        const grant = cache.get(token);
        if (!matchesGrantScope(grant, attemptID, channel, appChannel)) continue;
        if (cache.readCached(token, request)) return token;
        const epochBefore = cache.epoch();
        if (!(await valid(grant)) || cache.get(token) !== grant) {
          revoke(token);
          continue;
        }
        if (cache.epoch() === epochBefore) cache.markValidated(token, grant);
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
      if (!token || !matchesGrantScope(grant, attemptID, channel, appChannel)) return undefined;
      if (!(await valid(grant)) || cache.get(token) !== grant) {
        revoke(token);
        return undefined;
      }
      cache.deleteUnrevoked(token);
      const accessToken = crypto.randomUUID();
      cache.markValidated(accessToken, grant);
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
      if (!grant || !(await valid(grant)) || cache.get(token) !== grant)
        throw new CommandError("forbidden", "Runtime access revoked");
      return grant.userID;
    },
    revoke,
    revokeAttempt(attemptID: string) {
      for (const [token, { grant }] of entries) {
        if (grant.attemptID === attemptID) revoke(token);
      }
    },
    async revokeMember(projectID: string, userID: string) {
      cache.invalidate((grant) => grant.userID === userID);
      const attempts = await drizzleTransaction(database.client)
        .select({ id: runtimeAttempt.id })
        .from(runtimeAttempt)
        .where(eq(runtimeAttempt.projectId, projectID));
      const ids = new Set(attempts.map((attempt) => attempt.id));
      for (const [token, { grant }] of entries) {
        if (grant.userID === userID && ids.has(grant.attemptID)) revoke(token);
      }
    },
    async sweep(): Promise<boolean> {
      if (entries.size === 0) return false;
      cache.invalidate();
      let revoked = false;
      for (const [token, { grant }] of entries) {
        if (!(await valid(grant))) {
          revoke(token);
          revoked = true;
        }
      }
      return revoked;
    },
  };
}

export type PreviewProcess = { state: string; exitCode?: number };

const declaredApps = z.array(z.string().regex(/^app(?:-[a-z][a-z0-9-]{0,26})?$/)).max(64);

export function createProjectAppPreviews(
  database: ReturnType<typeof createDatabase>,
  channels: (attemptID: string) => readonly string[],
  processes: (attemptID: string, channel: string) => PreviewProcess | undefined = () => undefined,
) {
  const access = createAccessController(database);
  const contracts = new Map<string, Promise<{ channel: string; label: string; port: number }[]>>();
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
      forge: createForgejoClient({ apiURL, token }),
    };
  }
  function contractApps(repositoryURL: string, revision: string) {
    const key = `${repositoryURL}:${revision}`;
    const retained = contracts.get(key);
    if (retained) return retained;
    const read = (async () => {
      const { repository, forge } = source(repositoryURL);
      const contract = parseSystemContract(
        await forge.getFile(repository, ".kabiro/system.json", revision),
      );
      return contract.apps.map((app) => ({
        channel: app.id === contract.primaryApp ? "app" : `app-${app.id}`,
        label: app.label,
        port: app.port,
      }));
    })();
    contracts.set(key, read);
    if (contracts.size > 64) {
      const oldest = contracts.keys().next().value;
      if (oldest) contracts.delete(oldest);
    }
    void read.catch(() => {
      if (contracts.get(key) === read) contracts.delete(key);
    });
    return read;
  }
  return async (projectID: string, userID: string) => {
    await access.requireProject(userID, projectID);
    const db = drizzleTransaction(database.client);
    const [staging] = await db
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
      );
    const attempts = await db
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
          inArray(runtimeAttempt.state, [
            "create-intended",
            "ready",
            "pausing",
            "paused",
            "resuming",
            "starting",
          ]),
          or(
            eq(developmentWorkspace.kind, "personal"),
            and(eq(change.runtimeAttemptId, runtimeAttempt.id), isNull(ticket.trashedAt)),
          ),
          or(
            ne(developmentWorkspace.kind, "personal"),
            and(
              or(
                exists(
                  db
                    .select({ userID: accountAccess.userId })
                    .from(accountAccess)
                    .where(
                      and(
                        eq(accountAccess.userId, userID),
                        isNotNull(accountAccess.administratorSince),
                      ),
                    ),
                ),
                exists(
                  db
                    .select({ userID: projectMembership.userId })
                    .from(projectMembership)
                    .where(
                      and(
                        eq(projectMembership.projectId, projectID),
                        eq(projectMembership.userId, userID),
                        eq(projectMembership.role, "developer"),
                      ),
                    ),
                ),
              ),
              eq(developmentWorkspace.ownerUserId, userID),
            ),
          ),
        ),
      )
      .orderBy(desc(runtimeAttempt.createdAt))
      .limit(100);
    const development: {
      attemptID: string;
      projectID: string;
      channel: string;
      label: string;
      state: string;
      port?: number;
      process?: PreviewProcess;
    }[] = [];
    // The Staging branch and contract reads share nothing with the development
    // reads below. Start them first so one Forge round trip is not added after.
    const stagingRead = staging
      ? (async () => {
          let revision = staging.revision;
          if (!revision) {
            const { repository, forge } = source(staging.repositoryURL);
            const branch = await forge.getBranch(repository, staging.defaultBranch);
            if (!branch) throw new Error("Project Preview source branch is unavailable");
            revision = branch.headSha;
          }
          return contractApps(staging.repositoryURL, revision);
        })()
      : null;
    stagingRead?.catch(() => {});
    const nameReads = new Map<string, ReturnType<typeof contractApps>>();
    for (let offset = 0; offset < attempts.length; offset += 4) {
      const batch = await Promise.all(
        attempts.slice(offset, offset + 4).map(async (attempt) => {
          const retained = declaredApps.parse(attempt.apps);
          const visible = retained.length ? retained : channels(attempt.id);
          if (!visible.length) return [];
          // The exact execution revision owns names, not the current branch or
          // mutable checkout. Coalesce failures within this read as well, while
          // allowing a later observation to recover from a temporary Forge outage.
          const key = `${attempt.repositoryURL}:${attempt.revision}`;
          let names = nameReads.get(key);
          if (!names) {
            names = contractApps(attempt.repositoryURL, attempt.revision).catch(() => []);
            nameReads.set(key, names);
          }
          const labels = await names;
          return visible.map((channel) => {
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
        }),
      );
      development.push(...batch.flat());
    }
    if (!staging || !stagingRead) return development;
    const apps = await stagingRead;
    const usable = [
      "create-intended",
      "starting",
      "ready",
      "pausing",
      "paused",
      "resuming",
    ].includes(staging.state ?? "");
    // Discovering declared Apps is a read. Only an explicit selection may
    // commission their compute; terminal attempts are not live access targets.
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
