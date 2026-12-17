import { APIError, type DBTransactionAdapter } from "better-auth";
import { eq, sql as expression } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { notifyUserInboxInvalidation } from "#db/invalidation";
import { type AccountExternalIdentityRecord, authSession, authUser } from "#db/schema";

export type AuthDatabase = ReturnType<typeof createDatabase>;

export type ExternalIdentityRecord = {
  id: string;
  issuer: string;
  subject: string;
  userId: string;
  directorySubject: string | null;
  createdAt: Date;
};

type ExternalIdentityQuery =
  { issuer: string; subject: string } | { issuer: string; directorySubject: string };

type CreateExternalIdentityInput = {
  issuer: string;
  subject: string;
  userId: string;
  directorySubject?: string | null;
};

export type ExternalIdentityStore = {
  findExternalIdentity(query: ExternalIdentityQuery): Promise<ExternalIdentityRecord | null>;
  createExternalIdentity(
    database: DBTransactionAdapter,
    input: CreateExternalIdentityInput,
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
  directorySubject: typeof entry.directorySubject === "string" ? entry.directorySubject : null,
  createdAt: new Date(entry.createdAt),
});

export function createExternalIdentityStore(db: AuthDatabase["db"]): ExternalIdentityStore {
  async function findExternalIdentity(
    query: ExternalIdentityQuery,
  ): Promise<ExternalIdentityRecord | null> {
    const field = "subject" in query ? "subject" : "directorySubject";
    const value = "subject" in query ? query.subject : query.directorySubject;
    const [row] = await db
      .select({ userId: authUser.id, externalIdentities: authUser.externalIdentities })
      .from(authUser)
      .where(
        expression`${authUser.externalIdentities} @> jsonb_build_array(jsonb_build_object('issuer', ${query.issuer}::text, ${field}::text, ${value}::text)) AND ${authUser.externalIdentities} <> '[]'::jsonb`,
      )
      .limit(1);
    const match = row?.externalIdentities.find(
      (entry) => entry.issuer === query.issuer && entry[field] === value,
    );
    return row && match ? toExternalIdentity(row.userId, match) : null;
  }

  async function createExternalIdentity(
    database: DBTransactionAdapter,
    input: CreateExternalIdentityInput,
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
      directorySubject: input.directorySubject ?? null,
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

export async function reconcileDirectoryAccess(
  db: AuthDatabase["db"],
  userId: string,
  active: boolean,
  txAdapter?: DBTransactionAdapter,
): Promise<void> {
  const apply = async (
    current: { disabledAt: Date | null; directoryDisabledAt: Date | null } | null,
    update: (directoryDisabledAt: Date | null, updatedAt: Date) => Promise<unknown>,
    deleteSessions: () => Promise<unknown>,
    notifyTarget: Parameters<typeof notifyUserInboxInvalidation>[0],
  ) => {
    if (!current) return;
    const toggle = !active || current.directoryDisabledAt !== null;
    if (toggle) {
      const now = new Date();
      await update(active ? null : now, now);
    }
    if (!active || current.disabledAt !== null) await deleteSessions();
    if (toggle)
      await notifyUserInboxInvalidation(notifyTarget, userId, {
        includeAuth: true,
        includeShared: true,
      });
  };

  if (txAdapter) {
    const where = [{ field: "id", value: userId }];
    const current = await txAdapter.findOne<{
      disabledAt: Date | null;
      directoryDisabledAt: Date | null;
    }>({ model: "user", where });
    return apply(
      current,
      (directoryDisabledAt, updatedAt) =>
        txAdapter.update({ model: "user", where, update: { directoryDisabledAt, updatedAt } }),
      () => txAdapter.deleteMany({ model: "session", where: [{ field: "userId", value: userId }] }),
      db,
    );
  }

  await db.transaction(async (tx) => {
    const [current] = await tx
      .select({
        disabledAt: authUser.disabledAt,
        directoryDisabledAt: authUser.directoryDisabledAt,
      })
      .from(authUser)
      .where(eq(authUser.id, userId));
    await apply(
      current ?? null,
      (directoryDisabledAt, updatedAt) =>
        tx.update(authUser).set({ directoryDisabledAt, updatedAt }).where(eq(authUser.id, userId)),
      () => tx.delete(authSession).where(eq(authSession.userId, userId)),
      tx,
    );
  });
}
