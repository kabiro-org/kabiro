import { sql } from "drizzle-orm";
import {
  foreignKey,
  index,
  type PgTableExtraConfigValue,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { authUser } from "./auth";
import { kabiroSchema } from "./namespaces";

export const accountAccess = kabiroSchema.table(
  "account_access",
  {
    userId: uuid("user_id").primaryKey().notNull(),
    disabledAt: timestamp("disabled_at", { withTimezone: true }),
    directoryDisabledAt: timestamp("directory_disabled_at", { withTimezone: true }),
    disabledBy: uuid("disabled_by"),
    administratorSince: timestamp("administrator_since", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    index("account_access_administrator_idx")
      .using("btree", table.userId.asc().nullsLast())
      .where(sql`${table.administratorSince} IS NOT NULL`),
    foreignKey({
      columns: [table.disabledBy],
      foreignColumns: [authUser.id],
      name: "account_access_disabled_by_fkey",
    }),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [authUser.id],
      name: "account_access_user_id_fkey",
    }).onDelete("cascade"),
  ],
);

export const userSSHKey = kabiroSchema.table(
  "user_ssh_key",
  {
    id: uuid("id").primaryKey().notNull(),
    userId: uuid("user_id").notNull(),
    title: text("title").notNull(),
    keyType: text("key_type").notNull(),
    publicKey: text("public_key").notNull(),
    fingerprint: text("fingerprint").notNull(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    index("user_ssh_key_user_created_idx").using(
      "btree",
      table.userId.asc().nullsLast(),
      table.createdAt.desc().nullsFirst(),
    ),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [authUser.id],
      name: "user_ssh_key_user_id_fkey",
    }).onDelete("cascade"),
    unique("user_ssh_key_fingerprint_key").on(table.fingerprint),
  ],
);
