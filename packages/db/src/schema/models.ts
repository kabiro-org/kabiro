import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  foreignKey,
  jsonb,
  type PgTableExtraConfigValue,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { authUser } from "./auth";
import { kabiroSchema } from "./namespaces";
import { project } from "./projects";

export const modelSettings = kabiroSchema.table(
  "model_settings",
  {
    scopeType: text("scope_type")
      .$type<"default" | "project" | "personal" | "role_connection" | "connection">()
      .notNull(),
    scopeKey: text("scope_key").notNull(),
    projectId: uuid("project_id"),
    userId: uuid("user_id"),
    version: bigint("version", { mode: "number" }).default(1).notNull(),
    settings: jsonb("settings").$type<Record<string, unknown>>().default({}).notNull(),
    connectionId: uuid("connection_id"),
    connectionVersion: bigint("connection_version", { mode: "number" }),
    updatedBy: uuid("updated_by"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    primaryKey({ columns: [table.scopeType, table.scopeKey], name: "model_settings_pkey" }),
    uniqueIndex("model_settings_connection_version_idx")
      .on(table.connectionId, table.connectionVersion)
      .where(sql`${table.scopeType} = 'connection'::text`),
    uniqueIndex("model_settings_connection_secret_key_idx")
      .on(sql`(${table.settings}->>'secretKey')`)
      .where(sql`${table.scopeType} = 'connection'::text`),
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [project.id],
      name: "model_settings_project_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [authUser.id],
      name: "model_settings_user_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.updatedBy],
      foreignColumns: [authUser.id],
      name: "model_settings_updated_by_fkey",
    }),
    check(
      "model_settings_scope_type_check",
      sql`${table.scopeType} = ANY (ARRAY['default'::text, 'project'::text, 'personal'::text, 'role_connection'::text, 'connection'::text])`,
    ),
    check(
      "model_settings_connection_pair_check",
      sql`(${table.connectionId} IS NULL) = (${table.connectionVersion} IS NULL)`,
    ),
  ],
);
