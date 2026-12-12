import { AsyncLocalStorage } from "node:async_hooks";
import { APIError, type DBTransactionAdapter } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { eq, sql as expression } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { notifyUserInboxInvalidation } from "#db/invalidation";
import {
  type AccountExternalIdentityRecord,
  accountAccess,
  authSession,
  betterAuthSchema,
  installationSetting,
} from "#db/schema";

export type AuthDatabase = ReturnType<typeof createDatabase>;

const IDENTITY_CANDIDATES_KEY = "identity_configuration_candidates";

const externalIdentityLockKey = (issuer: string, subject: string) =>
  `access.external_identity:${encodeURIComponent(issuer)}:${encodeURIComponent(subject)}`;

export type ExternalIdentityRecord = {
  id: string;
  issuer: string;
  subject: string;
  userId: string;
  directorySubject: string | null;
  createdAt: Date;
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

function readStringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
}

async function findExternalIdentity(
  activeDB: AuthDatabase["db"],
  whereItems: ReadonlyArray<{ field: string; value: unknown }> | undefined,
): Promise<ExternalIdentityRecord | null> {
  const where = Object.fromEntries((whereItems ?? []).map((item) => [item.field, item.value]));
  const issuer = readStringField(where, "issuer");
  const subject = readStringField(where, "subject");
  if (issuer !== undefined && subject !== undefined) {
    const [row] = await activeDB
      .select({
        userId: accountAccess.userId,
        externalIdentities: accountAccess.externalIdentities,
      })
      .from(accountAccess)
      .where(
        expression`EXISTS (
          SELECT 1
          FROM jsonb_array_elements(${accountAccess.externalIdentities}) AS item
          WHERE item->>'issuer' = ${issuer} AND item->>'subject' = ${subject}
        )`,
      )
      .limit(1);
    const match = row?.externalIdentities.find(
      (entry) => entry.issuer === issuer && entry.subject === subject,
    );
    return row && match ? toExternalIdentity(row.userId, match) : null;
  }

  const directorySubject = readStringField(where, "directorySubject");
  if (issuer !== undefined && directorySubject !== undefined) {
    const [row] = await activeDB
      .select({
        userId: accountAccess.userId,
        externalIdentities: accountAccess.externalIdentities,
      })
      .from(accountAccess)
      .where(
        expression`EXISTS (
          SELECT 1
          FROM jsonb_array_elements(${accountAccess.externalIdentities}) AS item
          WHERE item->>'issuer' = ${issuer} AND item->>'directorySubject' = ${directorySubject}
        )`,
      )
      .limit(1);
    const match = row?.externalIdentities.find(
      (entry) => entry.issuer === issuer && entry.directorySubject === directorySubject,
    );
    return row && match ? toExternalIdentity(row.userId, match) : null;
  }

  throw new Error("Unsupported externalIdentity query");
}

