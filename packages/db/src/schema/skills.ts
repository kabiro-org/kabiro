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
  uuid,
} from "drizzle-orm/pg-core";
import { authUser } from "./auth";
import { kabiroSchema } from "./namespaces";
import { project } from "./projects";

export const skillLibrary = kabiroSchema.table(
  "skill_library",
  {
    id: uuid("id").primaryKey().notNull(),
    storageKey: text("storage_key").notNull(),
    scope: text("scope").$type<"system" | "project" | "personal">().notNull(),
    ownerId: uuid("owner_id"),
    projectId: uuid("project_id"),
    coverKey: text("cover_key"),
    coverVersion: bigint("cover_version", { mode: "number" }),
    coverUpdatedBy: uuid("cover_updated_by"),
  },
  (table): PgTableExtraConfigValue[] => [
    index("skill_library_project_idx").using("btree", table.projectId.asc().nullsLast()),
    index("skill_library_owner_idx").using("btree", table.ownerId.asc().nullsLast()),
    foreignKey({
      columns: [table.ownerId],
      foreignColumns: [authUser.id],
      name: "skill_library_owner_id_fkey",
    }),
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [project.id],
      name: "skill_library_project_id_fkey",
    }),
    foreignKey({
      columns: [table.coverUpdatedBy],
      foreignColumns: [authUser.id],
      name: "skill_library_cover_updated_by_fkey",
    }),
    unique("skill_library_storage_key_key").on(table.storageKey),
    check(
      "skill_library_check",
      sql`((${table.scope} = 'personal'::text) AND (${table.ownerId} IS NOT NULL) AND (${table.projectId} IS NULL)) OR ((${table.scope} = 'project'::text) AND (${table.ownerId} IS NULL) AND (${table.projectId} IS NOT NULL)) OR ((${table.scope} = 'system'::text) AND (${table.ownerId} IS NULL) AND (${table.projectId} IS NULL))`,
    ),
    check(
      "skill_library_scope_check",
      sql`${table.scope} = ANY (ARRAY['system'::text, 'project'::text, 'personal'::text])`,
    ),
    check(
      "skill_library_cover_nulls_check",
      sql`(${table.coverKey} IS NULL) = (${table.coverVersion} IS NULL AND ${table.coverUpdatedBy} IS NULL)`,
    ),
    check(
      "skill_library_cover_key_check",
      sql`${table.coverKey} IS NULL OR ${table.coverKey} ~ '^[a-z][a-z-]{1,63}$'::text`,
    ),
    check(
      "skill_library_cover_version_check",
      sql`${table.coverVersion} IS NULL OR ${table.coverVersion} > 0`,
    ),
  ],
);

