import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  jsonb,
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
    projectId: uuid("project_id").references(() => project.id, { onDelete: "cascade" }),
    userId: uuid("user_id").references(() => authUser.id, { onDelete: "cascade" }),
    version: bigint("version", { mode: "number" }).default(1).notNull(),
    settings: jsonb("settings").$type<Record<string, unknown>>().default({}).notNull(),
    connectionId: uuid("connection_id"),
    connectionVersion: bigint("connection_version", { mode: "number" }),
    updatedBy: uuid("updated_by").references(() => authUser.id),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.scopeType, t.scopeKey], name: "model_settings_pkey" }),
    uniqueIndex("model_settings_connection_version_idx")
      .on(t.connectionId, t.connectionVersion)
      .where(sql`${t.scopeType} = 'connection'::text`),
    uniqueIndex("model_settings_connection_secret_key_idx")
      .on(sql`(${t.settings}->>'secretKey')`)
      .where(sql`${t.scopeType} = 'connection'::text`),
    check(
      "model_settings_connection_pair_check",
      sql`(${t.connectionId} IS NULL) = (${t.connectionVersion} IS NULL)`,
    ),
  ],
);
