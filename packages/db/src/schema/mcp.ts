import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  type PgTableExtraConfigValue,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { authUser } from "./auth";
import { kabiroSchema } from "./namespaces";
import { project } from "./projects";

export const mcpLibrary = kabiroSchema.table(
  "mcp_library",
  {
    id: uuid("id").primaryKey().notNull(),
    scope: text("scope").$type<"personal" | "project" | "system">().notNull(),
    ownerId: uuid("owner_id"),
    projectId: uuid("project_id"),
    coverKey: text("cover_key"),
    coverVersion: bigint("cover_version", { mode: "number" }),
    coverUpdatedBy: uuid("cover_updated_by"),
  },
  (table): PgTableExtraConfigValue[] => [
    index("mcp_library_project_idx").using("btree", table.projectId.asc().nullsLast()),
    index("mcp_library_owner_idx").using("btree", table.ownerId.asc().nullsLast()),
    foreignKey({
      columns: [table.ownerId],
      foreignColumns: [authUser.id],
      name: "mcp_library_owner_id_fkey",
    }),
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [project.id],
      name: "mcp_library_project_id_fkey",
    }),
    foreignKey({
      columns: [table.coverUpdatedBy],
      foreignColumns: [authUser.id],
      name: "mcp_library_cover_updated_by_fkey",
    }),
    check(
      "mcp_library_check",
      sql`((${table.scope} = 'personal'::text) AND (${table.ownerId} IS NOT NULL) AND (${table.projectId} IS NULL)) OR ((${table.scope} = 'project'::text) AND (${table.ownerId} IS NULL) AND (${table.projectId} IS NOT NULL)) OR ((${table.scope} = 'system'::text) AND (${table.ownerId} IS NULL) AND (${table.projectId} IS NULL))`,
    ),
    check(
      "mcp_library_scope_check",
      sql`${table.scope} = ANY (ARRAY['personal'::text, 'project'::text, 'system'::text])`,
    ),
    check(
      "mcp_library_cover_nulls_check",
      sql`(${table.coverKey} IS NULL) = (${table.coverVersion} IS NULL AND ${table.coverUpdatedBy} IS NULL)`,
    ),
    check(
      "mcp_library_cover_key_check",
      sql`${table.coverKey} IS NULL OR ${table.coverKey} ~ '^[a-z][a-z-]{1,63}$'::text`,
    ),
    check(
      "mcp_library_cover_version_check",
      sql`${table.coverVersion} IS NULL OR ${table.coverVersion} > 0`,
    ),
  ],
);

export const mcpRevision = kabiroSchema.table(
  "mcp_revision",
  {
    id: uuid("id").primaryKey().notNull(),
    libraryId: uuid("library_id").notNull(),
    revision: bigint("revision", { mode: "number" }).notNull(),
    content: jsonb("content").notNull(),
    digest: text("digest").notNull(),
    createdBy: uuid("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    index("mcp_revision_library_idx").using("btree", table.libraryId.asc().nullsLast()),
    foreignKey({
      columns: [table.createdBy],
      foreignColumns: [authUser.id],
      name: "mcp_revision_created_by_fkey",
    }),
    foreignKey({
      columns: [table.libraryId],
      foreignColumns: [mcpLibrary.id],
      name: "mcp_revision_library_id_fkey",
    }),
    unique("mcp_revision_library_id_revision_key").on(table.libraryId, table.revision),
    check(
      "mcp_revision_content_check",
      sql`(jsonb_typeof(${table.content}) = 'object'::text) AND (octet_length((${table.content})::text) < 16000)`,
    ),
    check("mcp_revision_digest_check", sql`${table.digest} ~ '^[a-f0-9]{64}$'::text`),
    check("mcp_revision_revision_check", sql`${table.revision} > 0`),
  ],
);

export type MCPProjectGrantRecord = {
  credentialEpoch: string;
  grantedBy: string;
  grantedAt: string;
};

export const mcpConnection = kabiroSchema.table(
  "mcp_connection",
  {
    id: uuid("id").primaryKey().notNull(),
    revisionId: uuid("revision_id").notNull(),
    state: text("state")
      .$type<"disconnected" | "authorizing" | "review" | "ready" | "reconnect" | "revoked">()
      .notNull(),
    version: bigint("version", { mode: "number" }).default(0).notNull(),
    secretKey: text("secret_key"),
    credentialEpoch: uuid("credential_epoch").notNull(),
    tools: jsonb("tools").default([]).notNull(),
    allowedTools: jsonb("allowed_tools").default([]).notNull(),
    projectGrants: jsonb("project_grants")
      .$type<Record<string, MCPProjectGrantRecord>>()
      .default({})
      .notNull(),
    authorizedBy: uuid("authorized_by").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      columns: [table.authorizedBy],
      foreignColumns: [authUser.id],
      name: "mcp_connection_authorized_by_fkey",
    }),
    foreignKey({
      columns: [table.id],
      foreignColumns: [mcpLibrary.id],
      name: "mcp_connection_id_fkey",
    }),
    foreignKey({
      columns: [table.revisionId],
      foreignColumns: [mcpRevision.id],
      name: "mcp_connection_revision_id_fkey",
    }),
    check(
      "mcp_connection_state_check",
      sql`${table.state} = ANY (ARRAY['disconnected'::text, 'authorizing'::text, 'review'::text, 'ready'::text, 'reconnect'::text, 'revoked'::text])`,
    ),
    check(
      "mcp_connection_tools_check",
      sql`(jsonb_typeof(${table.tools}) = 'array'::text) AND (octet_length((${table.tools})::text) <= 1000000)`,
    ),
    check(
      "mcp_connection_project_grants_check",
      sql`jsonb_typeof(${table.projectGrants}) = 'object'::text`,
    ),
  ],
);

