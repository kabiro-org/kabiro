import { and, eq, sql as expression, gt, ne, or } from "drizzle-orm";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { authSession, operation, runtimeAttempt } from "#db/schema";
import { CommandError } from "../command-error";
import { createAccessController } from "./controller";
import { USER_SSH_KEY_KIND } from "./ssh-keys";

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

function isCacheableAssetRequest(request: Request) {
  if (
    (request.method !== "GET" && request.method !== "HEAD") ||
    request.headers.has("upgrade") ||
    request.headers.get("sec-fetch-mode") === "navigate"
  )
    return false;
  try {
    const { pathname } = new URL(request.url);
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

function buildRedeemHeaders(
  url: URL,
  accessToken: string,
  cookiePath: string,
  grant: Grant,
  attemptID: string,
  channel: "app" | "ide",
  appChannel: string,
) {
  const attributes =
    grant.mode === "embedded"
      ? "HttpOnly; SameSite=None; Secure; Partitioned"
      : `HttpOnly; SameSite=Lax${url.protocol === "https:" ? "; Secure" : ""}`;
  const headers = new Headers({
    location: url.toString(),
    "referrer-policy": "no-referrer",
    "set-cookie": `kabiro_runtime_access=${accessToken}; Path=${cookiePath}; ${attributes}; Max-Age=28800`,
  });
  if (channel === "app" && cookiePath === "/") {
    // A newly redeemed origin-scoped credential replaces the exact
    // path-scoped credentials previously issued on this same App host.
    // Otherwise a stale, more-specific cookie shadows the fresh grant.
    for (const path of [
      `/runtime/${attemptID}/app/`,
      `/runtime/${attemptID}/preview/${appChannel}/`,
    ])
      headers.append(
        "set-cookie",
        `kabiro_runtime_access=; Path=${path}; ${attributes}; Max-Age=0`,
      );
  }
  return headers;
}

export interface RuntimeAccessOptions {
  now?: () => number;
  validationCacheTTLMS?: number;
}

export function createRuntimeAccess(
  database: ReturnType<typeof createDatabase>,
  onRevoke: (token: string) => void,
  options?: RuntimeAccessOptions,
) {
  const now = options?.now ?? Date.now;
  const validationCacheTTLMS = options?.validationCacheTTLMS ?? DEFAULT_VALIDATION_CACHE_TTL_MS;
  const access = createAccessController(database);
  const grants = new Map<string, Grant>();
  const validatedUntil = new Map<string, number>();
  let validationEpoch = 0;

  function markValidated(token: string, grant: Grant) {
    const currentTime = now();
    const until = Math.min(currentTime + validationCacheTTLMS, grant.expires);
    if (validationCacheTTLMS > 0 && until > currentTime) validatedUntil.set(token, until);
    else validatedUntil.delete(token);
  }
  function invalidateUserValidation(userID: string) {
    validationEpoch++;
    for (const [token, grant] of grants) {
      if (grant.userID === userID) validatedUntil.delete(token);
    }
  }
  function revoke(token: string) {
    validationEpoch++;
    grants.delete(token);
    validatedUntil.delete(token);
    onRevoke(token);
  }
  async function valid(grant: Grant) {
    if (grant.expires <= now()) return false;
    if (grant.sshKeyID) {
      const keys = await drizzleTransaction(database.client)
        .select({ id: operation.id })
        .from(operation)
        .where(
          and(
            eq(operation.id, grant.sshKeyID),
            eq(operation.kind, USER_SSH_KEY_KIND),
            eq(operation.scopeType, "user"),
            eq(operation.scopeId, grant.userID),
            eq(operation.state, "active"),
          ),
        )
        .limit(1);
      if (!keys.length) return false;
    } else {
      if (!grant.sessionID) return false;
      const sessions = await drizzleTransaction(database.client)
        .select({ id: authSession.id })
        .from(authSession)
        .where(
          and(
            eq(authSession.id, grant.sessionID),
            eq(authSession.userId, grant.userID),
            gt(authSession.expiresAt, expression`now()`),
            ne(authSession.loginMethod, "identity-test"),
            or(
              ne(authSession.loginMethod, "sso"),
              gt(authSession.authenticatedAt, expression`now()-interval '24 hours'`),
            ),
          ),
        );
      if (!sessions.length) return false;
    }
    try {
      await access.requireRuntime(grant.userID, grant.attemptID, grant.channel);
      return true;
    } catch (cause) {
      if (cause instanceof CommandError) return false;
      throw cause;
    }
  }
  const MAX_GRANTS = 4_096;
  function pruneGrants() {
    const currentTime = now();
    for (const [token, existing] of grants) {
      if (existing.expires <= currentTime) {
        grants.delete(token);
        validatedUntil.delete(token);
      }
    }
    while (grants.size >= MAX_GRANTS) {
      const oldest = grants.keys().next().value;
      if (oldest === undefined) break;
      revoke(oldest);
    }
  }
  return {
    async issue(grant: Grant) {
      if (!(await valid(grant))) throw new CommandError("forbidden", "Runtime access required");
      pruneGrants();
      const token = crypto.randomUUID();
      grants.set(token, grant);
      return token;
    },
    async authorize(
      request: Request,
      attemptID: string,
      channel: "app" | "ide",
      appChannel = "app",
    ) {
      const token = request.headers
        .get("cookie")
        ?.split(";")
        .map((part) => part.trim().split("="))
        .find(([name]) => name === "kabiro_runtime_access")?.[1];
      if (!token) return undefined;
      const grant = grants.get(token);
      if (!matchesGrantScope(grant, attemptID, channel, appChannel)) return undefined;
      if (isCacheableAssetRequest(request)) {
        const validUntil = validatedUntil.get(token);
        const currentTime = now();
        if (validUntil !== undefined && validUntil > currentTime && grant.expires > currentTime)
          return token;
      }
      const epochBefore = validationEpoch;
      if (!(await valid(grant)) || grants.get(token) !== grant) {
        revoke(token);
        return undefined;
      }
      if (validationEpoch === epochBefore) markValidated(token, grant);
      return token;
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
      if (!(await valid(grant)) || grants.get(token) !== grant) {
        revoke(token);
        return undefined;
      }
      grants.delete(token);
      validatedUntil.delete(token);
      const accessToken = crypto.randomUUID();
      grants.set(accessToken, grant);
      markValidated(accessToken, grant);
      url.searchParams.delete("kabiro-grant");
      if (channel === "app" && cookiePath === "/")
        stripInternalAppPrefix(url, attemptID, appChannel);
      const headers = buildRedeemHeaders(
        url,
        accessToken,
        cookiePath,
        grant,
        attemptID,
        channel,
        appChannel,
      );
      return new Response(null, {
        status: 302,
        headers,
      });
    },
    has(token: string) {
      const grant = grants.get(token);
      return Boolean(grant && grant.expires > now());
    },
    async user(token: string) {
      const grant = grants.get(token);
      if (!grant || !(await valid(grant)) || grants.get(token) !== grant)
        throw new CommandError("forbidden", "Runtime access revoked");
      return grant.userID;
    },
    revoke,
    revokeAttempt(attemptID: string) {
      for (const [token, grant] of grants) {
        if (grant.attemptID === attemptID) revoke(token);
      }
    },
    async revokeMember(projectID: string, userID: string) {
      invalidateUserValidation(userID);
      const attempts = await drizzleTransaction(database.client)
        .select({ id: runtimeAttempt.id })
        .from(runtimeAttempt)
        .where(eq(runtimeAttempt.projectId, projectID));
      const ids = new Set(attempts.map((attempt) => attempt.id));
      for (const [token, grant] of grants) {
        if (grant.userID === userID && ids.has(grant.attemptID)) revoke(token);
      }
    },
    async revokeWorkspaceMember(workspaceID: string, userID: string) {
      invalidateUserValidation(userID);
      const attempts = await drizzleTransaction(database.client)
        .select({ id: runtimeAttempt.id })
        .from(runtimeAttempt)
        .where(eq(runtimeAttempt.workspaceId, workspaceID));
      const ids = new Set(attempts.map((attempt) => attempt.id));
      for (const [token, grant] of grants)
        if (grant.userID === userID && ids.has(grant.attemptID)) revoke(token);
    },
    async sweep() {
      validationEpoch++;
      validatedUntil.clear();
      for (const [token, grant] of grants) {
        if (!(await valid(grant))) revoke(token);
      }
    },
  };
}
