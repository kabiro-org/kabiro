import { randomBytes } from "node:crypto";
import type { createDatabase } from "#db/client";
import { CommandError } from "../../shared/command-error";
import { requireRuntimeIn } from "./authority";

type Grant = {
  attemptID: string;
  channel: "app" | "ide";
  appChannel?: string;
  userID: string;
  sessionID?: string;
  sshKeyID?: string;
  ownerToken?: string;
  authorizedProjectID?: string;
  expires: number;
  mode: "embedded" | "top-level";
};
type StoredGrant = Pick<Grant, "attemptID" | "channel" | "userID" | "mode" | "expires"> & {
  readonly projectID: string;
  readonly appChannel: string | undefined;
  readonly ownerToken: string | undefined;
};
export type RuntimeIdentityPolicyReader = () => { readonly companySignIn: boolean };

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

export function createBoundedGrantMap<T extends { expires: number }>(options: {
  max: number;
  now: () => number;
  mintToken: () => string;
  onRemove?: (token: string) => void;
}) {
  const map = new Map<string, T>();
  const remove = (token: string) => {
    if (!map.delete(token)) return false;
    options.onRemove?.(token);
    return true;
  };
  return {
    get(token: string): T | undefined {
      const entry = map.get(token);
      if (!entry) return undefined;
      if (entry.expires <= options.now()) {
        remove(token);
        return undefined;
      }
      return entry;
    },
    mint(entry: T): string {
      const t = options.now();
      if (map.size >= options.max) {
        for (const [k, g] of [...map]) if (g.expires <= t) remove(k);
        while (map.size >= options.max) {
          const oldest = map.keys().next().value;
          if (oldest === undefined) break;
          remove(oldest);
        }
      }
      const token = options.mintToken();
      map.set(token, entry);
      return token;
    },
    take(token: string): T | undefined {
      const entry = map.get(token);
      if (!entry) return undefined;
      map.delete(token);
      return entry;
    },
    remove,
    removeWhere(predicate: (entry: T) => boolean): boolean {
      let removed = false;
      for (const [k, v] of [...map]) if (predicate(v) && remove(k)) removed = true;
      return removed;
    },
    entries: () => [...map],
    find(predicate: (entry: T) => boolean): string | undefined {
      const t = options.now();
      for (const [k, v] of [...map]) {
        if (v.expires <= t) remove(k);
        else if (predicate(v)) return k;
      }
      return undefined;
    },
    clear: () => map.clear(),
  };
}

export function createRuntimeAccess(
  database: ReturnType<typeof createDatabase>,
  onRevoke: (match: string | ((token: string) => boolean)) => void,
  options?: { now?: () => number; cookieTtlMs?: number },
) {
  const now = options?.now ?? Date.now;
  const cookieTtlMs = options?.cookieTtlMs ?? DEFAULT_COOKIE_TTL_MS;
  const grants = createBoundedGrantMap<StoredGrant>({
    max: MAX_GRANTS,
    now,
    mintToken: () => randomBytes(24).toString("base64url"),
    onRemove: (token) => onRevoke(token),
  });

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

  const has = (token: string) => Boolean(grants.get(token));
  const revokeWhere = (predicate: (grant: StoredGrant) => boolean) => {
    grants.removeWhere(predicate);
  };

  return {
    async issue(grant: Grant) {
      if (grant.expires <= now() || (!grant.sshKeyID && !grant.sessionID))
        throw new CommandError("forbidden", "Runtime access required");
      let projectID = grant.authorizedProjectID;
      if (!projectID) {
        try {
          projectID = await requireRuntimeIn(
            database.db,
            grant.userID,
            grant.attemptID,
            grant.channel,
          );
        } catch (cause) {
          if (cause instanceof CommandError)
            throw new CommandError("forbidden", "Runtime access required");
          throw cause;
        }
      }
      return grants.mint({
        attemptID: grant.attemptID,
        projectID,
        channel: grant.channel,
        appChannel: grant.appChannel,
        ownerToken: grant.ownerToken,
        userID: grant.userID,
        mode: grant.mode,
        expires: grant.expires,
      });
    },
    get: (token: string) => grants.get(token),
    findOwner: (ownerToken: string, attemptID: string, channel: "app" | "ide") =>
      grants.find(
        (g) => g.ownerToken === ownerToken && g.attemptID === attemptID && g.channel === channel,
      ),
    async authorize(
      request: Request,
      attemptID: string,
      channel: "app" | "ide",
      appChannel = "app",
    ) {
      return readGrantCookies(request, "kabiro_runtime_access").find((token) =>
        matchesScope(grants.get(token), attemptID, channel, appChannel),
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
      const entry = token ? grants.get(token) : undefined;
      if (!token || !matchesScope(entry, attemptID, channel, appChannel)) return undefined;
      grants.take(token);
      const currentNow = now();
      const cookieExp = Math.min(entry.expires, currentNow + cookieTtlMs);
      const accessToken = grants.mint({ ...entry, expires: cookieExp });
      url.searchParams.delete("kabiro-grant");
      const isRootApp = channel === "app" && cookiePath === "/";
      if (isRootApp) {
        const hit = [
          `/runtime/${attemptID}/preview/${appChannel}`,
          ...(appChannel === "app" ? [`/runtime/${attemptID}/app`] : []),
        ].find((p) => url.pathname === p || url.pathname.startsWith(`${p}/`));
        if (hit) url.pathname = url.pathname.slice(hit.length) || "/";
      }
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
      const entry = grants.get(token);
      if (!entry) throw new CommandError("forbidden", "Runtime access revoked");
      return entry.userID;
    },
    revoke(token: string) {
      if (!grants.remove(token)) onRevoke(token);
    },
    revokeOwner: (ownerToken: string) => revokeWhere((g) => g.ownerToken === ownerToken),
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
