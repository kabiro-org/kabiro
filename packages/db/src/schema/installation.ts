import { sql } from "drizzle-orm";
import {
  check,
  foreignKey,
  integer,
  jsonb,
  type PgTableExtraConfigValue,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import { authUser } from "./auth";
import { kabiroSchema } from "./namespaces";

export const schemaMigration = kabiroSchema.table(
  "schema_migration",
  {
    version: integer("version").primaryKey().notNull(),
    appliedAt: timestamp("applied_at", { withTimezone: true }).defaultNow().notNull(),
    sourceDigest: text("source_digest").notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    check("schema_migration_version_check", sql`${table.version} >= 1`),
    check(
      "schema_migration_source_digest_check",
      sql`${table.sourceDigest} ~ '^[a-f0-9]{64}$'::text`,
    ),
  ],
);

export const installationSetting = kabiroSchema.table(
  "installation_setting",
  {
    key: text("key").primaryKey().notNull(),
    state: text("state").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().default({}).notNull(),
    updatedBy: uuid("updated_by"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      columns: [table.updatedBy],
      foreignColumns: [authUser.id],
      name: "installation_setting_updated_by_fkey",
    }),
    check(
      "installation_setting_payload_check",
      sql`jsonb_typeof(${table.payload}) = 'object'::text`,
    ),
  ],
);
