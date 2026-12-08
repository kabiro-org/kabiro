import { createHash } from "node:crypto";
import { and, desc, eq, sql as expression, gt, inArray, like, lte, ne, or } from "drizzle-orm";
import { z } from "zod";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { authSession, authUser, authVerification } from "#db/schema";
import { CommandError } from "../../shared/command-error";
import { logFailure } from "../../platform/server/failure-log";
import { kabiroRequestURL } from "../../platform/server/request-origin";
import type { createDeveloperIDEController } from "./developer-ide-controller";
import { developerIDEOrigin } from "./developer-ide-origin";

export interface DeveloperIDEGrant {
  readonly userID: string;
  readonly sessionID: string;
  readonly epoch: number;
  readonly expires: number;
  readonly embedded: boolean;
}
export const developerIDEPath = (userID: string, epoch: number) => `/editor/${userID}/${epoch}/`;

const DEFAULT_VALIDATION_CACHE_TTL_MS = 10_000;
const STATIC_ASSET_PATH =
  /\.(?:m?js|cjs|css|map|wasm|woff2?|ttf|otf|eot|svg|png|jpe?g|gif|ico|webp|avif)$/i;
const storedGrantSchema = z.object({
  userID: z.string(),
  sessionID: z.string(),
  epoch: z.number().int().positive(),
  expires: z.number().int(),
  embedded: z.boolean(),
  kind: z.enum(["exchange", "access"]),
});
type StoredGrant = z.infer<typeof storedGrantSchema>;

const isCacheableAssetRequest = (request: Request, url: URL) =>
  (request.method === "GET" || request.method === "HEAD") &&
  !request.headers.has("upgrade") &&
  request.headers.get("sec-fetch-mode") !== "navigate" &&
  !url.pathname.includes("/__kabiro/") &&
  STATIC_ASSET_PATH.test(url.pathname);

