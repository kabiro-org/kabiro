import { APIError, type DBTransactionAdapter } from "better-auth";
import { eq, sql as expression } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { notifyUserInboxInvalidation } from "#db/invalidation";
import { type AccountExternalIdentityRecord, accountAccess, authSession } from "#db/schema";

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
  | { issuer: string; subject: string }
  | { issuer: string; directorySubject: string };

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

function toExternalIdentity(
  userId: string,
  entry: AccountExternalIdentityRecord,
): ExternalIdentityRecord {
  return {
    id: entry.id,
    issuer: entry.issuer,
    subject: entry.subject,
    userId,
    directorySubject: typeof entry.directorySubject === "string" ? entry.directorySubject : null,
    createdAt: new Date(entry.createdAt),
  };
}

export function createExternalIdentityStore(db: AuthDatabase["db"]): ExternalIdentityStore {
  async function findExternalIdentity(
    query: ExternalIdentityQuery,
  ): Promise<ExternalIdentityRecord | null> {
    const field = "subject" in query ? "subject" : "directorySubject";
    const value = "subject" in query ? query.subject : query.directorySubject;
    const [row] = await db
      .select({
        userId: accountAccess.userId,
        externalIdentities: accountAccess.externalIdentities,
      })
      .from(accountAccess)
      .where(
        expression`${accountAccess.externalIdentities} @> jsonb_build_array(jsonb_build_object('issuer', ${query.issuer}::text, ${field}::text, ${value}::text)) AND ${accountAccess.externalIdentities} <> '[]'::jsonb`,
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
    if (await findExternalIdentity({ issuer: input.issuer, subject: input.subject })) {
      throw new APIError("CONFLICT", { message: "External identity is already bound" });
    }
    const account = await database.findOne<{
      userId: string;
      externalIdentities?: AccountExternalIdentityRecord[] | null;
    }>({
      model: "accountAccess",
      where: [{ field: "userId", value: input.userId }],
    });
    if (!account) throw new Error("External identity target account_access row is missing");
    const existing = Array.isArray(account.externalIdentities) ? account.externalIdentities : [];
    if (
      existing.some((entry) => entry.issuer === input.issuer && entry.subject === input.subject)
    ) {
      throw new APIError("CONFLICT", { message: "External identity is already bound" });
    }
    const entry: AccountExternalIdentityRecord = {
      id: crypto.randomUUID(),
      issuer: input.issuer,
      subject: input.subject,
      directorySubject: input.directorySubject ?? null,
      createdAt: new Date().toISOString(),
    };
    await database.update({
      model: "accountAccess",
      where: [{ field: "userId", value: input.userId }],
      update: { externalIdentities: [...existing, entry] },
    });
    return toExternalIdentity(input.userId, entry);
  }

  return { findExternalIdentity, createExternalIdentity };
}

type DirectoryAccessOps = {
  find(): Promise<{ disabledAt: Date | null; directoryDisabledAt: Date | null } | null>;
  updateDirectoryDisabled(directoryDisabledAt: Date | null, updatedAt: Date): Promise<void>;
  deleteSessions(): Promise<void>;
  notify(): Promise<void>;
};

async function applyDirectoryAccess(active: boolean, ops: DirectoryAccessOps): Promise<void> {
  const current = await ops.find();
  if (!current) return;
  if (!active || current.directoryDisabledAt !== null) {
    const now = new Date();
    await ops.updateDirectoryDisabled(active ? null : now, now);
    if (!active || current.disabledAt !== null) await ops.deleteSessions();
    await ops.notify();
  } else if (current.disabledAt !== null) {
    await ops.deleteSessions();
  }
}

export async function reconcileDirectoryAccess(
  db: AuthDatabase["db"],
  userId: string,
  active: boolean,
  txAdapter?: DBTransactionAdapter,
): Promise<void> {
  if (txAdapter) {
    await applyDirectoryAccess(active, {
      find: () =>
        txAdapter.findOne<{ disabledAt: Date | null; directoryDisabledAt: Date | null }>({
          model: "accountAccess",
          where: [{ field: "userId", value: userId }],
        }),
      updateDirectoryDisabled: async (directoryDisabledAt, updatedAt) => {
        await txAdapter.update({
          model: "accountAccess",
          where: [{ field: "userId", value: userId }],
          update: { directoryDisabledAt, updatedAt },
        });
      },
      deleteSessions: async () => {
        await txAdapter.deleteMany({
          model: "session",
          where: [{ field: "userId", value: userId }],
        });
      },
      notify: () =>
        notifyUserInboxInvalidation(db, userId, { includeAuth: true, includeShared: true }),
    });
    return;
  }

  await db.transaction(async (tx) => {
    await applyDirectoryAccess(active, {
      find: async () =>
        (
          await tx
            .select({
              disabledAt: accountAccess.disabledAt,
              directoryDisabledAt: accountAccess.directoryDisabledAt,
            })
            .from(accountAccess)
            .where(eq(accountAccess.userId, userId))
            .for("no key update")
        )[0] ?? null,
      updateDirectoryDisabled: async (directoryDisabledAt, updatedAt) => {
        await tx
          .update(accountAccess)
          .set({ directoryDisabledAt, updatedAt })
          .where(eq(accountAccess.userId, userId));
      },
      deleteSessions: async () => {
        await tx.delete(authSession).where(eq(authSession.userId, userId));
      },
      notify: () =>
        notifyUserInboxInvalidation(tx, userId, { includeAuth: true, includeShared: true }),
    });
  });
}
