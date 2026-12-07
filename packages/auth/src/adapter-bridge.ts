import { AsyncLocalStorage } from "node:async_hooks";
import { APIError, type DBTransactionAdapter } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { and, eq, sql as expression } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { accountAccess, betterAuthSchema, operation } from "#db/schema";

export type AuthDatabase = ReturnType<typeof createDatabase>;

const EXTERNAL_IDENTITY_KIND = "access.external_identity";
const IDENTITY_SETUP_KIND = "access.identity_setup";

const externalIdentityKey = (issuer: string, subject: string) =>
  `${EXTERNAL_IDENTITY_KIND}:${encodeURIComponent(issuer)}:${encodeURIComponent(subject)}`;

export type ExternalIdentityRecord = {
  id: string;
  issuer: string;
  subject: string;
  userId: string;
  directorySubject: string | null;
  createdAt: Date;
};

function toExternalIdentity(row: {
  id: string;
  payload: Record<string, unknown>;
  createdAt: Date;
}): ExternalIdentityRecord {
  return {
    id: row.id,
    issuer: String(row.payload["issuer"] ?? ""),
    subject: String(row.payload["subject"] ?? ""),
    userId: String(row.payload["userId"] ?? ""),
    directorySubject:
      typeof row.payload["directorySubject"] === "string" ? row.payload["directorySubject"] : null,
    createdAt: row.createdAt,
  };
}

function readStringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
}

const externalIdentityColumns = {
  id: operation.id,
  payload: operation.payload,
  createdAt: operation.createdAt,
};

async function findExternalIdentity(
  activeDB: AuthDatabase["db"],
  whereItems: ReadonlyArray<{ field: string; value: unknown }> | undefined,
): Promise<ExternalIdentityRecord | null> {
  const where = Object.fromEntries((whereItems ?? []).map((item) => [item.field, item.value]));
  const issuer = readStringField(where, "issuer");
  const subject = readStringField(where, "subject");
  if (issuer !== undefined && subject !== undefined) {
    const [row] = await activeDB
      .select(externalIdentityColumns)
      .from(operation)
      .where(
        and(
          eq(operation.kind, EXTERNAL_IDENTITY_KIND),
          eq(operation.idempotencyKey, externalIdentityKey(issuer, subject)),
        ),
      )
      .limit(1);
    return row ? toExternalIdentity(row) : null;
  }

  const directorySubject = readStringField(where, "directorySubject");
  if (issuer !== undefined && directorySubject !== undefined) {
    const [row] = await activeDB
      .select(externalIdentityColumns)
      .from(operation)
      .where(
        and(
          eq(operation.kind, EXTERNAL_IDENTITY_KIND),
          expression`${operation.payload}->>'issuer' = ${issuer}`,
          expression`${operation.payload}->>'directorySubject' = ${directorySubject}`,
        ),
      )
      .limit(1);
    return row ? toExternalIdentity(row) : null;
  }

  throw new Error("Unsupported externalIdentity query");
}

async function createExternalIdentity(
  activeDB: AuthDatabase["db"],
  values: Record<string, unknown>,
): Promise<ExternalIdentityRecord> {
  const id = readStringField(values, "id") ?? crypto.randomUUID();
  const issuer = String(values["issuer"]);
  const subject = String(values["subject"]);
  const userId = String(values["userId"]);
  const directorySubject = readStringField(values, "directorySubject") ?? null;
  const createdAt = values["createdAt"] instanceof Date ? values["createdAt"] : new Date();
  const [created] = await activeDB
    .insert(operation)
    .values({
      id,
      kind: EXTERNAL_IDENTITY_KIND,
      scopeType: "user",
      scopeId: userId,
      idempotencyKey: externalIdentityKey(issuer, subject),
      activeKey: null,
      state: "active",
      payload: { issuer, subject, userId, directorySubject },
      createdAt,
    })
    .returning(externalIdentityColumns);
  if (!created) throw new Error("External identity insert returned no row");
  return toExternalIdentity(created);
}

export function createOperationBridgedAdapter(db: AuthDatabase["db"]) {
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
        const activeDB = currentAuthDB.getStore() ?? db;
        return (await createExternalIdentity(
          activeDB,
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

  async function recordIdentitySetupTest(setupCommandID: string, userId: string): Promise<void> {
    const activeDB = currentAuthDB.getStore() ?? db;
    const testedAt = new Date().toISOString();
    const [recorded] = await activeDB
      .update(operation)
      .set({
        payload: expression`${operation.payload} || ${JSON.stringify({
          testedAt,
          testedUserId: userId,
        })}::jsonb`,
        updatedAt: expression`now()`,
      })
      .where(
        and(
          eq(operation.id, setupCommandID),
          eq(operation.kind, IDENTITY_SETUP_KIND),
          eq(operation.state, "saved"),
        ),
      )
      .returning({ id: operation.id });
    if (!recorded) throw new APIError("CONFLICT", { message: "Sign-in setup changed" });
  }

  return {
    databaseAdapter,
    recordIdentitySetupTest,
  };
}
