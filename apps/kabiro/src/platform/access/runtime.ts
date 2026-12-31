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
  sessionExpiresAtMs?: number;
  sshKeyID?: string;
  ownerToken?: string;
  authorizedProjectID?: string;
  expires: number;
  mode: "embedded" | "top-level";
};
type StoredGrant = Pick<Grant, "attemptID" | "channel" | "userID" | "mode" | "expires"> & {
  readonly projectID: string;
  readonly appChannel: string | undefined;
  readonly sessionID: string | undefined;
  readonly sessionExpiresAtMs: number | undefined;
  readonly ownerToken: string | undefined;
  readonly sshKeyID: string | undefined;
  readonly cookieName?: string;
};
export type RuntimeIdentityPolicyReader = () => { readonly companySignIn: boolean };

const DEFAULT_COOKIE_TTL_MS = 15 * 60 * 1_000;
const MAX_GRANTS = 8_192;
const MAX_TIMER_DELAY_MS = 2_147_483_647;
const COOKIE_NAME = "kabiro_runtime_access";
const HOST_COOKIE_NAME = "__Host-kabiro_runtime_access";

const cookieAttributes = (mode: Grant["mode"], secure: boolean) =>
  mode === "embedded"
    ? "HttpOnly; SameSite=None; Secure; Partitioned"
    : `HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;
const capExpiry = (targetMs: number, sessionExpiresAtMs: number | undefined) =>
  sessionExpiresAtMs !== undefined && Number.isFinite(sessionExpiresAtMs)
    ? Math.min(targetMs, sessionExpiresAtMs)
    : targetMs;
const stripRootAppPrefix = (url: URL, attemptID: string, appChannel: string) => {
  const hit = [
    `/runtime/${attemptID}/preview/${appChannel}`,
    ...(appChannel === "app" ? [`/runtime/${attemptID}/app`] : []),
  ].find((p) => url.pathname === p || url.pathname.startsWith(`${p}/`));
  if (hit) url.pathname = url.pathname.slice(hit.length) || "/";
};

export function createRuntimeAccess(
  database: ReturnType<typeof createDatabase>,
  onRevoke: (match: string | ((token: string) => boolean)) => void,
  options?: { now?: () => number; cookieTtlMs?: number },
) {
  const now = options?.now ?? Date.now;
  const cookieTtlMs = options?.cookieTtlMs ?? DEFAULT_COOKIE_TTL_MS;
  const map = new Map<string, StoredGrant>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();

  const clearTimer = (token: string) => {
    const timer = timers.get(token);
    if (!timer) return;
    clearTimeout(timer);
    timers.delete(token);
  };
  const drop = (token: string) => {
    clearTimer(token);
    if (!map.delete(token)) return false;
    onRevoke(token);
    return true;
  };
  const scheduleExpiry = (token: string, expiresAtMs: number) => {
    clearTimer(token);
    const remaining = expiresAtMs - now();
    if (remaining <= 0) {
      drop(token);
      return;
    }
    const timer = setTimeout(
      () => {
        timers.delete(token);
        const current = map.get(token);
        if (!current) return;
        if (current.expires <= now()) drop(token);
        else scheduleExpiry(token, current.expires);
      },
      Math.min(remaining, MAX_TIMER_DELAY_MS),
    );
    timer.unref();
    timers.set(token, timer);
  };
  const get = (token: string): StoredGrant | undefined => {
    const entry = map.get(token);
    if (!entry) return undefined;
    if (entry.expires <= now()) {
      drop(token);
      return undefined;
    }
    return entry;
  };
  const mint = (entry: StoredGrant): string => {
    const t = now();
    if (map.size >= MAX_GRANTS) {
      for (const [k, g] of [...map]) if (g.expires <= t) drop(k);
      while (map.size >= MAX_GRANTS) {
        const oldest = map.keys().next().value;
        if (oldest === undefined) break;
        drop(oldest);
      }
    }
    const token = randomBytes(24).toString("base64url");
    map.set(token, entry);
    scheduleExpiry(token, entry.expires);
    return token;
  };
  const matches = (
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
  const revokeWhere = (pred: (g: StoredGrant) => boolean) => {
    for (const [k, g] of [...map]) if (pred(g)) drop(k);
  };

  return {
    async issue(grant: Grant) {
      const expires = capExpiry(grant.expires, grant.sessionExpiresAtMs);
      if (expires <= now() || (!grant.sshKeyID && !grant.sessionID))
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
      return mint({
        attemptID: grant.attemptID,
        projectID,
        channel: grant.channel,
        appChannel: grant.appChannel,
        sessionID: grant.sessionID,
        sessionExpiresAtMs: grant.sessionExpiresAtMs,
        ownerToken: grant.ownerToken,
        sshKeyID: grant.sshKeyID,
        userID: grant.userID,
        mode: grant.mode,
        expires,
      });
    },
    get,
    async authorize(
      request: Request,
      attemptID: string,
      channel: "app" | "ide",
      appChannel = "app",
    ) {
      for (const raw of (request.headers.get("cookie") ?? "").split(";")) {
        const part = raw.trim();
        const name = part.slice(0, part.indexOf("="));
        if (name !== COOKIE_NAME && name !== HOST_COOKIE_NAME) continue;
        const prefix = `${name}=`;
        if (!part.startsWith(prefix) || part.length <= prefix.length) continue;
        const token = part.slice(prefix.length);
        const entry = get(token);
        if (
          matches(entry, attemptID, channel, appChannel) &&
          name === (entry.cookieName ?? COOKIE_NAME)
        )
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
      const entry = token ? get(token) : undefined;
      if (!token || !matches(entry, attemptID, channel, appChannel) || entry.cookieName)
        return undefined;
      clearTimer(token);
      map.delete(token);
      const t = now();
      // Bootstrap grants expire quickly; redemption starts the normal session lifetime,
      // capped by the authorizing identity session's effective deadline when present.
      const cookieExp = capExpiry(t + cookieTtlMs, entry.sessionExpiresAtMs);
      if (cookieExp <= t) return undefined;
      const cookieName =
        url.protocol === "https:" && cookiePath === "/" ? HOST_COOKIE_NAME : COOKIE_NAME;
      const accessToken = mint({ ...entry, expires: cookieExp, cookieName });
      url.searchParams.delete("kabiro-grant");
      const isRootApp = channel === "app" && cookiePath === "/";
      if (isRootApp) stripRootAppPrefix(url, attemptID, appChannel);
      const attrs = cookieAttributes(entry.mode, url.protocol === "https:");
      const maxAge = Math.max(1, Math.floor((cookieExp - t) / 1_000));
      const headers = new Headers({
        location: url.toString(),
        "referrer-policy": "no-referrer",
        "cache-control": "no-store",
        "set-cookie": `${cookieName}=${accessToken}; Path=${cookiePath}; ${attrs}; Max-Age=${maxAge}`,
      });
      if (isRootApp) {
        for (const p of [
          `/runtime/${attemptID}/app/`,
          `/runtime/${attemptID}/preview/${appChannel}/`,
        ])
          headers.append("set-cookie", `${COOKIE_NAME}=; Path=${p}; ${attrs}; Max-Age=0`);
      }
      return new Response(null, { status: 302, headers });
    },
    has: (token: string) => Boolean(get(token)),
    async user(token: string) {
      const entry = get(token);
      if (!entry) throw new CommandError("forbidden", "Runtime access revoked");
      return entry.userID;
    },
    revoke: (token: string) => void (drop(token) || onRevoke(token)),
    revokeOwner: (ownerToken: string) => revokeWhere((g) => g.ownerToken === ownerToken),
    revokeSession: (sessionID: string) => revokeWhere((g) => g.sessionID === sessionID),
    revokeSSHKey: (sshKeyID: string) => revokeWhere((g) => g.sshKeyID === sshKeyID),
    revokeWorkspaceSSH: (attemptID: string, allowedUserID?: string) =>
      revokeWhere(
        (g) =>
          g.attemptID === attemptID &&
          g.ownerToken === "ssh-gateway" &&
          (!allowedUserID || g.userID !== allowedUserID),
      ),
    revokeUser: (userID: string) => revokeWhere((g) => g.userID === userID),
    revokeMember: async (projectID: string, userID: string) =>
      revokeWhere((g) => g.projectID === projectID && g.userID === userID),
    revokeAll() {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      map.clear();
      onRevoke(() => true);
    },
  };
}
