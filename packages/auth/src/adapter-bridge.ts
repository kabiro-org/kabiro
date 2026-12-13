import { APIError, type DBTransactionAdapter } from "better-auth";
import { eq, sql as expression } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { notifyUserInboxInvalidation } from "#db/invalidation";
import {
  type AccountAccessRevocationRecord,
  type AccountExternalIdentityRecord,
  accountAccess,
  authSession,
  installationSetting,
} from "#db/schema";

export type AuthDatabase = ReturnType<typeof createDatabase>;

const IDENTITY_CANDIDATES_KEY = "identity_configuration_candidates";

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

export async function recordIdentitySetupTest(
  db: AuthDatabase["db"],
  setupCommandID: string,
  userId: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    const [row] = await tx
      .select({ payload: installationSetting.payload })
      .from(installationSetting)
      .where(eq(installationSetting.key, IDENTITY_CANDIDATES_KEY))
      .for("no key update");
    const candidates = Array.isArray(row?.payload?.["candidates"])
      ? (row.payload["candidates"] as Array<Record<string, unknown>>)
      : [];
    const index = candidates.findIndex(
      (item) => item["id"] === setupCommandID && item["state"] === "saved",
    );
    if (index === -1) throw new APIError("CONFLICT", { message: "Sign-in setup changed" });
    const testedAt = new Date().toISOString();
    const updatedCandidates = candidates.map((item, i) =>
      i === index ? { ...item, tested: true, testedAt, testedUserId: userId } : item,
    );
    await tx
      .update(installationSetting)
      .set({
        payload: { ...row?.payload, candidates: updatedCandidates },
        updatedAt: expression`now()`,
      })
      .where(eq(installationSetting.key, IDENTITY_CANDIDATES_KEY));
  });
}

async function applyDirectoryReconciliation<
  T extends { disabledAt: Date | null; directoryDisabledAt: Date | null },
>(
  active: boolean,
  ops: {
    read: () => Promise<T | undefined>;
    updateAccess: (current: T) => Promise<void>;
    deleteSessions: () => Promise<unknown>;
    notify: () => Promise<void>;
  },
): Promise<void> {
  const current = await ops.read();
  if (!current) return;
  if (active ? current.directoryDisabledAt !== null : true) {
    await ops.updateAccess(current);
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
    await applyDirectoryReconciliation(active, {
      read: async () =>
        (await txAdapter.findOne<{
          userId: string;
          disabledAt: Date | null;
          directoryDisabledAt: Date | null;
          revocation?: AccountAccessRevocationRecord | null;
        }>({
          model: "accountAccess",
          where: [{ field: "userId", value: userId }],
        })) ?? undefined,
      updateAccess: async (current) => {
        const now = new Date();
        const prev = current.revocation;
        await txAdapter.update({
          model: "accountAccess",
          where: [{ field: "userId", value: userId }],
          update: {
            directoryDisabledAt: active ? null : now,
            updatedAt: now,
            revocation: {
              state: "pending",
              version: (prev?.version ?? 0) + 1,
              processedVersion: prev?.processedVersion ?? 0,
              updatedAt: now.toISOString(),
            },
          },
        });
      },
      deleteSessions: () =>
        txAdapter.deleteMany({ model: "session", where: [{ field: "userId", value: userId }] }),
      notify: () =>
        notifyUserInboxInvalidation(db, userId, { includeAuth: true, includeShared: true }),
    });
    return;
  }

  await db.transaction((tx) =>
    applyDirectoryReconciliation(active, {
      read: async () =>
        (
          await tx
            .select({
              disabledAt: accountAccess.disabledAt,
              directoryDisabledAt: accountAccess.directoryDisabledAt,
            })
            .from(accountAccess)
            .where(eq(accountAccess.userId, userId))
            .for("no key update")
        )[0],
      updateAccess: async () => {
        await tx
          .update(accountAccess)
          .set({
            directoryDisabledAt: active ? null : expression`now()`,
            updatedAt: expression`now()`,
            revocation: expression`jsonb_build_object(
              'state', 'pending',
              'version', COALESCE((${accountAccess.revocation}->>'version')::bigint, 0) + 1,
              'processedVersion', COALESCE((${accountAccess.revocation}->>'processedVersion')::bigint, 0),
              'updatedAt', now()::text
            )`,
          })
          .where(eq(accountAccess.userId, userId));
      },
      deleteSessions: async () => {
        await tx.delete(authSession).where(eq(authSession.userId, userId));
      },
      notify: () =>
        notifyUserInboxInvalidation(tx, userId, { includeAuth: true, includeShared: true }),
    }),
  );
}
