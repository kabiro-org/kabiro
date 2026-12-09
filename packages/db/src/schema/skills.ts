import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  type PgTableExtraConfigValue,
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
  credentialEpoch: string;
  grantedBy: string;
  grantedAt: string;
};

export const libraryItem = kabiroSchema.table(
  "library_item",
  {
    id: uuid("id").primaryKey().notNull(),
    kind: text("kind").$type<"skill" | "mcp">().notNull(),
    storageKey: text("storage_key"),
    scope: text("scope").$type<"system" | "project" | "personal">().notNull(),
    ownerId: uuid("owner_id"),
    projectId: uuid("project_id"),
    coverKey: text("cover_key"),
    coverVersion: bigint("cover_version", { mode: "number" }),
    coverUpdatedBy: uuid("cover_updated_by"),
    connectionRevisionId: uuid("connection_revision_id"),
    connectionState: text("connection_state").$type<
      "disconnected" | "authorizing" | "review" | "ready" | "reconnect" | "revoked"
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
      columns: [table.authorizedBy],
      foreignColumns: [authUser.id],
      name: "library_item_authorized_by_fkey",
    }),
    foreignKey({
      columns: [table.connectionRevisionId],
      foreignColumns: [libraryRevision.id],
      name: "library_item_connection_revision_id_fkey",
    }),
    unique("library_item_storage_key_key").on(table.storageKey),
    check("library_item_kind_check", sql`${table.kind} = ANY (ARRAY['skill'::text, 'mcp'::text])`),
    check(
      "library_item_storage_key_kind_check",
      sql`(${table.kind} = 'skill'::text) = (${table.storageKey} IS NOT NULL)`,
    ),
    check(
      "library_item_check",
      sql`((${table.scope} = 'personal'::text) AND (${table.ownerId} IS NOT NULL) AND (${table.projectId} IS NULL)) OR ((${table.scope} = 'project'::text) AND (${table.ownerId} IS NULL) AND (${table.projectId} IS NOT NULL)) OR ((${table.scope} = 'system'::text) AND (${table.ownerId} IS NULL) AND (${table.projectId} IS NULL))`,
    ),
    check(
      "library_item_scope_check",
      sql`${table.scope} = ANY (ARRAY['system'::text, 'project'::text, 'personal'::text])`,
    ),
    check(
      "library_item_cover_nulls_check",
      sql`(${table.coverKey} IS NULL) = (${table.coverVersion} IS NULL AND ${table.coverUpdatedBy} IS NULL)`,
    ),
    check(
      "library_item_cover_key_check",
      sql`${table.coverKey} IS NULL OR ${table.coverKey} ~ '^[a-z][a-z-]{1,63}$'::text`,
    ),
    check(
      "library_item_cover_version_check",
      sql`${table.coverVersion} IS NULL OR ${table.coverVersion} > 0`,
    ),
    check(
      "library_item_connection_nulls_check",
      sql`(${table.connectionState} IS NULL AND ${table.connectionRevisionId} IS NULL AND ${table.credentialEpoch} IS NULL AND ${table.authorizedBy} IS NULL AND ${table.secretKey} IS NULL) OR (${table.kind} = 'mcp'::text AND ${table.connectionState} IS NOT NULL AND ${table.connectionRevisionId} IS NOT NULL AND ${table.credentialEpoch} IS NOT NULL AND ${table.authorizedBy} IS NOT NULL)`,
    ),
    check(
      "library_item_connection_state_check",
      sql`${table.connectionState} IS NULL OR ${table.connectionState} = ANY (ARRAY['disconnected'::text, 'authorizing'::text, 'review'::text, 'ready'::text, 'reconnect'::text, 'revoked'::text])`,
    ),
  ],
);

