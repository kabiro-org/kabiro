import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  foreignKey,
  jsonb,
  primaryKey,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import type { ModelProvider } from "#domain/models";
import { authUser } from "./auth";
import { kabiroSchema } from "./namespaces";
import { project } from "./projects";

export const modelConnection = kabiroSchema.table(
  "model_connection",
  {
    id: uuid("id").notNull(),
    version: bigint("version", { mode: "number" }).notNull(),
    provider: text("provider").$type<ModelProvider>().notNull(),
    endpoint: text("endpoint").notNull(),
    secretKey: text("secret_key").notNull(),
    updatedBy: uuid("updated_by").references(() => authUser.id),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.id, t.version], name: "model_connection_pkey" }),
    unique("model_connection_secret_key_key").on(t.secretKey),
  ],
);

export const modelPreference = kabiroSchema.table(
  "model_preference",
  {
    scopeType: text("scope_type")
      .$type<"default" | "project" | "personal" | "role_connection">()
      .notNull(),
    scopeKey: text("scope_key").notNull(),
    projectId: uuid("project_id").references(() => project.id, { onDelete: "cascade" }),
    userId: uuid("user_id").references(() => authUser.id, { onDelete: "cascade" }),
    version: bigint("version", { mode: "number" }).default(1).notNull(),
    connectionId: uuid("connection_id"),
    connectionVersion: bigint("connection_version", { mode: "number" }),
    settings: jsonb("settings").$type<Record<string, unknown>>().default({}).notNull(),
    updatedBy: uuid("updated_by").references(() => authUser.id),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.scopeType, t.scopeKey], name: "model_preference_pkey" }),
    foreignKey({
      columns: [t.connectionId, t.connectionVersion],
      foreignColumns: [modelConnection.id, modelConnection.version],
      name: "model_preference_connection_fkey",
    }),
    check(
      "model_preference_connection_pair_check",
      sql`(${t.connectionId} IS NULL) = (${t.connectionVersion} IS NULL)`,
    ),
  ],
);
