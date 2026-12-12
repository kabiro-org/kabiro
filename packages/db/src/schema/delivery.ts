import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  jsonb,
  type PgTableExtraConfigValue,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { authUser } from "./auth";
import { agentTurn } from "./coding";
import type { ChangeAgentState, ChangeState, VerificationState } from "./enums";
import { kabiroSchema } from "./namespaces";
import { project } from "./projects";
import { runtimeAttempt } from "./runtime";
import { ticket } from "./tickets";

export type DeliveryApprovalRecord = {
  id: string;
  verificationId: string;
  commitSha: string;
  approvedBy: string;
  approvedAt: string;
  candidateReviewId: string | null;
  monitoringIncidentId: string | null;
  monitoringPolicyId: string | null;
};

export type StagingPromotionRecord = {
  id: string;
  ordinal: number;
  commitSha: string;
  previousRuntimeAttemptId: string | null;
  replacementRuntimeAttemptId: string | null;
  supersedesId: string | null;
  retryCommandId: string | null;
  state: "pending" | "starting" | "switching" | "succeeded" | "failed";
  lastError: string | null;
  activeKey: string | null;
  idempotencyKey: string | null;
  createdBy: string | null;
  requestedAt: string;
  updatedAt: string;
  completedAt: string | null;
};

export type ChangeMeta = {
  deliveryWaitingSha?: string | null;
  committedAt?: string | null;
  commitSource?: "agent" | "workspace" | "integration" | null;
  integrationConflictBaseSha?: string | null;
  sessionActiveInboxId?: string | null;
  sessionLastError?: string | null;
  sessionCreatedAt?: string | null;
  sessionStopDispatched?: boolean;
  sessionStopId?: string | null;
  sessionStopTurnId?: string | null;
  sessionNativeSessionConfirmedAt?: string | null;
  sessionImplementationSessionId?: string | null;
  sessionImplementationSessionConfirmedAt?: string | null;
};