export function createDeveloperIDEAccess(
  database: ReturnType<typeof createDatabase>,
  editors: ReturnType<typeof createDeveloperIDEController>,
  kabiroOrigin: string,
  onRevoke: (token: string) => void,
  options?: { now?: () => number; validationCacheTTLMS?: number },
) {
  const now = options?.now ?? Date.now;
  const validationCacheTTLMS = options?.validationCacheTTLMS ?? DEFAULT_VALIDATION_CACHE_TTL_MS;
  const prefix = (userID: string) => `kabiro-editor:${userID}:`;
  const identifier = (token: string, userID: string) =>
    prefix(userID) + createHash("sha256").update(token).digest("hex");
  const grants = new Map<string, DeveloperIDEGrant>();
  const validatedUntil = new Map<string, number>();
  let validationEpoch = 0;

  function markValidated(token: string, grant: DeveloperIDEGrant) {
    const currentTime = now();
    const until = Math.min(currentTime + validationCacheTTLMS, grant.expires);
    if (validationCacheTTLMS > 0 && until > currentTime) validatedUntil.set(token, until);
    else validatedUntil.delete(token);
  }
  function forget(token: string) {
    validationEpoch++;
    grants.delete(token);
    validatedUntil.delete(token);
    onRevoke(token);
  }
  function decode(value: string): StoredGrant | undefined {
    try {
      const parsed = storedGrantSchema.safeParse(JSON.parse(value));
      return parsed.success ? parsed.data : undefined;
    } catch (cause) {
      logFailure("Stored developer IDE grant could not be decoded", cause);
      return undefined;
    }
  }
  async function load(token: string, userID: string, kind: StoredGrant["kind"]) {
    const [row] = await database.db
      .select({ value: authVerification.value })
      .from(authVerification)
      .where(
        and(
          eq(authVerification.identifier, identifier(token, userID)),
          gt(authVerification.expiresAt, expression`now()`),
        ),
      );
    const grant = row && decode(row.value);
    return grant?.userID === userID && grant.kind === kind ? grant : undefined;
  }
  async function revoke(token: string, userID: string) {
    forget(token);
    await database.db
      .delete(authVerification)
      .where(eq(authVerification.identifier, identifier(token, userID)));
  }
  async function save(token: string, grant: StoredGrant) {
    const evicted = await database.client.begin(async (sql) => {
      const db = drizzleTransaction(sql);
      await db
        .select({ id: authUser.id })
        .from(authUser)
        .where(eq(authUser.id, grant.userID))
        .for("update");
      const owned = like(authVerification.identifier, `${prefix(grant.userID)}%`);
      await db
        .delete(authVerification)
        .where(and(owned, lte(authVerification.expiresAt, expression`now()`)));
      const evicted = await db
        .delete(authVerification)
        .where(
          inArray(
            authVerification.id,
            db
              .select({ id: authVerification.id })
              .from(authVerification)
              .where(owned)
              .orderBy(desc(authVerification.createdAt), desc(authVerification.id))
              .offset(31),
          ),
        )
        .returning({ identifier: authVerification.identifier });
      await db.insert(authVerification).values({
        id: crypto.randomUUID(),
        identifier: identifier(token, grant.userID),
        value: JSON.stringify(grant),
        expiresAt: new Date(grant.expires),
      });
      return evicted;
    });
    for (const [current, cached] of grants)
      if (evicted.some((row) => row.identifier === identifier(current, cached.userID)))
        forget(current);
  }
  async function valid(grant: DeveloperIDEGrant) {
    if (grant.expires <= now()) return false;
    const sessions = await database.db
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
    try {
      const current = await editors.get(grant.userID);
      return (
        current.epoch === grant.epoch &&
        (current.state === "ready" || current.state === "preparing")
      );
    } catch (cause) {
      if (cause instanceof CommandError) return false;
      throw cause;
    }
  }
  const grantMatches = (grant: DeveloperIDEGrant, url: URL, userID: string, epoch: number) =>
    grant.userID === userID &&
    grant.epoch === epoch &&
    url.origin === developerIDEOrigin(kabiroOrigin, grant.userID, grant.epoch);

  return {
    async issue(grant: DeveloperIDEGrant) {
      if (!(await valid(grant))) throw new CommandError("forbidden", "Editor access required");
      const token = crypto.randomUUID();
      await save(token, { ...grant, kind: "exchange" });
      return token;
    },
    async redeem(url: URL, userID: string, epoch: number) {
      const token = url.searchParams.get("kabiro-grant");
      const grant = token ? await load(token, userID, "exchange") : undefined;
      if (!token || !grant || !grantMatches(grant, url, userID, epoch)) return undefined;
      if (!(await valid(grant))) {
        await revoke(token, userID);
        return undefined;
      }
      const consumed = await database.db
        .delete(authVerification)
        .where(
          and(
            eq(authVerification.identifier, identifier(token, userID)),
            gt(authVerification.expiresAt, expression`now()`),
          ),
        )
        .returning({ id: authVerification.id });
      if (!consumed.length) return undefined;
      const accessToken = crypto.randomUUID();
      await save(accessToken, { ...grant, kind: "access" });
      grants.set(accessToken, grant);
      markValidated(accessToken, grant);
      url.searchParams.delete("kabiro-grant");
      return new Response(null, {
        status: 302,
        headers: {
          location: url.href,
          "referrer-policy": "no-referrer",
          "cache-control": "no-store",
          "set-cookie": `kabiro_editor_access=${accessToken}; Path=${developerIDEPath(userID, epoch)}; HttpOnly; ${grant.embedded ? "SameSite=None; Secure; Partitioned" : `SameSite=Lax${url.protocol === "https:" ? "; Secure" : ""}`}; Max-Age=28800`,
        },
      });
    },
    async authorize(request: Request, userID: string, epoch: number) {
      const token = request.headers
        .get("cookie")
        ?.split(";")
        .map((value) => value.trim().split("="))
        .find(([name]) => name === "kabiro_editor_access")?.[1];
      const url = kabiroRequestURL(request, kabiroOrigin);
      if (token && isCacheableAssetRequest(request, url)) {
        const cached = grants.get(token);
        const validUntil = validatedUntil.get(token);
        const currentTime = now();
        if (
          cached &&
          validUntil !== undefined &&
          validUntil > currentTime &&
          cached.expires > currentTime
        ) {
          if (!grantMatches(cached, url, userID, epoch)) {
            forget(token);
            return undefined;
          }
          return { token, grant: cached };
        }
      }
      const epochBefore = validationEpoch;
      const grant = token ? await load(token, userID, "access") : undefined;
      if (!token || !grant || !grantMatches(grant, url, userID, epoch)) {
        if (token) forget(token);
        return undefined;
      }
      if (!(await valid(grant))) {
        await revoke(token, userID);
        return undefined;
      }
      grants.set(token, grant);
      if (validationEpoch === epochBefore) markValidated(token, grant);
      return { token, grant };
    },
    has(token: string) {
      const grant = grants.get(token);
      return Boolean(grant && grant.expires > now());
    },
    async revokeUser(userID: string) {
      validationEpoch++;
      for (const [token, grant] of grants) if (grant.userID === userID) forget(token);
      await database.db
        .delete(authVerification)
        .where(like(authVerification.identifier, `${prefix(userID)}%`));
    },
    async sweep(userID?: string) {
      validationEpoch++;
      for (const [token, grant] of grants)
        if (!userID || grant.userID === userID) validatedUntil.delete(token);
      for (const [token, grant] of grants)
        if (
          (!userID || grant.userID === userID) &&
          (!(await load(token, grant.userID, "access")) || !(await valid(grant)))
        )
          await revoke(token, grant.userID);
      await database.db
        .delete(authVerification)
        .where(
          and(
            like(authVerification.identifier, "kabiro-editor:%"),
            lte(authVerification.expiresAt, expression`now()`),
          ),
        );
      if (!userID) return;
      const rows = await database.db
        .select({ id: authVerification.id, value: authVerification.value })
        .from(authVerification)
        .where(like(authVerification.identifier, `${prefix(userID)}%`));
      for (const row of rows) {
        const grant = decode(row.value);
        if (!grant || !(await valid(grant)))
          await database.db.delete(authVerification).where(eq(authVerification.id, row.id));
      }
    },
  };
}
