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
import type { TicketState } from "#domain/ticket";
import { authUser } from "./auth";
import { agentTurn } from "./coding";
import { conversationEntry } from "./conversations";
import { kabiroSchema } from "./namespaces";
import { project } from "./projects";

type EpicConfirmationRecord = {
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

export const epic = kabiroSchema.table(
  "epic",
  {
    id: uuid("id").primaryKey().notNull(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => project.id, { onDelete: "cascade" }),
    parentId: uuid("parent_id"),
    title: text("title").notNull(),
    description: text("description").default("").notNull(),
    version: bigint("version", { mode: "number" }).default(1).notNull(),
    confirmation: jsonb("confirmation").$type<EpicConfirmationRecord | null>(),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => authUser.id),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t): PgTableExtraConfigValue[] => [
    index("epic_project_parent_idx").on(t.projectId, t.parentId),
    index("epic_research_idx").using("gin", sql`research_vector(title, description) tsvector_ops`),
    index("epic_title_trgm_idx").using("gin", sql`lower(title) gin_trgm_ops`),
    uniqueIndex("epic_confirmation_command_uidx")
      .on(sql`((${t.confirmation} ->> 'commandId'::text))`)
      .where(sql`${t.confirmation} IS NOT NULL`),
    uniqueIndex("epic_confirmation_proposal_uidx")
      .on(sql`((${t.confirmation} ->> 'proposalEntryId'::text))`)
      .where(sql`${t.confirmation} IS NOT NULL`),
    foreignKey({
      columns: [t.parentId],
      foreignColumns: [epic.id],
      name: "epic_parent_id_fkey",
    }),
    check("epic_not_own_parent", sql`${t.parentId} IS DISTINCT FROM ${t.id}`),
  ],
);

type TicketRevisionMeta = {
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
    kind: text("kind").$type<"document" | "requirement" | "technical_design">().notNull(),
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
    createdBy: uuid("created_by")
      .notNull()
      .references(() => authUser.id),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t): PgTableExtraConfigValue[] => [
    index("ticket_revision_research_idx")
      .using("gin", sql`research_vector((meta ->> 'title'::text), canonical_content) tsvector_ops`)
      .where(sql`${t.kind} IN ('document'::text, 'requirement'::text)`),
    foreignKey({
      columns: [t.ticketId],
      foreignColumns: [ticket.id],
      name: "ticket_revision_ticket_id_fkey",
    }),
    foreignKey({
      columns: [t.previousRevisionId],
      foreignColumns: [ticketRevision.id],
      name: "ticket_revision_previous_revision_id_fkey",
    }),
    foreignKey({
      columns: [t.requirementRevisionId],
      foreignColumns: [ticketRevision.id],
      name: "ticket_revision_requirement_revision_id_fkey",
    }),
    foreignKey({
      columns: [t.proposalEntryId],
      foreignColumns: [conversationEntry.id],
      name: "ticket_revision_proposal_entry_id_fkey",
    }),
    foreignKey({
      columns: [t.turnId],
      foreignColumns: [agentTurn.id],
      name: "ticket_revision_turn_id_fkey",
    }),
    foreignKey({
      columns: [t.planningTurnId],
      foreignColumns: [agentTurn.id],
      name: "ticket_revision_planning_turn_id_fkey",
    }),
    unique("ticket_revision_ticket_kind_ordinal_key").on(t.ticketId, t.kind, t.ordinal),
    unique("ticket_revision_proposal_entry_id_key").on(t.proposalEntryId),
    unique("ticket_revision_turn_id_key").on(t.turnId),
    check(
      "ticket_revision_requirement_kind_check",
      sql`${t.kind} <> 'requirement'::text OR ${t.requirementRevisionId} IS NULL`,
    ),
  ],
);

