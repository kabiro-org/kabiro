import {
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

export const schemaMigration = kabiroSchema.table("schema_migration", {
  version: integer("version").primaryKey().notNull(),
  appliedAt: timestamp("applied_at", { withTimezone: true }).defaultNow().notNull(),
  sourceDigest: text("source_digest").notNull(),
});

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
  ],
);
