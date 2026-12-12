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
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { authUser } from "./auth";
import { agentTurn } from "./coding";
import { conversationEntry } from "./conversations";
import type { TicketState } from "./enums";
import { kabiroSchema } from "./namespaces";
import { project } from "./projects";

export type EpicConfirmationRecord = {
  commandId: string;
  proposalEntryId: string;
  originTicketId: string | null;
  inputDigest: string;
  members: string[];
};

export type TicketFollowUpSource = {
  documentId: string | null;
  revisionId: string;
};

export type TicketResponsibilityEvent = {
  id: string;
  actorId: string;
  userId: string | null;
  expectedVersion: number;
  createdAt: string;
};

export const epic = kabiroSchema.table(
  "epic",
  {
    id: uuid("id").primaryKey().notNull(),
    projectId: uuid("project_id").notNull(),
    parentId: uuid("parent_id"),
    title: text("title").notNull(),
    description: text("description").default("").notNull(),
    version: bigint("version", { mode: "number" }).default(1).notNull(),
    confirmation: jsonb("confirmation").$type<EpicConfirmationRecord | null>(),
    createdBy: uuid("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    index("epic_project_parent_idx").using(
      "btree",
      table.projectId.asc().nullsLast(),
      table.parentId.asc().nullsLast(),
    ),
    index("epic_research_idx").using("gin", sql`research_vector(title, description) tsvector_ops`),
    index("epic_title_trgm_idx").using("gin", sql`lower(title) gin_trgm_ops`),
    uniqueIndex("epic_confirmation_command_uidx")
      .using("btree", sql`((${table.confirmation} ->> 'commandId'::text)) text_ops`)
      .where(sql`${table.confirmation} IS NOT NULL`),
    uniqueIndex("epic_confirmation_proposal_uidx")
      .using("btree", sql`((${table.confirmation} ->> 'proposalEntryId'::text)) text_ops`)
      .where(sql`${table.confirmation} IS NOT NULL`),
    foreignKey({
      columns: [table.createdBy],
      foreignColumns: [authUser.id],
      name: "epic_created_by_fkey",
    }),
    foreignKey({
      columns: [table.parentId, table.projectId],
      foreignColumns: [epic.id, epic.projectId],
      name: "epic_parent_id_project_id_fkey",
    }),
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [project.id],
      name: "epic_project_id_fkey",
    }).onDelete("cascade"),
    unique("epic_id_project_id_key").on(table.id, table.projectId),
    check("epic_check", sql`${table.parentId} IS DISTINCT FROM ${table.id}`),
  ],
);

export const requirementRevision = kabiroSchema.table(
  "requirement_revision",
  {
    id: uuid("id").primaryKey().notNull(),
    ticketId: uuid("ticket_id").notNull(),
    ordinal: integer("ordinal").notNull(),
    canonicalContent: text("canonical_content").notNull(),
    contentDigest: text("content_digest").notNull(),
    createdBy: uuid("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    index("requirement_research_idx").using(
      "gin",
      sql`research_vector(''::text, canonical_content) tsvector_ops`,
    ),
    foreignKey({
      columns: [table.createdBy],
      foreignColumns: [authUser.id],
      name: "requirement_revision_created_by_fkey",
    }),
    foreignKey({
      columns: [table.ticketId],
      foreignColumns: [ticket.id],
      name: "requirement_revision_ticket_id_fkey",
    }),
    unique("requirement_revision_id_ticket_id_key").on(table.id, table.ticketId),
    unique("requirement_revision_ticket_id_ordinal_key").on(table.ticketId, table.ordinal),
  ],
);

export type TicketRevisionMeta = {
  title?: string;
  description?: string;
  inputDigest?: string;
  sourceCommit?: string;
  citations?: unknown[];
  diagramRenders?: (string | null)[];
  rendererVersion?: string;
  [key: string]: unknown;
};