async function createExternalIdentityIn(
  tx: AuthDatabase["db"],
  values: Record<string, unknown>,
): Promise<ExternalIdentityRecord> {
  const id = readStringField(values, "id") ?? crypto.randomUUID();
  const issuer = String(values["issuer"]);
  const subject = String(values["subject"]);
  const userId = String(values["userId"]);
  const directorySubject = readStringField(values, "directorySubject") ?? null;
  const createdAt = values["createdAt"] instanceof Date ? values["createdAt"] : new Date();
  const lockKey = externalIdentityLockKey(issuer, subject);
  await tx.execute(expression`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
  const [duplicate] = await tx
    .select({ userId: accountAccess.userId })
    .from(accountAccess)
    .where(
      expression`EXISTS (
        SELECT 1
        FROM jsonb_array_elements(${accountAccess.externalIdentities}) AS item
        WHERE item->>'issuer' = ${issuer} AND item->>'subject' = ${subject}
      )`,
    )
    .limit(1);
  if (duplicate) {
    throw new APIError("CONFLICT", { message: "External identity is already bound" });
  }
  const [account] = await tx
    .select({ externalIdentities: accountAccess.externalIdentities })
    .from(accountAccess)
    .where(eq(accountAccess.userId, userId))
    .for("no key update");
  if (!account) throw new Error("External identity target account_access row is missing");
  const entry: AccountExternalIdentityRecord = {
    id,
    issuer,
    subject,
    directorySubject,
    createdAt: createdAt.toISOString(),
  };
  await tx
    .update(accountAccess)
    .set({
      externalIdentities: [...account.externalIdentities, entry],
    })
    .where(eq(accountAccess.userId, userId));
  return toExternalIdentity(userId, entry);
}

async function createExternalIdentity(
  db: AuthDatabase["db"],
  inTransaction: AuthDatabase["db"] | undefined,
  values: Record<string, unknown>,
): Promise<ExternalIdentityRecord> {
  if (inTransaction) return createExternalIdentityIn(inTransaction, values);
  return db.transaction((tx) =>
    createExternalIdentityIn(tx as unknown as AuthDatabase["db"], values),
  );
}

export function createInstallationBridgedAdapter(db: AuthDatabase["db"]) {
  const currentAuthDB = new AsyncLocalStorage<AuthDatabase["db"]>();
  const trackedDB = new Proxy(db, {
    get(target, property) {
      if (property === "transaction") {
        return ((callback, config) =>
          target.transaction(
            (transaction) =>
              currentAuthDB.run(transaction as unknown as AuthDatabase["db"], () =>
                callback(transaction),
              ),
            config,
          )) as AuthDatabase["db"]["transaction"];
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  const baseAdapterKabiro = drizzleAdapter(trackedDB, {
    provider: "pg",
    schema: { ...betterAuthSchema, accountAccess },
    schemaName: "auth",
    transaction: true,
  });

  const wrapTransactionAdapter = (adapter: DBTransactionAdapter): DBTransactionAdapter => ({
    ...adapter,
    async findOne(data) {
      if (data.model === "externalIdentity") {
        const activeDB = currentAuthDB.getStore() ?? db;
        return (await findExternalIdentity(activeDB, data.where)) as never;
      }
      return adapter.findOne(data);
    },
    async create(data) {
      if (data.model === "externalIdentity") {
        return (await createExternalIdentity(
          db,
          currentAuthDB.getStore(),
          data.data as Record<string, unknown>,
        )) as never;
      }
      return adapter.create(data);
    },
  });

  const databaseAdapter: typeof baseAdapterKabiro = (authOptions) => {
    const adapter = baseAdapterKabiro(authOptions);
    return {
      ...wrapTransactionAdapter(adapter),
      transaction: (callback) =>
        adapter.transaction((transaction) => callback(wrapTransactionAdapter(transaction))),
    };
  };

  async function recordIdentitySetupTestIn(
    activeDB: AuthDatabase["db"],
    setupCommandID: string,
    userId: string,
  ): Promise<void> {
    const [row] = await activeDB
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
    await activeDB
      .update(installationSetting)
      .set({
        payload: { ...row?.payload, candidates: updatedCandidates },
        updatedAt: expression`now()`,
      })
      .where(eq(installationSetting.key, IDENTITY_CANDIDATES_KEY));
  }

  async function recordIdentitySetupTest(setupCommandID: string, userId: string): Promise<void> {
    const inTransaction = currentAuthDB.getStore();
    if (inTransaction) {
      await recordIdentitySetupTestIn(inTransaction, setupCommandID, userId);
      return;
    }
    await db.transaction((transaction) =>
      recordIdentitySetupTestIn(
        transaction as unknown as AuthDatabase["db"],
        setupCommandID,
        userId,
      ),
    );
  }

  async function reconcileDirectoryAccessIn(
    activeDB: AuthDatabase["db"],
    userId: string,
    active: boolean,
  ): Promise<void> {
    const [current] = await activeDB
      .select({
        disabledAt: accountAccess.disabledAt,
        directoryDisabledAt: accountAccess.directoryDisabledAt,
      })
      .from(accountAccess)
      .where(eq(accountAccess.userId, userId))
      .for("no key update");
    if (!current) return;
    const changed = active ? current.directoryDisabledAt !== null : true;
    if (changed) {
      await activeDB
        .update(accountAccess)
        .set({
          directoryDisabledAt: active ? null : expression`now()`,
          updatedAt: expression`now()`,
          revocation: expression`jsonb_build_object(
            'state', 'pending',
            'version', COALESCE((${accountAccess.revocation}->>'version')::bigint, 0) + 1,
            'processedVersion', COALESCE((${accountAccess.revocation}->>'processedVersion')::bigint, 0),
            'updatedAt', now()::text,
            'completedAt', NULL
          )`,
        })
        .where(eq(accountAccess.userId, userId));
      if (!active || current.disabledAt !== null) {
        await activeDB.delete(authSession).where(eq(authSession.userId, userId));
      }
      await activeDB.execute(
        expression`SELECT pg_notify('kabiro_access_revoked', ${userId}::text)`,
      );
      await notifyUserInboxInvalidation(activeDB, userId, {
        includeAuth: true,
        includeShared: true,
      });
    } else if (current.disabledAt !== null) {
      await activeDB.delete(authSession).where(eq(authSession.userId, userId));
    }
  }

  async function reconcileDirectoryAccess(userId: string, active: boolean): Promise<void> {
    const inTransaction = currentAuthDB.getStore();
    if (inTransaction) {
      await reconcileDirectoryAccessIn(inTransaction, userId, active);
      return;
    }
    await db.transaction((transaction) =>
      reconcileDirectoryAccessIn(transaction as unknown as AuthDatabase["db"], userId, active),
    );
  }

  return {
    databaseAdapter,
    recordIdentitySetupTest,
    reconcileDirectoryAccess,
  };
}