export const change = kabiroSchema.table(
  "change",
  {
    id: uuid("id").primaryKey().notNull(),
    projectId: uuid("project_id").notNull(),
    ticketId: uuid("ticket_id").notNull(),
    requirementApprovalId: uuid("requirement_approval_id").notNull(),
    branchName: text("branch_name").notNull(),
    baseSha: text("base_sha").notNull(),
    headSha: text("head_sha"),
    integrationBaseSha: text("integration_base_sha"),
    commitError: text("commit_error"),
    state: text("state").$type<ChangeState>().notNull(),
    version: bigint("version", { mode: "number" }).default(1).notNull(),
    createdBy: uuid("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    cancelRequestedAt: timestamp("cancel_requested_at", { withTimezone: true }),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    failure: text("failure"),
    runtimeAttemptId: uuid("runtime_attempt_id"),
    sessionRuntimeAttemptId: uuid("session_runtime_attempt_id"),
    opencodeSessionId: text("opencode_session_id"),
    sessionState: text("session_state").$type<ChangeAgentState>(),
    sessionCreatedBy: uuid("session_created_by"),
    sessionUpdatedAt: timestamp("session_updated_at", { withTimezone: true }),
    sessionActiveTurnId: uuid("session_active_turn_id"),
    sessionStopPending: boolean("session_stop_pending").default(false).notNull(),
    meta: jsonb("meta").$type<ChangeMeta>().default({}).notNull(),
    deliveryApprovals: jsonb("delivery_approvals")
      .$type<DeliveryApprovalRecord[]>()
      .default([])
      .notNull(),
    stagingPromotions: jsonb("staging_promotions")
      .$type<StagingPromotionRecord[]>()
      .default([])
      .notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    index("change_project_created_idx").on(table.projectId, table.createdAt),
    index("change_ticket_id_idx").using("btree", table.ticketId.asc().nullsLast()),
    uniqueIndex("change_one_active_per_ticket")
      .using("btree", table.ticketId.asc().nullsLast())
      .where(
        sql`(${table.state} = ANY (ARRAY['branch-pending'::text, 'starting'::text, 'active'::text, 'cancelling'::text]))`,
      ),
    uniqueIndex("change_opencode_session_uidx")
      .using("btree", table.opencodeSessionId.asc().nullsLast())
      .where(sql`(${table.opencodeSessionId} IS NOT NULL)`),
    foreignKey({
      columns: [table.createdBy],
      foreignColumns: [authUser.id],
      name: "change_created_by_fkey",
    }),
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [project.id],
      name: "change_project_id_fkey",
    }),
    foreignKey({
      columns: [table.requirementApprovalId, table.ticketId],
      foreignColumns: [ticket.requirementApprovalId, ticket.id],
      name: "change_requirement_approval_id_ticket_id_fkey",
    }),
    foreignKey({
      columns: [table.runtimeAttemptId, table.id],
      foreignColumns: [runtimeAttempt.id, runtimeAttempt.changeId],
      name: "change_runtime_attempt_fk",
    }),
    foreignKey({
      columns: [table.ticketId, table.projectId],
      foreignColumns: [ticket.id, ticket.projectId],
      name: "change_ticket_id_project_id_fkey",
    }),
    foreignKey({
      columns: [table.sessionActiveTurnId],
      foreignColumns: [agentTurn.id],
      name: "change_session_active_turn_id_fkey",
    }),
    foreignKey({
      columns: [table.sessionCreatedBy],
      foreignColumns: [authUser.id],
      name: "change_session_created_by_fkey",
    }),
    foreignKey({
      columns: [table.sessionRuntimeAttemptId, table.id],
      foreignColumns: [runtimeAttempt.id, runtimeAttempt.changeId],
      name: "change_session_runtime_change_fk",
    }),
    unique("change_id_project_id_key").on(table.id, table.projectId),
    unique("change_id_ticket_id_key").on(table.id, table.ticketId),
    unique("change_project_id_branch_name_key").on(table.projectId, table.branchName),
    unique("change_requirement_approval_id_key").on(table.requirementApprovalId),
    unique("change_runtime_attempt_id_key").on(table.runtimeAttemptId),
    check("change_base_sha_check", sql`${table.baseSha} ~ '^[0-9a-f]{40}$|^[0-9a-f]{64}$'::text`),
    check(
      "change_head_sha_check",
      sql`(${table.headSha} IS NULL) OR (${table.headSha} ~ '^[0-9a-f]{40}$|^[0-9a-f]{64}$'::text)`,
    ),
    check(
      "change_integration_base_sha_check",
      sql`(${table.integrationBaseSha} IS NULL) OR (${table.integrationBaseSha} ~ '^[0-9a-f]{40}$|^[0-9a-f]{64}$'::text)`,
    ),
    check(
      "change_branch_name_check",
      sql`${table.branchName} ~ '^kabiro/change-[0-9a-f]{12}$'::text`,
    ),
    check(
      "change_state_check",
      sql`${table.state} IN ('branch-pending', 'starting', 'active', 'cancelling', 'cancelled', 'failed', 'delivering', 'delivered')`,
    ),
    check(
      "change_session_state_check",
      sql`(${table.sessionState} IS NULL) OR (${table.sessionState} IN ('starting', 'working', 'waiting', 'stopped', 'failed', 'committed'))`,
    ),
    check(
      "change_check",
      sql`(${table.state} = 'cancelled'::text) = (${table.cancelledAt} IS NOT NULL)`,
    ),
    check("change_version_check", sql`${table.version} > 0`),
    check(
      "change_session_presence_check",
      sql`((${table.sessionState} IS NULL) AND (${table.sessionRuntimeAttemptId} IS NULL) AND (${table.opencodeSessionId} IS NULL) AND (${table.sessionCreatedBy} IS NULL) AND (${table.sessionUpdatedAt} IS NULL) AND (${table.sessionActiveTurnId} IS NULL) AND (NOT ${table.sessionStopPending})) OR ((${table.sessionState} IS NOT NULL) AND (${table.sessionRuntimeAttemptId} IS NOT NULL) AND (${table.sessionCreatedBy} IS NOT NULL) AND (${table.sessionUpdatedAt} IS NOT NULL))`,
    ),
    check(
      "change_session_starting_check",
      sql`(${table.sessionState} IS DISTINCT FROM 'starting'::text) OR (${table.opencodeSessionId} IS NULL) OR (length(${table.opencodeSessionId}) > 0)`,
    ),
    check(
      "change_session_opencode_session_id_check",
      sql`length(COALESCE(${table.opencodeSessionId}, ''::text)) <= 200`,
    ),
    check(
      "change_session_stop_pending_state",
      sql`(NOT ${table.sessionStopPending}) OR ((${table.sessionState} IS NOT NULL) AND (${table.sessionState} = 'stopped'::text))`,
    ),
    check("change_meta_object_check", sql`jsonb_typeof(${table.meta}) = 'object'::text`),
    check(
      "change_delivery_approvals_array_check",
      sql`jsonb_typeof(${table.deliveryApprovals}) = 'array'::text`,
    ),
    check(
      "change_staging_promotions_array_check",
      sql`jsonb_typeof(${table.stagingPromotions}) = 'array'::text`,
    ),
  ],
);