export const libraryRevision = kabiroSchema.table(
  "library_revision",
  {
    id: uuid("id").primaryKey().notNull(),
    kind: text("kind").$type<"skill" | "mcp">().notNull(),
    libraryId: uuid("library_id"),
    skillKey: text("skill_key"),
    revision: bigint("revision", { mode: "number" }).notNull(),
    content: jsonb("content").notNull(),
    contentDigest: text("content_digest").notNull(),
    copiedFrom: uuid("copied_from"),
    published: boolean("published").default(false).notNull(),
    publishedUpdatedBy: uuid("published_updated_by"),
    publishedUpdatedAt: timestamp("published_updated_at", { withTimezone: true }),
    createdBy: uuid("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    index("library_revision_library_idx").using("btree", table.libraryId.asc().nullsLast()),
    uniqueIndex("library_revision_skill_key_revision_uidx")
      .using("btree", table.skillKey.asc().nullsLast(), table.revision.asc().nullsLast())
      .where(sql`(${table.kind} = 'skill'::text)`),
    uniqueIndex("library_revision_mcp_library_revision_uidx")
      .using("btree", table.libraryId.asc().nullsLast(), table.revision.asc().nullsLast())
      .where(sql`(${table.kind} = 'mcp'::text)`),
    foreignKey({
      columns: [table.createdBy],
      foreignColumns: [authUser.id],
      name: "library_revision_created_by_fkey",
    }),
    foreignKey({
      columns: [table.libraryId],
      foreignColumns: [libraryItem.id],
      name: "library_revision_library_id_fkey",
    }),
    foreignKey({
      columns: [table.copiedFrom],
      foreignColumns: [libraryRevision.id],
      name: "library_revision_copied_from_fkey",
    }),
    foreignKey({
      columns: [table.publishedUpdatedBy],
      foreignColumns: [authUser.id],
      name: "library_revision_published_updated_by_fkey",
    }),
    check(
      "library_revision_kind_check",
      sql`${table.kind} = ANY (ARRAY['skill'::text, 'mcp'::text])`,
    ),
    check(
      "library_revision_skill_key_kind_check",
      sql`(${table.kind} = 'skill'::text) = (${table.skillKey} IS NOT NULL)`,
    ),
    check(
      "library_revision_skill_key_check",
      sql`${table.skillKey} IS NULL OR ${table.skillKey} ~ '^[a-z][a-z0-9-]{1,63}$'::text`,
    ),
    check(
      "library_revision_mcp_library_id_check",
      sql`${table.kind} <> 'mcp'::text OR ${table.libraryId} IS NOT NULL`,
    ),
    check("library_revision_revision_check", sql`${table.revision} > 0`),
  ],
);

export const libraryChoice = kabiroSchema.table(
  "library_choice",
  {
    id: uuid("id").primaryKey().defaultRandom().notNull(),
    kind: text("kind").$type<"mcp" | "skill">().notNull(),
    libraryId: uuid("library_id").notNull(),
    scope: text("scope").$type<"system" | "project" | "personal">().notNull(),
    contextId: uuid("context_id").notNull(),
    userId: uuid("user_id").notNull(),
    role: text("role").$type<"planning" | "build">().notNull(),
    state: text("state").$type<"inherit" | "enable" | "disable" | "required">().notNull(),
    revisionId: uuid("revision_id").notNull(),
    version: integer("version").default(1).notNull(),
    createdBy: uuid("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    index("library_choice_kind_library_idx").using(
      "btree",
      table.kind.asc().nullsLast(),
      table.libraryId.asc().nullsLast(),
    ),
    index("library_choice_revision_idx").using("btree", table.revisionId.asc().nullsLast()),
    index("library_choice_created_by_idx").using("btree", table.createdBy.asc().nullsLast()),
    index("library_choice_kind_scope_context_idx").using(
      "btree",
      table.kind.asc().nullsLast(),
      table.scope.asc().nullsLast(),
      table.contextId.asc().nullsLast(),
    ),
    foreignKey({
      columns: [table.createdBy],
      foreignColumns: [authUser.id],
      name: "library_choice_created_by_fkey",
    }).onDelete("set null"),
    foreignKey({
      columns: [table.libraryId],
      foreignColumns: [libraryItem.id],
      name: "library_choice_library_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.revisionId],
      foreignColumns: [libraryRevision.id],
      name: "library_choice_revision_id_fkey",
    }).onDelete("cascade"),
    unique("library_choice_kind_library_scope_context_user_role_key").on(
      table.kind,
      table.libraryId,
      table.scope,
      table.contextId,
      table.userId,
      table.role,
    ),
    check(
      "library_choice_kind_check",
      sql`${table.kind} = ANY (ARRAY['mcp'::text, 'skill'::text])`,
    ),
    check(
      "library_choice_scope_check",
      sql`${table.scope} = ANY (ARRAY['system'::text, 'project'::text, 'personal'::text])`,
    ),
    check(
      "library_choice_role_check",
      sql`${table.role} = ANY (ARRAY['planning'::text, 'build'::text])`,
    ),
    check(
      "library_choice_state_check",
      sql`${table.state} = ANY (ARRAY['inherit'::text, 'enable'::text, 'disable'::text, 'required'::text])`,
    ),
    check("library_choice_version_check", sql`${table.version} > 0`),
  ],
);
