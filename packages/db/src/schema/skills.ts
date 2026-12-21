import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  index,
  jsonb,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { authUser } from "./auth";
import { kabiroSchema } from "./namespaces";
import { project } from "./projects";

export type MCPProjectGrantRecord = {
  grantedBy: string;
  grantedAt: string;
};

export const libraryItem = kabiroSchema.table(
  "library_item",
  {
    id: uuid("id").primaryKey().notNull(),
    kind: text("kind").$type<"skill" | "mcp">().notNull(),
    scope: text("scope").$type<"system" | "project" | "personal">().notNull(),
    ownerId: uuid("owner_id").references(() => authUser.id),
    projectId: uuid("project_id").references(() => project.id),
    coverKey: text("cover_key"),
    latestRevision: bigint("latest_revision", { mode: "number" }).default(0).notNull(),
    currentRevisionId: uuid("current_revision_id"),
    currentContent: jsonb("current_content").$type<Record<string, unknown>>(),
    currentContentDigest: text("current_content_digest"),
    currentCreatedBy: uuid("current_created_by").references(() => authUser.id),
    connectionRevisionId: uuid("connection_revision_id"),
    connectionState: text("connection_state").$type<
      "authorizing" | "ready" | "reconnect" | "revoked"
    >(),
    connectionVersion: bigint("connection_version", { mode: "number" }).default(0).notNull(),
    secretKey: text("secret_key"),
    tools: jsonb("tools").default([]).notNull(),
    allowedTools: jsonb("allowed_tools").default([]).notNull(),
    projectGrants: jsonb("project_grants")
      .$type<Record<string, MCPProjectGrantRecord>>()
      .default({})
      .notNull(),
    authorizedBy: uuid("authorized_by").references(() => authUser.id),
  },
  (t) => [
    index("library_item_kind_scope_idx").on(t.kind, t.scope),
    index("library_item_project_idx").on(t.projectId),
    index("library_item_owner_idx").on(t.ownerId),
    uniqueIndex("library_item_current_revision_uidx")
      .on(t.currentRevisionId)
      .where(sql`${t.currentRevisionId} IS NOT NULL`),
    check(
      "library_item_scope_check",
      sql`((${t.scope} = 'personal'::text) AND (${t.ownerId} IS NOT NULL) AND (${t.projectId} IS NULL)) OR ((${t.scope} = 'project'::text) AND (${t.ownerId} IS NULL) AND (${t.projectId} IS NOT NULL)) OR ((${t.scope} = 'system'::text) AND (${t.ownerId} IS NULL) AND (${t.projectId} IS NULL))`,
    ),
  ],
);

export const libraryChoice = kabiroSchema.table(
  "library_choice",
  {
    id: uuid("id").primaryKey().notNull(),
    itemId: uuid("item_id")
      .notNull()
      .references(() => libraryItem.id, { onDelete: "cascade" }),
    scope: text("scope").$type<"system" | "project" | "personal">().notNull(),
    projectId: uuid("project_id").references(() => project.id, { onDelete: "cascade" }),
    userId: uuid("user_id").references(() => authUser.id, { onDelete: "cascade" }),
    role: text("role").$type<"planning" | "build">().notNull(),
    state: text("state").$type<"inherit" | "enable" | "disable" | "required">().notNull(),
    revisionId: uuid("revision_id"),
    version: bigint("version", { mode: "number" }).default(0).notNull(),
    createdBy: uuid("created_by").references(() => authUser.id),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    unique("library_choice_scope_key")
      .on(t.itemId, t.scope, t.projectId, t.userId, t.role)
      .nullsNotDistinct(),
    index("library_choice_project_idx").on(t.projectId).where(sql`${t.projectId} IS NOT NULL`),
  ],
);
