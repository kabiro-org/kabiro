import { sql } from "drizzle-orm";
import { bigint, check, index, jsonb, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { authUser } from "./auth";
import { kabiroSchema } from "./namespaces";
import { project } from "./projects";

export type MCPProjectGrantRecord = {
  grantedBy: string;
  grantedAt: string;
};

export type LibraryChoiceRecord = {
  scope: "system" | "project" | "personal";
  contextId: string;
  userId: string;
  role: "planning" | "build";
  state: "inherit" | "enable" | "disable" | "required";
  revisionId: string | null;
  version: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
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
    currentCreatedAt: timestamp("current_created_at", { withTimezone: true }),
    choices: jsonb("choices").$type<Record<string, LibraryChoiceRecord>>().default({}).notNull(),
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
    index("library_item_kind_project_idx").on(t.kind, t.projectId),
    index("library_item_kind_owner_idx").on(t.kind, t.ownerId),
    index("library_item_current_revision_idx").on(t.currentRevisionId),
    check(
      "library_item_scope_check",
      sql`((${t.scope} = 'personal'::text) AND (${t.ownerId} IS NOT NULL) AND (${t.projectId} IS NULL)) OR ((${t.scope} = 'project'::text) AND (${t.ownerId} IS NULL) AND (${t.projectId} IS NOT NULL)) OR ((${t.scope} = 'system'::text) AND (${t.ownerId} IS NULL) AND (${t.projectId} IS NULL))`,
    ),
  ],
);
