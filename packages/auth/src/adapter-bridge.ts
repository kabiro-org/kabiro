import { APIError, type DBTransactionAdapter } from "better-auth";
import { sql as expression } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { type AccountExternalIdentityRecord, authUser } from "#db/schema";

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

const toExternalIdentity = (
  userId: string,
  entry: AccountExternalIdentityRecord,
): ExternalIdentityRecord => ({
  id: entry.id,
  issuer: entry.issuer,
  subject: entry.subject,
  userId,
  createdAt: new Date(entry.createdAt),
});

export function createExternalIdentityStore(db: AuthDatabase["db"]): ExternalIdentityStore {
  async function findExternalIdentity(query: {
    issuer: string;
    subject: string;
  }): Promise<ExternalIdentityRecord | null> {
    const [row] = await db
      .select({ userId: authUser.id, externalIdentities: authUser.externalIdentities })
      .from(authUser)
      .where(
        expression`${authUser.externalIdentities} @> jsonb_build_array(jsonb_build_object('issuer', ${query.issuer}::text, 'subject', ${query.subject}::text)) AND ${authUser.externalIdentities} <> '[]'::jsonb`,
      )
      .limit(1);
    const match = row?.externalIdentities.find(
      (entry) => entry.issuer === query.issuer && entry.subject === query.subject,
    );
    return row && match ? toExternalIdentity(row.userId, match) : null;
  }

  async function createExternalIdentity(
    database: DBTransactionAdapter,
    input: { issuer: string; subject: string; userId: string },
  ): Promise<ExternalIdentityRecord> {
    if (await findExternalIdentity({ issuer: input.issuer, subject: input.subject }))
      throw new APIError("CONFLICT", { message: "External identity is already bound" });
    const account = await database.findOne<{
      id: string;
      externalIdentities?: AccountExternalIdentityRecord[] | null;
    }>({ model: "user", where: [{ field: "id", value: input.userId }] });
    if (!account) throw new Error("External identity target user row is missing");
    const existing = Array.isArray(account.externalIdentities) ? account.externalIdentities : [];
    if (existing.some((e) => e.issuer === input.issuer && e.subject === input.subject))
      throw new APIError("CONFLICT", { message: "External identity is already bound" });
    const entry: AccountExternalIdentityRecord = {
      id: crypto.randomUUID(),
      issuer: input.issuer,
      subject: input.subject,
      createdAt: new Date().toISOString(),
    };
    await database.update({
      model: "user",
      where: [{ field: "id", value: input.userId }],
      update: { externalIdentities: [...existing, entry] },
    });
    return toExternalIdentity(input.userId, entry);
  }

  return { findExternalIdentity, createExternalIdentity };
}