export type VerificationMeta = {
  runnerId?: number | null;
  runnerUuid?: string | null;
  runnerToken?: string | null;
  runnerJobHandle?: string | null;
  diagnosis?: Record<string, unknown> | null;
  repairPromptedAt?: string | null;
  retryablePredecessorAttemptId?: string | null;
};

export const verification = kabiroSchema.table(
  "verification",
  {
    id: uuid("id").primaryKey().notNull(),
    changeId: uuid("change_id").notNull(),
    commitSha: text("commit_sha").notNull(),
    pullRequestNumber: bigint("pull_request_number", { mode: "number" }).notNull(),
    workflowId: text("workflow_id").default("kabiro-verification.yml").notNull(),
    actionRunId: bigint("action_run_id", { mode: "number" }),
    actionRunUrl: text("action_run_url"),
    runtimeAttemptId: uuid("runtime_attempt_id"),
    state: text("state").$type<VerificationState>().default("pending").notNull(),
    summary: text("summary"),
    createdBy: uuid("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    meta: jsonb("meta").$type<VerificationMeta>().default({}).notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    uniqueIndex("verification_one_active_per_change")
      .using("btree", table.changeId.asc().nullsLast())
      .where(
        sql`(${table.state} = ANY (ARRAY['pending'::text, 'runner-starting'::text, 'running'::text]))`,
      ),
    foreignKey({
      columns: [table.changeId],
      foreignColumns: [change.id],
      name: "verification_change_id_fkey",
    }),
    foreignKey({
      columns: [table.createdBy],
      foreignColumns: [authUser.id],
      name: "verification_created_by_fkey",
    }),
    foreignKey({
      columns: [table.runtimeAttemptId, table.id],
      foreignColumns: [runtimeAttempt.id, runtimeAttempt.verificationId],
      name: "verification_runtime_fk",
    }),
    unique("verification_id_change_id_commit_sha_key").on(
      table.id,
      table.changeId,
      table.commitSha,
    ),
    unique("verification_change_id_commit_sha_key").on(table.changeId, table.commitSha),
    unique("verification_runtime_attempt_id_key").on(table.runtimeAttemptId),
    check(
      "verification_state_check",
      sql`${table.state} IN ('pending', 'runner-starting', 'running', 'succeeded', 'failed', 'cancelled')`,
    ),
    check(
      "verification_check",
      sql`(${table.state} = ANY (ARRAY['succeeded'::text, 'failed'::text, 'cancelled'::text])) = (${table.completedAt} IS NOT NULL)`,
    ),
    check(
      "verification_check1",
      sql`(${table.state} <> ALL (ARRAY['runner-starting'::text, 'running'::text, 'succeeded'::text, 'failed'::text])) OR (${table.actionRunId} IS NOT NULL)`,
    ),
    check(
      "verification_commit_sha_check",
      sql`${table.commitSha} ~ '^[0-9a-f]{40}$|^[0-9a-f]{64}$'::text`,
    ),
    check(
      "verification_summary_check",
      sql`(${table.summary} IS NULL) OR (length(${table.summary}) <= 2000)`,
    ),
    check("verification_meta_object_check", sql`jsonb_typeof(${table.meta}) = 'object'::text`),
  ],
);