export const ticketRevision = kabiroSchema.table(
  "ticket_revision",
  {
    id: uuid("id").primaryKey().notNull(),
    ticketId: uuid("ticket_id").notNull(),
    kind: text("kind").$type<"document" | "technical_design">().notNull(),
    ordinal: integer("ordinal").notNull(),
    requirementRevisionId: uuid("requirement_revision_id"),
    previousRevisionId: uuid("previous_revision_id"),
    canonicalContent: text("canonical_content").notNull(),
    contentDigest: text("content_digest").notNull(),
    authorKind: text("author_kind").$type<"human" | "ai">().default("human").notNull(),
    proposalEntryId: uuid("proposal_entry_id"),
    turnId: uuid("turn_id"),
    planningTurnId: uuid("planning_turn_id"),
    meta: jsonb("meta").$type<TicketRevisionMeta>().default({}).notNull(),
    createdBy: uuid("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    index("ticket_revision_research_idx")
      .using("gin", sql`research_vector((meta ->> 'title'::text), canonical_content) tsvector_ops`)
      .where(sql`(${table.kind} = 'document'::text)`),
    foreignKey({
      columns: [table.createdBy],
      foreignColumns: [authUser.id],
      name: "ticket_revision_created_by_fkey",
    }),
    foreignKey({
      columns: [table.planningTurnId],
      foreignColumns: [agentTurn.id],
      name: "ticket_revision_planning_turn_id_fkey",
    }),
    foreignKey({
      columns: [table.previousRevisionId, table.ticketId],
      foreignColumns: [ticketRevision.id, ticketRevision.ticketId],
      name: "ticket_revision_previous_revision_id_ticket_id_fkey",
    }),
    foreignKey({
      columns: [table.proposalEntryId],
      foreignColumns: [conversationEntry.id],
      name: "ticket_revision_proposal_entry_id_fkey",
    }),
    foreignKey({
      columns: [table.requirementRevisionId, table.ticketId],
      foreignColumns: [requirementRevision.id, requirementRevision.ticketId],
      name: "ticket_revision_requirement_revision_id_ticket_id_fkey",
    }),
    foreignKey({
      columns: [table.ticketId],
      foreignColumns: [ticket.id],
      name: "ticket_revision_ticket_id_fkey",
    }),
    foreignKey({
      columns: [table.turnId],
      foreignColumns: [agentTurn.id],
      name: "ticket_revision_turn_id_fkey",
    }),
    unique("ticket_revision_ticket_kind_ordinal_key").on(table.ticketId, table.kind, table.ordinal),
    unique("ticket_revision_id_ticket_id_key").on(table.id, table.ticketId),
    unique("ticket_revision_id_ticket_req_key").on(
      table.id,
      table.ticketId,
      table.requirementRevisionId,
    ),
    unique("ticket_revision_proposal_entry_id_key").on(table.proposalEntryId),
    unique("ticket_revision_turn_id_key").on(table.turnId),
    check(
      "ticket_revision_kind_check",
      sql`${table.kind} = ANY (ARRAY['document'::text, 'technical_design'::text])`,
    ),
    check(
      "ticket_revision_author_kind_check",
      sql`${table.authorKind} = ANY (ARRAY['human'::text, 'ai'::text])`,
    ),
    check("ticket_revision_meta_check", sql`jsonb_typeof(${table.meta}) = 'object'::text`),
  ],
);

export const ticket = kabiroSchema.table(
  "ticket",
  {
    id: uuid("id").primaryKey().notNull(),
    projectId: uuid("project_id").notNull(),
    title: text("title").notNull(),
    description: text("description").default("").notNull(),
    state: text("state").$type<TicketState>().default("inbox").notNull(),
    version: bigint("version", { mode: "number" }).default(1).notNull(),
    createdBy: uuid("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    epicId: uuid("epic_id"),
    sourceTicketId: uuid("source_ticket_id"),
    trashedAt: timestamp("trashed_at", { withTimezone: true }),
    trashedBy: uuid("trashed_by"),
    trashStopPending: boolean("trash_stop_pending").default(false).notNull(),
    trashError: text("trash_error"),
    convertedToEpicId: uuid("converted_to_epic_id"),
    responsibleUserId: uuid("responsible_user_id"),
    responsibilityVersion: integer("responsibility_version").default(0).notNull(),
    requirementApprovalId: uuid("requirement_approval_id"),
    approvedRequirementRevisionId: uuid("approved_requirement_revision_id"),
    approvedTechnicalDesignRevisionId: uuid("approved_technical_design_revision_id"),
    requirementApprovedBy: uuid("requirement_approved_by"),
    requirementApprovedAt: timestamp("requirement_approved_at", { withTimezone: true }),
    followerOverrides: jsonb("follower_overrides")
      .$type<Record<string, boolean>>()
      .default({})
      .notNull(),
    followUpSource: jsonb("follow_up_source").$type<TicketFollowUpSource | null>(),
    responsibilityEvents: jsonb("responsibility_events")
      .$type<TicketResponsibilityEvent[]>()
      .default([])
      .notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    index("ticket_epic_idx").using(
      "btree",
      table.projectId.asc().nullsLast(),
      table.epicId.asc().nullsLast(),
    ),
    index("ticket_source_ticket_idx")
      .using("btree", table.sourceTicketId.asc().nullsLast())
      .where(sql`${table.sourceTicketId} IS NOT NULL`),
    index("ticket_project_updated_idx").using(
      "btree",
      table.projectId.asc().nullsLast(),
      table.updatedAt.desc().nullsFirst(),
      table.id.desc().nullsFirst(),
    ),
    index("ticket_research_idx").using(
      "gin",
      sql`research_vector(title, description) tsvector_ops`,
    ),
    index("ticket_title_trgm_idx").using("gin", sql`lower(title) gin_trgm_ops`),
    foreignKey({
      columns: [table.convertedToEpicId],
      foreignColumns: [epic.id],
      name: "ticket_converted_to_epic_id_fkey",
    }),
    foreignKey({
      columns: [table.createdBy],
      foreignColumns: [authUser.id],
      name: "ticket_created_by_fkey",
    }),
    foreignKey({
      columns: [table.epicId, table.projectId],
      foreignColumns: [epic.id, epic.projectId],
      name: "ticket_epic_id_project_id_fkey",
    }),
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [project.id],
      name: "ticket_project_id_fkey",
    }),
    foreignKey({
      columns: [table.sourceTicketId],
      foreignColumns: [ticket.id],
      name: "ticket_source_ticket_id_fkey",
    }).onDelete("set null"),
    foreignKey({
      columns: [table.trashedBy],
      foreignColumns: [authUser.id],
      name: "ticket_trashed_by_fkey",
    }),
    foreignKey({
      columns: [table.responsibleUserId],
      foreignColumns: [authUser.id],
      name: "ticket_responsible_user_id_fkey",
    }),
    foreignKey({
      columns: [table.requirementApprovedBy],
      foreignColumns: [authUser.id],
      name: "ticket_requirement_approved_by_fkey",
    }),
    foreignKey({
      columns: [table.approvedRequirementRevisionId, table.id],
      foreignColumns: [requirementRevision.id, requirementRevision.ticketId],
      name: "ticket_approved_requirement_revision_id_id_fkey",
    }),
    foreignKey({
      columns: [
        table.approvedTechnicalDesignRevisionId,
        table.id,
        table.approvedRequirementRevisionId,
      ],
      foreignColumns: [
        ticketRevision.id,
        ticketRevision.ticketId,
        ticketRevision.requirementRevisionId,
      ],
      name: "ticket_approved_technical_design_fk",
    }),
    unique("ticket_id_project_id_key").on(table.id, table.projectId),
    unique("ticket_requirement_approval_id_key").on(table.requirementApprovalId),
    unique("ticket_requirement_approval_id_id_key").on(table.requirementApprovalId, table.id),
    unique("ticket_approved_requirement_revision_id_key").on(table.approvedRequirementRevisionId),
    check(
      "ticket_state_check",
      sql`${table.state} IN ('inbox', 'backlog', 'ready', 'in-progress', 'cancelled', 'done')`,
    ),
  ],
);

