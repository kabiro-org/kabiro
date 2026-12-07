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
  unique,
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
    foreignKey({
      columns: [table.authorizedBy],
      foreignColumns: [authUser.id],
      name: "mcp_library_authorized_by_fkey",
    }),
    foreignKey({
      columns: [table.connectionRevisionId],
      foreignColumns: [mcpRevision.id],
      name: "mcp_library_connection_revision_id_fkey",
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
    check(
      "mcp_library_connection_nulls_check",
      sql`(${table.connectionState} IS NULL AND ${table.connectionRevisionId} IS NULL AND ${table.credentialEpoch} IS NULL AND ${table.authorizedBy} IS NULL AND ${table.secretKey} IS NULL) OR (${table.connectionState} IS NOT NULL AND ${table.connectionRevisionId} IS NOT NULL AND ${table.credentialEpoch} IS NOT NULL AND ${table.authorizedBy} IS NOT NULL)`,
    ),
    check(
      "mcp_library_connection_state_check",
      sql`${table.connectionState} IS NULL OR ${table.connectionState} = ANY (ARRAY['disconnected'::text, 'authorizing'::text, 'review'::text, 'ready'::text, 'reconnect'::text, 'revoked'::text])`,
    ),
    check(
      "mcp_library_tools_check",
      sql`(jsonb_typeof(${table.tools}) = 'array'::text) AND (octet_length((${table.tools})::text) <= 1000000)`,
    ),
    check(
      "mcp_library_project_grants_check",
      sql`jsonb_typeof(${table.projectGrants}) = 'object'::text`,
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
