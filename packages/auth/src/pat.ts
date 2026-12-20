import { createHash, randomBytes } from "node:crypto";
import { and, desc, eq, gt, isNull, lt, or } from "drizzle-orm";
import { authUser, personalAccessToken } from "#db/schema";
import { type AuthDatabase, emergencyAdministratorID, type IdentityPolicy } from "./policy";
import { hasActivePolicySession } from "./session-access";

const PAT_PREFIX = "kabiro_pat_";
const ALLOWED_MCP_SCOPES = new Set(["kabiro:read", "kabiro:work"]);

export type PersonalAccessTokenSummary = {
  id: string;
  name: string;
  prefix: string;
  scopes: string[];
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
};

export function hashPersonalAccessToken(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

export function extractBearerToken(request: Request): string | null {
  const header = request.headers.get("authorization");
  if (!header) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  const token = match?.[1];
  return token?.startsWith(PAT_PREFIX) ? token : null;
}

export function createPersonalAccessTokenHelpers(database: AuthDatabase, policy: IdentityPolicy) {
  const { db } = database;

  return {
    async createPersonalAccessToken(input: {
      userId: string;
      name: string;
      scopes?: readonly string[] | undefined;
      expiresInDays?: number | undefined;
    }): Promise<PersonalAccessTokenSummary & { token: string }> {
      const scopes = (input.scopes?.length ? input.scopes : ["kabiro:read", "kabiro:work"]).filter(
        (s) => ALLOWED_MCP_SCOPES.has(s),
      );
      if (!scopes.includes("kabiro:read")) scopes.unshift("kabiro:read");
      const raw = `${PAT_PREFIX}${randomBytes(24).toString("hex")}`;
      const id = crypto.randomUUID();
      const prefix = raw.slice(0, PAT_PREFIX.length + 8);
      const expiresAt =
        input.expiresInDays && input.expiresInDays > 0
          ? new Date(Date.now() + input.expiresInDays * 86_400_000)
          : null;
      const [row] = await db
        .insert(personalAccessToken)
        .values({
          id,
          userId: input.userId,
          name: input.name.trim().slice(0, 120) || "MCP access token",
          prefix,
          tokenHash: hashPersonalAccessToken(raw),
          scopes,
          expiresAt,
        })
        .returning();
      if (!row) throw new Error("Personal access token was not persisted");
      return {
        id: row.id,
        name: row.name,
        prefix: row.prefix,
        scopes: row.scopes,
        createdAt: row.createdAt.toISOString(),
        lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
        expiresAt: row.expiresAt?.toISOString() ?? null,
        token: raw,
      };
    },

    async listPersonalAccessTokens(userId: string): Promise<PersonalAccessTokenSummary[]> {
      const rows = await db
        .select({
          id: personalAccessToken.id,
          name: personalAccessToken.name,
          prefix: personalAccessToken.prefix,
          scopes: personalAccessToken.scopes,
          createdAt: personalAccessToken.createdAt,
          lastUsedAt: personalAccessToken.lastUsedAt,
          expiresAt: personalAccessToken.expiresAt,
        })
        .from(personalAccessToken)
        .where(and(eq(personalAccessToken.userId, userId), isNull(personalAccessToken.revokedAt)))
        .orderBy(desc(personalAccessToken.createdAt));
      return rows.map((row) => ({
        id: row.id,
        name: row.name,
        prefix: row.prefix,
        scopes: row.scopes,
        createdAt: row.createdAt.toISOString(),
        lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
        expiresAt: row.expiresAt?.toISOString() ?? null,
      }));
    },

    async revokePersonalAccessToken(userId: string, tokenId: string): Promise<boolean> {
      const [revoked] = await db
        .update(personalAccessToken)
        .set({ revokedAt: new Date() })
        .where(
          and(
            eq(personalAccessToken.id, tokenId),
            eq(personalAccessToken.userId, userId),
            isNull(personalAccessToken.revokedAt),
          ),
        )
        .returning({ id: personalAccessToken.id });
      return Boolean(revoked);
    },

    async mcpSession(request: Request): Promise<{ userID: string; scopes: string[] }> {
      const raw = extractBearerToken(request);
      if (!raw) throw new Error("Missing Kabiro personal access token");
      const now = new Date();
      const [row] = await db
        .select({
          id: personalAccessToken.id,
          userId: personalAccessToken.userId,
          scopes: personalAccessToken.scopes,
          disabledAt: authUser.disabledAt,
        })
        .from(personalAccessToken)
        .innerJoin(authUser, eq(authUser.id, personalAccessToken.userId))
        .where(
          and(
            eq(personalAccessToken.tokenHash, hashPersonalAccessToken(raw)),
            isNull(personalAccessToken.revokedAt),
            or(isNull(personalAccessToken.expiresAt), gt(personalAccessToken.expiresAt, now)),
          ),
        )
        .limit(1);
      if (!row || row.disabledAt) throw new Error("Invalid or revoked Kabiro access token");
      if (
        policy.provider &&
        row.userId !== emergencyAdministratorID &&
        !(await hasActivePolicySession(db, { userId: row.userId, policy }))
      )
        throw new Error("Active company sign-in session required for MCP access");
      const staleBefore = new Date(now.getTime() - 5 * 60_000);
      void db
        .update(personalAccessToken)
        .set({ lastUsedAt: now })
        .where(
          and(
            eq(personalAccessToken.id, row.id),
            or(
              isNull(personalAccessToken.lastUsedAt),
              lt(personalAccessToken.lastUsedAt, staleBefore),
            ),
          ),
        )
        .catch(() => {});
      return { userID: row.userId, scopes: row.scopes };
    },
  };
}
