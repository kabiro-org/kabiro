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
import type { CodingAdmission, HumanControlLease } from "#domain/agent-execution";
import type { DeliveryRecord, ExecutionProvenance } from "#domain/provenance";
import type { CarriedApprovalRecord } from "#domain/review";
import type { EpicRunState, TicketState } from "#domain/ticket";
import { authUser } from "./auth";
import { kabiroSchema } from "./namespaces";
import { project } from "./projects";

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
    createdBy: uuid("created_by")
      .notNull()
      .references(() => authUser.id),
    runState: text("run_state").$type<EpicRunState>().default("idle").notNull(),
    runStartedBy: uuid("run_started_by").references(() => authUser.id),
    runUpdatedAt: timestamp("run_updated_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t): PgTableExtraConfigValue[] => [
    index("epic_project_parent_idx").on(t.projectId, t.parentId),
    index("epic_parent_fk_idx").on(t.parentId),
    index("epic_running_idx")
      .on(t.projectId, t.runUpdatedAt, t.id)
      .where(sql`${t.runState} = 'running'::text`),
    index("epic_research_idx").using("gin", sql`research_vector(title, description) tsvector_ops`),
    index("epic_title_trgm_idx").using("gin", sql`lower(title) kabiro.gin_trgm_ops`),
    foreignKey({
      columns: [t.parentId],
      foreignColumns: [epic.id],
      name: "epic_parent_id_fkey",
    }),
    check("epic_not_own_parent", sql`${t.parentId} IS DISTINCT FROM ${t.id}`),
  ],
);

