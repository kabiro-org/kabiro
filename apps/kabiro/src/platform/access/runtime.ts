import { randomBytes } from "node:crypto";
import { and, eq, exists, sql as expression, gt, isNull } from "drizzle-orm";
import { emergencyAdministratorID } from "#auth/policy";
import { activeSessionPolicyWhere } from "#auth/session-access";
import type { createDatabase } from "#db/client";
import {
  authSession,
  authUser,
  developmentWorkspace,
  project,
  projectMembership,
  runtimeAttempt,
  userSSHKey,
} from "#db/schema";
import { CommandError } from "../../shared/command-error";

export type Grant = {
  attemptID: string;
  channel: "app" | "ide";
  appChannel?: string;
  userID: string;
  sessionID?: string;
  sshKeyID?: string;
  authorizedProjectID?: string;
  expires: number;
  mode: "embedded" | "top-level";
};

type StoredGrant = Pick<Grant, "attemptID" | "channel" | "userID" | "mode" | "expires"> & {
  readonly projectID: string;
  readonly appChannel: string | undefined;
};

export type RuntimeRevokeMatcher = string | ((token: string) => boolean);
export type RuntimeIdentityPolicyReader = () => { readonly companySignIn: boolean };
export interface RuntimeAccessOptions {
  now?: () => number;
  policy?: RuntimeIdentityPolicyReader;
  cookieTtlMs?: number;
}

const DEFAULT_COOKIE_TTL_MS = 15 * 60 * 1_000;
const MAX_GRANTS = 8_192;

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
  maxAgeSeconds?: number | undefined;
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
    "set-cookie": `${options.cookieName}=${options.accessToken}; Path=${options.cookiePath}; ${attrs}; Max-Age=${options.maxAgeSeconds ?? 28800}`,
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
  const hit = prefixes.find((p) => url.pathname === p || url.pathname.startsWith(`${p}/`));
  if (hit) url.pathname = url.pathname.slice(hit.length) || "/";
}