export const mcpChoice = kabiroSchema.table(
  "mcp_choice",
  {
    id: uuid("id").primaryKey().defaultRandom().notNull(),
    libraryId: uuid("library_id").notNull(),
    scope: text("scope").$type<"personal" | "project" | "system">().notNull(),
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
    index("mcp_choice_library_idx").using("btree", table.libraryId.asc().nullsLast()),
    index("mcp_choice_revision_idx").using("btree", table.revisionId.asc().nullsLast()),
    index("mcp_choice_created_by_idx").using("btree", table.createdBy.asc().nullsLast()),
    index("mcp_choice_scope_context_idx").using(
      "btree",
      table.scope.asc().nullsLast(),
      table.contextId.asc().nullsLast(),
    ),
    foreignKey({
      columns: [table.libraryId],
      foreignColumns: [mcpLibrary.id],
      name: "mcp_choice_library_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.revisionId],
      foreignColumns: [mcpRevision.id],
      name: "mcp_choice_revision_id_fkey",
    }),
    foreignKey({
      columns: [table.createdBy],
      foreignColumns: [authUser.id],
      name: "mcp_choice_created_by_fkey",
    }).onDelete("set null"),
    unique("mcp_choice_library_scope_context_user_role_key").on(
      table.libraryId,
      table.scope,
      table.contextId,
      table.userId,
      table.role,
    ),
    check(
      "mcp_choice_scope_check",
      sql`${table.scope} = ANY (ARRAY['personal'::text, 'project'::text, 'system'::text])`,
    ),
    check(
      "mcp_choice_role_check",
      sql`${table.role} = ANY (ARRAY['planning'::text, 'build'::text])`,
    ),
    check(
      "mcp_choice_state_check",
      sql`${table.state} = ANY (ARRAY['inherit'::text, 'enable'::text, 'disable'::text, 'required'::text])`,
    ),
    check("mcp_choice_version_check", sql`${table.version} > 0`),
  ],
);

export const mcpShareProposal = kabiroSchema.table(
  "mcp_share_proposal",
  {
    id: uuid("id").primaryKey().defaultRandom().notNull(),
    revisionId: uuid("revision_id").notNull(),
    target: text("target").$type<"project" | "system">().notNull(),
    projectId: uuid("project_id"),
    state: text("state").$type<"proposed" | "accepted">().default("proposed").notNull(),
    proposedBy: uuid("proposed_by").notNull(),
    acceptedLibraryId: uuid("accepted_library_id"),
    acceptedBy: uuid("accepted_by"),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (table): PgTableExtraConfigValue[] => [
    index("mcp_share_proposal_revision_idx").using("btree", table.revisionId.asc().nullsLast()),
    index("mcp_share_proposal_project_idx").using("btree", table.projectId.asc().nullsLast()),
    index("mcp_share_proposal_proposed_by_idx").using("btree", table.proposedBy.asc().nullsLast()),
    index("mcp_share_proposal_accepted_library_idx").using(
      "btree",
      table.acceptedLibraryId.asc().nullsLast(),
    ),
    index("mcp_share_proposal_accepted_by_idx").using("btree", table.acceptedBy.asc().nullsLast()),
    foreignKey({
      columns: [table.revisionId],
      foreignColumns: [mcpRevision.id],
      name: "mcp_share_proposal_revision_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [project.id],
      name: "mcp_share_proposal_project_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.proposedBy],
      foreignColumns: [authUser.id],
      name: "mcp_share_proposal_proposed_by_fkey",
    }),
    foreignKey({
      columns: [table.acceptedLibraryId],
      foreignColumns: [mcpLibrary.id],
      name: "mcp_share_proposal_accepted_library_id_fkey",
    }),
    foreignKey({
      columns: [table.acceptedBy],
      foreignColumns: [authUser.id],
      name: "mcp_share_proposal_accepted_by_fkey",
    }).onDelete("set null"),
    check(
      "mcp_share_proposal_target_check",
      sql`${table.target} = ANY (ARRAY['project'::text, 'system'::text])`,
    ),
    check(
      "mcp_share_proposal_state_check",
      sql`${table.state} = ANY (ARRAY['proposed'::text, 'accepted'::text])`,
    ),
    check(
      "mcp_share_proposal_target_project_check",
      sql`((${table.target} = 'project'::text) AND (${table.projectId} IS NOT NULL)) OR ((${table.target} = 'system'::text) AND (${table.projectId} IS NULL))`,
    ),
  ],
);
