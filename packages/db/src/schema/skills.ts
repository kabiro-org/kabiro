import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  foreignKey,
  index,
  jsonb,
  type PgTableExtraConfigValue,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import { authUser } from "./auth";
import { kabiroSchema } from "./namespaces";
import { project } from "./projects";

export type MCPProjectGrantRecord = {
  credentialEpoch: string;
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
    ownerId: uuid("owner_id"),
    projectId: uuid("project_id"),
    coverKey: text("cover_key"),
    coverVersion: bigint("cover_version", { mode: "number" }),
    coverUpdatedBy: uuid("cover_updated_by"),
    latestRevision: bigint("latest_revision", { mode: "number" }).default(0).notNull(),
    currentRevisionId: uuid("current_revision_id"),
    currentContent: jsonb("current_content").$type<Record<string, unknown>>(),
    currentContentDigest: text("current_content_digest"),
    currentCreatedBy: uuid("current_created_by"),
    currentCreatedAt: timestamp("current_created_at", { withTimezone: true }),
    choices: jsonb("choices").$type<Record<string, LibraryChoiceRecord>>().default({}).notNull(),
    connectionRevisionId: uuid("connection_revision_id"),
    connectionState: text("connection_state").$type<
      "authorizing" | "ready" | "reconnect" | "revoked"
    >(),
    connectionVersion: bigint("connection_version", { mode: "number" }).default(0).notNull(),
    secretKey: text("secret_key"),
    credentialEpoch: uuid("credential_epoch"),
    tools: jsonb("tools").default([]).notNull(),
    allowedTools: jsonb("allowed_tools").default([]).notNull(),
    projectGrants: jsonb("project_grants")
      .$type<Record<string, MCPProjectGrantRecord>>()
      .default({})
      .notNull(),
    authorizedBy: uuid("authorized_by"),
    connectionUpdatedAt: timestamp("connection_updated_at", { withTimezone: true }),
  },
  (table): PgTableExtraConfigValue[] => [
    index("library_item_kind_project_idx").using(
      "btree",
      table.kind.asc().nullsLast(),
      table.projectId.asc().nullsLast(),
    ),
    index("library_item_kind_owner_idx").using(
      "btree",
      table.kind.asc().nullsLast(),
      table.ownerId.asc().nullsLast(),
    ),
    index("library_item_current_revision_idx").using(
      "btree",
      table.currentRevisionId.asc().nullsLast(),
    ),
    foreignKey({
      columns: [table.ownerId],
      foreignColumns: [authUser.id],
      name: "library_item_owner_id_fkey",
    }),
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [project.id],
      name: "library_item_project_id_fkey",
    }),
    foreignKey({
      columns: [table.coverUpdatedBy],
      foreignColumns: [authUser.id],
      name: "library_item_cover_updated_by_fkey",
    }),
    foreignKey({
      columns: [table.currentCreatedBy],
      foreignColumns: [authUser.id],
      name: "library_item_current_created_by_fkey",
    }),
    foreignKey({
      columns: [table.authorizedBy],
      foreignColumns: [authUser.id],
      name: "library_item_authorized_by_fkey",
    }),
    check(
      "library_item_check",
      sql`((${table.scope} = 'personal'::text) AND (${table.ownerId} IS NOT NULL) AND (${table.projectId} IS NULL)) OR ((${table.scope} = 'project'::text) AND (${table.ownerId} IS NULL) AND (${table.projectId} IS NOT NULL)) OR ((${table.scope} = 'system'::text) AND (${table.ownerId} IS NULL) AND (${table.projectId} IS NULL))`,
    ),
  ],
);
