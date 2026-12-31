import {
  bigint,
  index,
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
    id: uuid("id").primaryKey().notNull(),
    version: bigint("version", { mode: "number" }).default(1).notNull(),
    provider: text("provider").$type<ModelProvider>().notNull(),
    endpoint: text("endpoint").notNull(),
    label: text("label"),
    secretKey: text("secret_key").notNull(),
    discoveredModels: jsonb("discovered_models").$type<string[]>().default([]).notNull(),
    updatedBy: uuid("updated_by").references(() => authUser.id),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [unique("model_connection_secret_key_key").on(t.secretKey)],
);

export const modelPreference = kabiroSchema.table(
  "model_preference",
  {
    scopeType: text("scope_type").$type<"project" | "personal" | "role_connection">().notNull(),
    scopeKey: text("scope_key").notNull(),
    projectId: uuid("project_id").references(() => project.id, { onDelete: "cascade" }),
    userId: uuid("user_id").references(() => authUser.id, { onDelete: "cascade" }),
    version: bigint("version", { mode: "number" }).default(1).notNull(),
    connectionId: uuid("connection_id").references(() => modelConnection.id),
    settings: jsonb("settings").$type<Record<string, unknown>>().default({}).notNull(),
    updatedBy: uuid("updated_by").references(() => authUser.id),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.scopeType, t.scopeKey], name: "model_preference_pkey" }),
    index("model_preference_project_fk_idx").on(t.projectId),
  ],
);