export const ticket = kabiroSchema.table(
  "ticket",
  {
    id: uuid("id").primaryKey().notNull(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => project.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    description: text("description").default("").notNull(),
    currentContent: text("current_content"),
    criteriaCount: integer("criteria_count").default(0).notNull(),
    state: text("state").$type<TicketState>().default("inbox").notNull(),
    version: bigint("version", { mode: "number" }).default(1).notNull(),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => authUser.id),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    epicId: uuid("epic_id").references(() => epic.id, { onDelete: "set null" }),
    sourceTicketId: uuid("source_ticket_id"),
    trashedAt: timestamp("trashed_at", { withTimezone: true }),
    responsibleUserId: uuid("responsible_user_id").references(() => authUser.id),
    requirementApprovedAt: timestamp("requirement_approved_at", { withTimezone: true }),
    requirementApprovedBy: uuid("requirement_approved_by").references(() => authUser.id),
    requirementDigest: text("requirement_digest"),
    followerOverrides: jsonb("follower_overrides")
      .$type<Record<string, boolean>>()
      .default({})
      .notNull(),
    branchName: text("branch_name"),
    baseSha: text("base_sha"),
    headSha: text("head_sha"),
    prNumber: bigint("pr_number", { mode: "number" }),
    mergeSha: text("merge_sha"),
    opencodeSessionId: text("opencode_session_id"),
    codingTranscript: jsonb("coding_transcript").$type<Record<string, unknown> | null>(),
    codingAdmission: jsonb("coding_admission").$type<CodingAdmission | null>(),
    humanControl: jsonb("human_control").$type<HumanControlLease | null>(),
    lastExecutionReceipt: jsonb("last_execution_receipt").$type<ExecutionProvenance | null>(),
    deliveryApproval: jsonb("delivery_approval").$type<{
      commitSha: string;
      baseSha: string;
      approvedBy: string;
      approvedAt: string;
      autoQueued?: boolean | undefined;
      needsReverify?: boolean | undefined;
    } | null>(),
    carriedApproval: jsonb("carried_approval").$type<CarriedApprovalRecord | null>(),
    deliveryQueuedAt: timestamp("delivery_queued_at", { withTimezone: true }),
    humanReviewRequired: boolean("human_review_required").default(false).notNull(),
    deliveryReceipt: jsonb("delivery_receipt").$type<DeliveryRecord | null>(),
    codingStoppedAt: timestamp("coding_stopped_at", { withTimezone: true }),
    deliveryError: text("delivery_error"),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
  },
  (t): PgTableExtraConfigValue[] => [
    index("ticket_epic_idx").on(t.projectId, t.epicId),
    index("ticket_epic_fk_idx").on(t.epicId),
    index("ticket_source_ticket_idx")
      .on(t.sourceTicketId)
      .where(sql`${t.sourceTicketId} IS NOT NULL`),
    index("ticket_project_merge_sha_idx")
      .on(t.projectId, t.mergeSha)
      .where(sql`${t.mergeSha} IS NOT NULL`),
    index("ticket_coding_admission_idx").on(t.id).where(sql`${t.codingAdmission} IS NOT NULL`),
    index("ticket_project_updated_idx").on(t.projectId, t.updatedAt, t.id),
    index("ticket_board_active_idx")
      .on(t.projectId, t.updatedAt, t.id)
      .where(sql`${t.trashedAt} IS NULL AND ${t.state} NOT IN ('done','cancelled')`),
    index("ticket_board_history_idx")
      .on(t.projectId, t.updatedAt, t.id)
      .where(sql`${t.trashedAt} IS NULL AND ${t.state} IN ('done','cancelled')`),
    index("ticket_project_pr_idx")
      .on(t.projectId, t.prNumber)
      .where(sql`${t.prNumber} IS NOT NULL`),
    uniqueIndex("ticket_project_branch_uidx")
      .on(t.projectId, t.branchName)
      .where(sql`${t.branchName} IS NOT NULL`),
    index("ticket_merge_queue_idx")
      .on(t.projectId, t.deliveryQueuedAt, t.createdAt, t.id)
      .where(
        sql`${t.deliveryApproval} IS NOT NULL AND ${t.deliveryQueuedAt} IS NOT NULL AND ${t.mergeSha} IS NULL`,
      ),
    index("ticket_active_change_idx")
      .on(t.projectId, t.createdAt)
      .where(sql`${t.branchName} IS NOT NULL AND ${t.mergeSha} IS NULL AND ${t.trashedAt} IS NULL`),
    index("ticket_project_delivered_idx")
      .on(t.projectId, t.deliveredAt, t.id)
      .where(sql`${t.deliveredAt} IS NOT NULL`),
    index("ticket_project_trashed_idx")
      .on(t.projectId, t.trashedAt)
      .where(sql`${t.trashedAt} IS NOT NULL`),
    check("ticket_criteria_count_check", sql`${t.criteriaCount} >= 0`),
    check(
      "ticket_state_check",
      sql`${t.state} IN ('inbox','backlog','ready','in-progress','cancelled','done')`,
    ),
    check("ticket_delivery_pair_check", sql`(${t.mergeSha} IS NULL) = (${t.deliveredAt} IS NULL)`),
    check(
      "ticket_queue_active_check",
      sql`(${t.deliveryQueuedAt} IS NULL) OR (${t.deliveryApproval} IS NOT NULL AND ${t.mergeSha} IS NULL)`,
    ),
    check(
      "ticket_queue_pair_check",
      sql`(${t.mergeSha} IS NOT NULL) OR ((${t.deliveryApproval} IS NULL) = (${t.deliveryQueuedAt} IS NULL))`,
    ),
    check(
      "ticket_delivered_state_check",
      sql`(${t.mergeSha} IS NULL) OR (${t.state} = 'done' AND ${t.branchName} IS NOT NULL)`,
    ),
    check(
      "ticket_approved_content_check",
      sql`(${t.requirementApprovedAt} IS NULL) OR (${t.currentContent} IS NOT NULL)`,
    ),
    index("ticket_research_idx").using(
      "gin",
      sql`research_vector(title, description || ' ' || coalesce(current_content, '')) tsvector_ops`,
    ),
    index("ticket_title_trgm_idx").using("gin", sql`lower(title) kabiro.gin_trgm_ops`),
    foreignKey({
      columns: [t.sourceTicketId],
      foreignColumns: [ticket.id],
      name: "ticket_source_ticket_id_fkey",
    }).onDelete("set null"),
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
    index("ticket_dependency_ticket_fk_idx").on(t.ticketId),
    index("ticket_dependency_prerequisite_fk_idx").on(t.prerequisiteId),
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
    target: text("target").$type<"ticket" | "conversation" | "coding" | "review">().notNull(),
    targetId: text("target_id"),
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
    index("inbox_item_item_key_idx").on(t.itemKey),
    index("inbox_item_target_kind_idx")
      .on(t.targetId, t.kind)
      .where(sql`${t.targetId} IS NOT NULL`),
    index("inbox_item_user_actionable_idx").on(t.userId).where(sql`${t.needsAction} = true`),
    index("inbox_item_retention_idx").on(t.updatedAt).where(sql`${t.needsAction} = false`),
  ],
);