export const ticket = kabiroSchema.table(
  "ticket",
  {
    id: uuid("id").primaryKey().notNull(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => project.id),
    title: text("title").notNull(),
    description: text("description").default("").notNull(),
    state: text("state").$type<TicketState>().default("inbox").notNull(),
    version: bigint("version", { mode: "number" }).default(1).notNull(),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => authUser.id),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    epicId: uuid("epic_id").references(() => epic.id),
    sourceTicketId: uuid("source_ticket_id"),
    trashedAt: timestamp("trashed_at", { withTimezone: true }),
    trashedBy: uuid("trashed_by").references(() => authUser.id),
    trashStopPending: boolean("trash_stop_pending").default(false).notNull(),
    trashError: text("trash_error"),
    convertedToEpicId: uuid("converted_to_epic_id").references(() => epic.id),
    responsibleUserId: uuid("responsible_user_id").references(() => authUser.id),
    approvedRequirementRevisionId: uuid("approved_requirement_revision_id"),
    approvedTechnicalDesignRevisionId: uuid("approved_technical_design_revision_id"),
    requirementApprovedBy: uuid("requirement_approved_by").references(() => authUser.id),
    requirementApprovedAt: timestamp("requirement_approved_at", { withTimezone: true }),
    followerOverrides: jsonb("follower_overrides")
      .$type<Record<string, boolean>>()
      .default({})
      .notNull(),
    followUpSource: jsonb("follow_up_source").$type<TicketFollowUpSource | null>(),
  },
  (t): PgTableExtraConfigValue[] => [
    index("ticket_epic_idx").on(t.projectId, t.epicId),
    index("ticket_source_ticket_idx")
      .on(t.sourceTicketId)
      .where(sql`${t.sourceTicketId} IS NOT NULL`),
    index("ticket_project_updated_idx").on(t.projectId, t.updatedAt, t.id),
    index("ticket_active_board_idx")
      .on(t.projectId, t.updatedAt, t.id)
      .where(
        sql`${t.trashedAt} IS NULL AND ${t.convertedToEpicId} IS NULL AND ${t.state} NOT IN ('done'::text, 'cancelled'::text)`,
      ),
    index("ticket_research_idx").using(
      "gin",
      sql`research_vector(title, description) tsvector_ops`,
    ),
    index("ticket_title_trgm_idx").using("gin", sql`lower(title) gin_trgm_ops`),
    foreignKey({
      columns: [t.sourceTicketId],
      foreignColumns: [ticket.id],
      name: "ticket_source_ticket_id_fkey",
    }).onDelete("set null"),
    foreignKey({
      columns: [t.approvedRequirementRevisionId],
      foreignColumns: [ticketRevision.id],
      name: "ticket_approved_requirement_revision_id_fkey",
    }),
    foreignKey({
      columns: [t.approvedTechnicalDesignRevisionId],
      foreignColumns: [ticketRevision.id],
      name: "ticket_approved_technical_design_revision_id_fkey",
    }),
  ],
);

export const ticketDependency = kabiroSchema.table(
  "ticket_dependency",
  {
    projectId: uuid("project_id")
      .notNull()
      .references(() => project.id, { onDelete: "cascade" }),
    ticketId: uuid("ticket_id")
      .notNull()
      .references(() => ticket.id, { onDelete: "cascade" }),
    prerequisiteId: uuid("prerequisite_id")
      .notNull()
      .references(() => ticket.id, { onDelete: "cascade" }),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => authUser.id),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t): PgTableExtraConfigValue[] => [
    primaryKey({
      columns: [t.projectId, t.ticketId, t.prerequisiteId],
      name: "ticket_dependency_pkey",
    }),
    index("ticket_dependency_prerequisite_idx").on(t.projectId, t.prerequisiteId),
    check("ticket_dependency_check", sql`${t.ticketId} <> ${t.prerequisiteId}`),
  ],
);

export const inboxItem = kabiroSchema.table(
  "inbox_item",
  {
    id: uuid("id").primaryKey().notNull(),
    userId: uuid("user_id")
      .notNull()
      .references(() => authUser.id, { onDelete: "cascade" }),
    itemKey: text("item_key").notNull(),
    kind: text("kind").notNull(),
    eventId: text("event_id").notNull(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => project.id, { onDelete: "cascade" }),
    ticketId: uuid("ticket_id").references(() => ticket.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    preview: text("preview").default("").notNull(),
    target: text("target")
      .$type<"ticket" | "conversation" | "coding" | "review" | "inputs">()
      .notNull(),
    targetId: text("target_id"),
    contextId: text("context_id"),
    needsAction: boolean("needs_action").default(false).notNull(),
    unread: boolean("unread").default(true).notNull(),
    archived: boolean("archived").default(false).notNull(),
    updates: integer("updates").default(1).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t): PgTableExtraConfigValue[] => [
    unique("inbox_item_user_key_unique").on(t.userId, t.itemKey),
    index("inbox_item_user_updated_idx").on(t.userId, t.updatedAt),
    index("inbox_item_project_idx").on(t.projectId),
    index("inbox_item_ticket_idx").on(t.ticketId),
  ],
);