export function createRuntimeAccess(
  database: ReturnType<typeof createDatabase>,
  onRevoke: (match: RuntimeRevokeMatcher) => void,
  options?: RuntimeAccessOptions,
) {
  const now = options?.now ?? Date.now;
  const cookieTtlMs = options?.cookieTtlMs ?? DEFAULT_COOKIE_TTL_MS;
  const grants = new Map<string, StoredGrant>();

  function getActive(token: string): StoredGrant | undefined {
    const entry = grants.get(token);
    if (!entry) return undefined;
    if (entry.expires <= now()) {
      grants.delete(token);
      return undefined;
    }
    return entry;
  }

  function mint(entry: StoredGrant): string {
    const t = now();
    if (grants.size >= MAX_GRANTS) {
      for (const [k, g] of grants) if (g.expires <= t) grants.delete(k);
      while (grants.size >= MAX_GRANTS) {
        const oldest = grants.keys().next().value;
        if (oldest === undefined) break;
        grants.delete(oldest);
      }
    }
    const token = randomBytes(24).toString("base64url");
    grants.set(token, entry);
    return token;
  }

  const matchesScope = (
    g: StoredGrant | undefined,
    attemptID: string,
    channel: "app" | "ide",
    appChannel: string,
  ): g is StoredGrant =>
    Boolean(
      g &&
        g.attemptID === attemptID &&
        g.channel === channel &&
        (channel !== "app" || (g.appChannel ?? "app") === appChannel),
    );

  function credentialExistsWhere(grant: Grant) {
    const currentPolicy = options?.policy?.();
    const { db } = database;
    if (!grant.sshKeyID)
      return exists(
        db
          .select({ id: authSession.id })
          .from(authSession)
          .where(activeSessionPolicyWhere(grant.userID, currentPolicy, grant.sessionID)),
      );
    const sshExists = exists(
      db
        .select({ id: userSSHKey.id })
        .from(userSSHKey)
        .where(and(eq(userSSHKey.id, grant.sshKeyID), eq(userSSHKey.userId, grant.userID))),
    );
    if (!currentPolicy?.companySignIn || grant.userID === emergencyAdministratorID)
      return sshExists;
    return and(
      sshExists,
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
    );
  }

  async function resolveAuthorizedProject(grant: Grant): Promise<string | null> {
    if (grant.expires <= now() || (!grant.sshKeyID && !grant.sessionID)) return null;
    if (grant.authorizedProjectID) return grant.authorizedProjectID;
    const [row] = await database.db
      .select({
        projectId: runtimeAttempt.projectId,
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
          credentialExistsWhere(grant),
        ),
      )
      .limit(1);
    if (!row) return null;
    const isAdmin = Boolean(row.administratorSince);
    const canDevelop = isAdmin || row.role === "developer";
    if (row.workspaceKind === "personal")
      return canDevelop && row.workspaceOwnerId === grant.userID ? row.projectId : null;
    return (grant.channel === "ide" ? canDevelop : isAdmin || row.role !== null)
      ? row.projectId
      : null;
  }

  const has = (token: string) => Boolean(getActive(token));
  function revokeWhere(predicate: (grant: StoredGrant) => boolean) {
    let removed = false;
    for (const [token, grant] of grants)
      if (predicate(grant)) {
        grants.delete(token);
        removed = true;
      }
    if (removed) onRevoke((token) => !has(token));
  }

  return {
    async issue(grant: Grant) {
      const projectID = await resolveAuthorizedProject(grant);
      if (!projectID) throw new CommandError("forbidden", "Runtime access required");
      return mint({
        attemptID: grant.attemptID,
        projectID,
        channel: grant.channel,
        appChannel: grant.appChannel,
        userID: grant.userID,
        mode: grant.mode,
        expires: grant.expires,
      });
    },
    async authorize(
      request: Request,
      attemptID: string,
      channel: "app" | "ide",
      appChannel = "app",
    ) {
      return readGrantCookies(request, "kabiro_runtime_access").find((token) =>
        matchesScope(getActive(token), attemptID, channel, appChannel),
      );
    },
    async redeem(
      url: URL,
      attemptID: string,
      channel: "app" | "ide",
      cookiePath: string,
      appChannel = "app",
    ) {
      const token = url.searchParams.get("kabiro-grant");
      const entry = token ? getActive(token) : undefined;
      if (!token || !matchesScope(entry, attemptID, channel, appChannel)) return undefined;
      grants.delete(token);
      const currentNow = now();
      const cookieExp = Math.min(entry.expires, currentNow + cookieTtlMs);
      const accessToken = mint({ ...entry, expires: cookieExp });
      url.searchParams.delete("kabiro-grant");
      const isRootApp = channel === "app" && cookiePath === "/";
      if (isRootApp) stripInternalAppPrefix(url, attemptID, appChannel);
      return buildGrantRedeemResponse({
        url,
        cookieName: "kabiro_runtime_access",
        accessToken,
        cookiePath,
        embedded: entry.mode === "embedded",
        maxAgeSeconds: Math.max(1, Math.floor((cookieExp - currentNow) / 1_000)),
        noStore: true,
        clearPaths: isRootApp
          ? [`/runtime/${attemptID}/app/`, `/runtime/${attemptID}/preview/${appChannel}/`]
          : undefined,
      });
    },
    has,
    async user(token: string) {
      const entry = getActive(token);
      if (!entry) throw new CommandError("forbidden", "Runtime access revoked");
      return entry.userID;
    },
    revoke(token: string) {
      grants.delete(token);
      onRevoke(token);
    },
    revokeAttempt: (attemptID: string) => revokeWhere((g) => g.attemptID === attemptID),
    revokeUser: (userID: string) => revokeWhere((g) => g.userID === userID),
    async revokeMember(projectID: string, userID: string) {
      revokeWhere((g) => g.projectID === projectID && g.userID === userID);
    },
    revokeAll() {
      grants.clear();
      onRevoke(() => true);
    },
  };
}