export const skillRevision = kabiroSchema.table(
  "skill_revision",
  {
    id: uuid("id").primaryKey().notNull(),
    skillKey: text("skill_key").notNull(),
    revision: bigint("revision", { mode: "number" }).notNull(),
    content: jsonb("content").notNull(),
    contentDigest: text("content_digest").notNull(),
    createdBy: uuid("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    libraryId: uuid("library_id"),
    copiedFrom: uuid("copied_from"),
    published: boolean("published").default(false).notNull(),
    publishedUpdatedBy: uuid("published_updated_by"),
    publishedUpdatedAt: timestamp("published_updated_at", { withTimezone: true }),
  },
  (table): PgTableExtraConfigValue[] => [
    index("skill_revision_library_idx").using("btree", table.libraryId.asc().nullsLast()),
    foreignKey({
      columns: [table.createdBy],
      foreignColumns: [authUser.id],
      name: "skill_revision_created_by_fkey",
    }),
    foreignKey({
      columns: [table.libraryId],
      foreignColumns: [skillLibrary.id],
      name: "skill_revision_library_id_fkey",
    }),
    foreignKey({
      columns: [table.copiedFrom],
      foreignColumns: [skillRevision.id],
      name: "skill_revision_copied_from_fkey",
    }),
    foreignKey({
      columns: [table.publishedUpdatedBy],
      foreignColumns: [authUser.id],
      name: "skill_revision_published_updated_by_fkey",
    }),
    unique("skill_revision_skill_key_revision_key").on(table.skillKey, table.revision),
    check(
      "skill_revision_skill_key_check",
      sql`${table.skillKey} ~ '^[a-z][a-z0-9-]{1,63}$'::text`,
    ),
    check(
      "skill_revision_content_check",
      sql`(jsonb_typeof(${table.content}) = 'object'::text) AND (octet_length((${table.content})::text) <= 2100000)`,
    ),
    check(
      "skill_revision_content_digest_check",
      sql`${table.contentDigest} ~ '^[a-f0-9]{64}$'::text`,
    ),
    check("skill_revision_revision_check", sql`${table.revision} > 0`),
  ],
);

export const skillChoice = kabiroSchema.table(
  "skill_choice",
  {
    id: uuid("id").primaryKey().defaultRandom().notNull(),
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
    index("skill_choice_library_idx").using("btree", table.libraryId.asc().nullsLast()),
    index("skill_choice_revision_idx").using("btree", table.revisionId.asc().nullsLast()),
    index("skill_choice_created_by_idx").using("btree", table.createdBy.asc().nullsLast()),
    index("skill_choice_scope_context_idx").using(
      "btree",
      table.scope.asc().nullsLast(),
      table.contextId.asc().nullsLast(),
    ),
    foreignKey({
      columns: [table.libraryId],
      foreignColumns: [skillLibrary.id],
      name: "skill_choice_library_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.revisionId],
      foreignColumns: [skillRevision.id],
      name: "skill_choice_revision_id_fkey",
    }),
    foreignKey({
      columns: [table.createdBy],
      foreignColumns: [authUser.id],
      name: "skill_choice_created_by_fkey",
    }).onDelete("set null"),
    unique("skill_choice_library_scope_context_user_role_key").on(
      table.libraryId,
      table.scope,
      table.contextId,
      table.userId,
      table.role,
    ),
    check(
      "skill_choice_scope_check",
      sql`${table.scope} = ANY (ARRAY['system'::text, 'project'::text, 'personal'::text])`,
    ),
    check(
      "skill_choice_role_check",
      sql`${table.role} = ANY (ARRAY['planning'::text, 'build'::text])`,
    ),
    check(
      "skill_choice_state_check",
      sql`${table.state} = ANY (ARRAY['inherit'::text, 'enable'::text, 'disable'::text, 'required'::text])`,
    ),
    check("skill_choice_version_check", sql`${table.version} > 0`),
  ],
);

export const skillShareProposal = kabiroSchema.table(
  "skill_share_proposal",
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
    index("skill_share_proposal_revision_idx").using("btree", table.revisionId.asc().nullsLast()),
    index("skill_share_proposal_project_idx").using("btree", table.projectId.asc().nullsLast()),
    index("skill_share_proposal_proposed_by_idx").using(
      "btree",
      table.proposedBy.asc().nullsLast(),
    ),
    index("skill_share_proposal_accepted_library_idx").using(
      "btree",
      table.acceptedLibraryId.asc().nullsLast(),
    ),
    index("skill_share_proposal_accepted_by_idx").using(
      "btree",
      table.acceptedBy.asc().nullsLast(),
    ),
    foreignKey({
      columns: [table.revisionId],
      foreignColumns: [skillRevision.id],
      name: "skill_share_proposal_revision_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [project.id],
      name: "skill_share_proposal_project_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.proposedBy],
      foreignColumns: [authUser.id],
      name: "skill_share_proposal_proposed_by_fkey",
    }),
    foreignKey({
      columns: [table.acceptedLibraryId],
      foreignColumns: [skillLibrary.id],
      name: "skill_share_proposal_accepted_library_id_fkey",
    }),
    foreignKey({
      columns: [table.acceptedBy],
      foreignColumns: [authUser.id],
      name: "skill_share_proposal_accepted_by_fkey",
    }).onDelete("set null"),
    check(
      "skill_share_proposal_target_check",
      sql`${table.target} = ANY (ARRAY['project'::text, 'system'::text])`,
    ),
    check(
      "skill_share_proposal_state_check",
      sql`${table.state} = ANY (ARRAY['proposed'::text, 'accepted'::text])`,
    ),
    check(
      "skill_share_proposal_target_project_check",
      sql`((${table.target} = 'project'::text) AND (${table.projectId} IS NOT NULL)) OR ((${table.target} = 'system'::text) AND (${table.projectId} IS NULL))`,
    ),
  ],
);
