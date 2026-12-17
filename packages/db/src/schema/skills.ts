import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  index,
  jsonb,
  primaryKey,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import { authUser } from "./auth";
import { kabiroSchema } from "./namespaces";
import { project } from "./projects";

export type MCPProjectGrantRecord = {
  grantedBy: string;
  grantedAt: string;
};

const scopeCheck = (name: string, t: { scope: unknown; ownerId: unknown; projectId: unknown }) =>
  check(
    name,
    sql`((${t.scope} = 'personal'::text) AND (${t.ownerId} IS NOT NULL) AND (${t.projectId} IS NULL)) OR ((${t.scope} = 'project'::text) AND (${t.ownerId} IS NULL) AND (${t.projectId} IS NOT NULL)) OR ((${t.scope} = 'system'::text) AND (${t.ownerId} IS NULL) AND (${t.projectId} IS NULL))`,
  );

export const skill = kabiroSchema.table(
  "skill",
  {
    id: uuid("id").primaryKey().notNull(),
    scope: text("scope").$type<"system" | "project" | "personal">().notNull(),
    ownerId: uuid("owner_id").references(() => authUser.id),
    projectId: uuid("project_id").references(() => project.id),
    coverKey: text("cover_key"),
    latestRevision: bigint("latest_revision", { mode: "number" }).default(0).notNull(),
    currentRevisionId: uuid("current_revision_id"),
    currentContent: jsonb("current_content").$type<Record<string, unknown>>(),
    currentContentDigest: text("current_content_digest"),
    currentCreatedBy: uuid("current_created_by").references(() => authUser.id),
    currentCreatedAt: timestamp("current_created_at", { withTimezone: true }),
  },
  (t) => [
    index("skill_project_idx").on(t.projectId),
    index("skill_owner_idx").on(t.ownerId),
    index("skill_current_revision_idx").on(t.currentRevisionId),
    scopeCheck("skill_scope_check", t),
  ],
);

export const mcpServer = kabiroSchema.table(
  "mcp_server",
  {
    id: uuid("id").primaryKey().notNull(),
    scope: text("scope").$type<"system" | "project" | "personal">().notNull(),
    ownerId: uuid("owner_id").references(() => authUser.id),
    projectId: uuid("project_id").references(() => project.id),
    coverKey: text("cover_key"),
    latestRevision: bigint("latest_revision", { mode: "number" }).default(0).notNull(),
    currentRevisionId: uuid("current_revision_id"),
    currentContent: jsonb("current_content").$type<Record<string, unknown>>(),
    currentContentDigest: text("current_content_digest"),
    currentCreatedBy: uuid("current_created_by").references(() => authUser.id),
    currentCreatedAt: timestamp("current_created_at", { withTimezone: true }),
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
    connectionUpdatedAt: timestamp("connection_updated_at", { withTimezone: true }),
  },
  (t) => [
    index("mcp_server_project_idx").on(t.projectId),
    index("mcp_server_owner_idx").on(t.ownerId),
    index("mcp_server_current_revision_idx").on(t.currentRevisionId),
    scopeCheck("mcp_server_scope_check", t),
  ],
);

export const libraryChoice = kabiroSchema.table(
  "library_choice",
  {
    itemKind: text("item_kind").$type<"skill" | "mcp">().notNull(),
    itemId: uuid("item_id").notNull(),
    scope: text("scope").$type<"system" | "project" | "personal">().notNull(),
    contextId: uuid("context_id").notNull(),
    userId: uuid("user_id").notNull(),
    role: text("role").$type<"planning" | "build">().notNull(),
    state: text("state").$type<"inherit" | "enable" | "disable" | "required">().notNull(),
    revisionId: uuid("revision_id"),
    version: bigint("version", { mode: "number" }).default(0).notNull(),
    createdBy: uuid("created_by").references(() => authUser.id),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    primaryKey({
      columns: [t.itemKind, t.itemId, t.scope, t.contextId, t.userId, t.role],
      name: "library_choice_pkey",
    }),
    index("library_choice_item_idx").on(t.itemKind, t.itemId),
    index("library_choice_context_idx").on(t.contextId),
  ],
);
