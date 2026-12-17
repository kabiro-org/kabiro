import { APIError, type DBTransactionAdapter } from "better-auth";
import { and, eq } from "drizzle-orm";
import { type createDatabase, isUniqueViolation } from "#db/client";
import { authExternalIdentity } from "#db/schema";

export type AuthDatabase = ReturnType<typeof createDatabase>;

type ExternalIdentityRecord = {
  id: string;
  issuer: string;
  subject: string;
  userId: string;
  createdAt: Date;
};

export type ExternalIdentityStore = {
  findExternalIdentity(query: {
    issuer: string;
    subject: string;
  }): Promise<ExternalIdentityRecord | null>;
  createExternalIdentity(
    database: DBTransactionAdapter,
    input: { issuer: string; subject: string; userId: string },
  ): Promise<ExternalIdentityRecord>;
};

export function createExternalIdentityStore(db: AuthDatabase["db"]): ExternalIdentityStore {
  async function findExternalIdentity(query: {
    issuer: string;
    subject: string;
  }): Promise<ExternalIdentityRecord | null> {
    const [row] = await db
      .select()
      .from(authExternalIdentity)
      .where(
        and(
          eq(authExternalIdentity.issuer, query.issuer),
          eq(authExternalIdentity.subject, query.subject),
        ),
      )
      .limit(1);
    return row ?? null;
  }

  async function createExternalIdentity(
    _database: DBTransactionAdapter,
    input: { issuer: string; subject: string; userId: string },
  ): Promise<ExternalIdentityRecord> {
    try {
      const [created] = await db
        .insert(authExternalIdentity)
        .values({
          id: crypto.randomUUID(),
          userId: input.userId,
          issuer: input.issuer,
          subject: input.subject,
        })
        .returning();
      if (!created) throw new Error("External identity insert returned no row");
      return created;
    } catch (cause) {
      if (isUniqueViolation(cause))
        throw new APIError("CONFLICT", { message: "External identity is already bound" });
      throw cause;
    }
  }

  return { findExternalIdentity, createExternalIdentity };
}