export const ticketDependency = kabiroSchema.table(
  "ticket_dependency",
  {
    projectId: uuid("project_id").notNull(),
    ticketId: uuid("ticket_id").notNull(),
    prerequisiteId: uuid("prerequisite_id").notNull(),
    createdBy: uuid("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    index("ticket_dependency_prerequisite_idx").using(
      "btree",
      table.projectId.asc().nullsLast(),
      table.prerequisiteId.asc().nullsLast(),
    ),
    foreignKey({
      columns: [table.createdBy],
      foreignColumns: [authUser.id],
      name: "ticket_dependency_created_by_fkey",
    }),
    foreignKey({
      columns: [table.prerequisiteId, table.projectId],
      foreignColumns: [ticket.id, ticket.projectId],
      name: "ticket_dependency_prerequisite_id_project_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [project.id],
      name: "ticket_dependency_project_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.ticketId, table.projectId],
      foreignColumns: [ticket.id, ticket.projectId],
      name: "ticket_dependency_ticket_id_project_id_fkey",
    }).onDelete("cascade"),
    primaryKey({
      columns: [table.projectId, table.ticketId, table.prerequisiteId],
      name: "ticket_dependency_pkey",
    }),
    check("ticket_dependency_check", sql`${table.ticketId} <> ${table.prerequisiteId}`),
  ],
);

export const inboxReceipt = kabiroSchema.table(
  "inbox_receipt",
  {
    userId: uuid("user_id").notNull(),
    itemId: text("item_id").notNull(),
    seenEventId: text("seen_event_id"),
    archived: boolean("archived").default(false).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    primaryKey({ columns: [table.userId, table.itemId], name: "inbox_receipt_pkey" }),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [authUser.id],
      name: "inbox_receipt_user_id_fkey",
    }).onDelete("cascade"),
  ],
);
