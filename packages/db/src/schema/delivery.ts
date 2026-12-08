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
import { agentTurn } from "./coding";
import {
  changeAgentState,
  changeCommitSource,
  changeCommitState,
  changeState,
  verificationState,
} from "./enums";
import { monitoringIncident } from "./monitoring";
import { kabiroSchema } from "./namespaces";
import { project } from "./projects";
import { candidateReview } from "./review";
import { runtimeAttempt } from "./runtime";
import { ticket } from "./tickets";

export type ChangeMeta = {
  deliveryWaitingSha?: string | null;
  writerTurnId?: string | null;
  writerFenceRequired?: boolean;
  writerRequestId?: string | null;
  writerHandoffKind?: string | null;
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
    state: changeState("state").notNull(),
    version: bigint("version", { mode: "number" }).default(1).notNull(),
    createdBy: uuid("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    cancelRequestedAt: timestamp("cancel_requested_at", { withTimezone: true }),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    failure: text("failure"),
    runtimeAttemptId: uuid("runtime_attempt_id"),
    writerState: text("writer_state")
      .$type<"unassigned" | "agent-preparing" | "agent" | "handoff" | "human">()
      .default("unassigned")
      .notNull(),
    writerEpoch: bigint("writer_epoch", { mode: "number" }).default(1).notNull(),
    writerUserId: uuid("writer_user_id"),
    writerFenceAttemptId: uuid("writer_fence_attempt_id"),
    writerRequestedBy: uuid("writer_requested_by"),
    writerUpdatedAt: timestamp("writer_updated_at", { withTimezone: true }).defaultNow().notNull(),
    sessionRuntimeAttemptId: uuid("session_runtime_attempt_id"),
    opencodeSessionId: text("opencode_session_id"),
    sessionState: changeAgentState("session_state"),
    sessionCreatedBy: uuid("session_created_by"),
    sessionUpdatedAt: timestamp("session_updated_at", { withTimezone: true }),
    sessionActiveTurnId: uuid("session_active_turn_id"),
    sessionStopPending: boolean("session_stop_pending").default(false).notNull(),
    meta: jsonb("meta").$type<ChangeMeta>().default({}).notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    index("change_project_created_idx").on(table.projectId, table.createdAt),
    index("change_ticket_id_idx").using("btree", table.ticketId.asc().nullsLast()),
    uniqueIndex("change_one_active_per_ticket")
      .using("btree", table.ticketId.asc().nullsLast())
      .where(
        sql`(${table.state} = ANY (ARRAY['branch-pending'::change_state, 'starting'::change_state, 'active'::change_state, 'cancelling'::change_state]))`,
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
      columns: [table.writerFenceAttemptId],
      foreignColumns: [runtimeAttempt.id],
      name: "change_fence_attempt_id_fkey",
    }),
    foreignKey({
      columns: [table.writerRequestedBy],
      foreignColumns: [authUser.id],
      name: "change_handoff_requested_by_fkey",
    }),
    foreignKey({
      columns: [table.writerUserId],
      foreignColumns: [authUser.id],
      name: "change_editor_user_id_fkey",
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
    unique("change_id_branch_name_base_sha_key").on(table.id, table.branchName, table.baseSha),
    unique("change_id_project_id_base_sha_key").on(table.id, table.projectId, table.baseSha),
    unique("change_id_project_id_key").on(table.id, table.projectId),
    unique("change_id_ticket_id_key").on(table.id, table.ticketId),
    unique("change_project_id_branch_name_key").on(table.projectId, table.branchName),
    unique("change_requirement_approval_id_key").on(table.requirementApprovalId),
    unique("change_runtime_attempt_id_key").on(table.runtimeAttemptId),
    check("change_base_sha_check", sql`${table.baseSha} ~ '^[0-9a-f]{40}$|^[0-9a-f]{64}$'::text`),
    check(
      "change_branch_name_check",
      sql`${table.branchName} ~ '^kabiro/change-[0-9a-f]{12}$'::text`,
    ),
    check(
      "change_check",
      sql`(${table.state} = 'cancelled'::change_state) = (${table.cancelledAt} IS NOT NULL)`,
    ),
    check("change_version_check", sql`${table.version} > 0`),
    check(
      "change_human_writer_check",
      sql`(${table.writerState} = 'human'::text) = (${table.writerUserId} IS NOT NULL)`,
    ),
    check(
      "change_handoff_writer_check",
      sql`(${table.writerState} = 'handoff'::text) = (${table.writerRequestedBy} IS NOT NULL)`,
    ),
    check("change_epoch_check", sql`${table.writerEpoch} > 0`),
    check(
      "change_editing_state_check",
      sql`${table.writerState} = ANY (ARRAY['unassigned'::text, 'agent-preparing'::text, 'agent'::text, 'handoff'::text, 'human'::text])`,
    ),
    check(
      "change_session_presence_check",
      sql`((${table.sessionState} IS NULL) AND (${table.sessionRuntimeAttemptId} IS NULL) AND (${table.opencodeSessionId} IS NULL) AND (${table.sessionCreatedBy} IS NULL) AND (${table.sessionUpdatedAt} IS NULL) AND (${table.sessionActiveTurnId} IS NULL) AND (NOT ${table.sessionStopPending})) OR ((${table.sessionState} IS NOT NULL) AND (${table.sessionRuntimeAttemptId} IS NOT NULL) AND (${table.sessionCreatedBy} IS NOT NULL) AND (${table.sessionUpdatedAt} IS NOT NULL))`,
    ),
    check(
      "change_session_starting_check",
      sql`(${table.sessionState} IS DISTINCT FROM 'starting'::change_agent_state) OR (${table.opencodeSessionId} IS NULL) OR (length(${table.opencodeSessionId}) > 0)`,
    ),
    check(
      "change_session_opencode_session_id_check",
      sql`length(COALESCE(${table.opencodeSessionId}, ''::text)) <= 200`,
    ),
    check(
      "change_session_stop_pending_state",
      sql`(NOT ${table.sessionStopPending}) OR ((${table.sessionState} IS NOT NULL) AND (${table.sessionState} = 'stopped'::change_agent_state))`,
    ),
    check("change_meta_object_check", sql`jsonb_typeof(${table.meta}) = 'object'::text`),
  ],
);

export const deliveryApproval = kabiroSchema.table(
  "delivery_approval",
  {
    id: uuid("id").primaryKey().notNull(),
    changeId: uuid("change_id").notNull(),
    verificationId: uuid("verification_id").notNull(),
    commitSha: text("commit_sha").notNull(),
    approvedBy: uuid("approved_by").notNull(),
    approvedAt: timestamp("approved_at", { withTimezone: true }).defaultNow().notNull(),
    candidateReviewId: uuid("candidate_review_id"),
    monitoringIncidentId: uuid("monitoring_incident_id"),
    monitoringPolicyId: uuid("monitoring_policy_id"),
  },
  (table): PgTableExtraConfigValue[] => [
    index("delivery_approval_change_id_idx").using("btree", table.changeId.asc().nullsLast()),
    foreignKey({
      columns: [table.approvedBy],
      foreignColumns: [authUser.id],
      name: "delivery_approval_approved_by_fkey",
    }),
    foreignKey({
      columns: [table.candidateReviewId, table.changeId, table.verificationId, table.commitSha],
      foreignColumns: [
        candidateReview.id,
        candidateReview.changeId,
        candidateReview.verificationId,
        candidateReview.commitSha,
      ],
      name: "delivery_approval_candidate_review_identity",
    }),
    foreignKey({
      columns: [table.changeId],
      foreignColumns: [change.id],
      name: "delivery_approval_change_id_fkey",
    }),
    foreignKey({
      columns: [table.monitoringIncidentId],
      foreignColumns: [monitoringIncident.id],
      name: "delivery_approval_monitoring_incident_id_fkey",
    }),
    foreignKey({
      columns: [table.verificationId, table.changeId, table.commitSha],
      foreignColumns: [verification.id, verification.changeId, verification.commitSha],
      name: "delivery_approval_verification_id_change_id_commit_sha_fkey",
    }),
    unique("delivery_approval_exact_basis_key")
      .on(table.verificationId, table.candidateReviewId, table.approvedBy, table.monitoringPolicyId)
      .nullsNotDistinct(),
    check(
      "delivery_approval_commit_sha_check",
      sql`${table.commitSha} ~ '^[0-9a-f]{40}$|^[0-9a-f]{64}$'::text`,
    ),
    check(
      "delivery_monitoring_basis",
      sql`(${table.monitoringIncidentId} IS NULL) = (${table.monitoringPolicyId} IS NULL)`,
    ),
  ],
);

export type ChangeCommitOperationMeta = {
  branchName?: string | null;
  expectedParentSha?: string | null;
  integrationBaseSha?: string | null;
  isMerge?: boolean;
  observedRemoteSha?: string | null;
  commitMessage?: string | null;
  lastError?: string | null;
  updatedAt?: string | null;
};

export const changeCommitOperation = kabiroSchema.table(
  "change_commit_operation",
  {
    id: uuid("id").primaryKey().notNull(),
    changeId: uuid("change_id").notNull(),
    runtimeAttemptId: uuid("runtime_attempt_id").notNull(),
    sequence: integer("sequence").notNull(),
    commitSha: text("commit_sha"),
    idempotencyKey: text("idempotency_key").notNull(),
    state: changeCommitState("state").notNull(),
    createdBy: uuid("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    source: changeCommitSource("source").default("agent").notNull(),
    meta: jsonb("meta").$type<ChangeCommitOperationMeta>().default({}).notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    uniqueIndex("change_commit_one_active_uidx")
      .using("btree", table.changeId.asc().nullsLast())
      .where(
        sql`(${table.state} <> ALL (ARRAY['succeeded'::change_commit_state, 'failed'::change_commit_state]))`,
      ),
    foreignKey({
      columns: [table.changeId],
      foreignColumns: [change.id],
      name: "change_commit_operation_change_id_fkey",
    }),
    foreignKey({
      columns: [table.createdBy],
      foreignColumns: [authUser.id],
      name: "change_commit_operation_created_by_fkey",
    }),
    foreignKey({
      columns: [table.runtimeAttemptId, table.changeId],
      foreignColumns: [runtimeAttempt.id, runtimeAttempt.changeId],
      name: "change_commit_operation_runtime_change_fk",
    }),
    unique("change_commit_operation_change_id_sequence_key").on(table.changeId, table.sequence),
    unique("change_commit_operation_idempotency_key_key").on(table.idempotencyKey),
    check(
      "change_commit_operation_check",
      sql`(${table.state} = ANY (ARRAY['succeeded'::change_commit_state, 'failed'::change_commit_state])) = (${table.completedAt} IS NOT NULL)`,
    ),
    check(
      "change_commit_operation_commit_presence_check",
      sql`(${table.state} <> ALL (ARRAY['committed'::change_commit_state, 'push-intended'::change_commit_state, 'succeeded'::change_commit_state])) OR (${table.commitSha} IS NOT NULL)`,
    ),
    check(
      "change_commit_operation_commit_sha_check",
      sql`(${table.commitSha} IS NULL) OR (${table.commitSha} ~ '^[0-9a-f]{40}$|^[0-9a-f]{64}$'::text)`,
    ),
    check("change_commit_operation_sequence_check", sql`${table.sequence} > 0`),
    check(
      "change_commit_operation_source_check",
      sql`((${table.source})::text = ANY (ARRAY['agent'::text, 'integration'::text, 'workspace'::text])) AND (${table.runtimeAttemptId} IS NOT NULL)`,
    ),
    check(
      "change_commit_operation_meta_object_check",
      sql`jsonb_typeof(${table.meta}) = 'object'::text`,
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
    state: verificationState("state").default("pending").notNull(),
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
        sql`(${table.state} = ANY (ARRAY['pending'::verification_state, 'runner-starting'::verification_state, 'running'::verification_state]))`,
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
      "verification_check",
      sql`(${table.state} = ANY (ARRAY['succeeded'::verification_state, 'failed'::verification_state, 'cancelled'::verification_state])) = (${table.completedAt} IS NOT NULL)`,
    ),
    check(
      "verification_check1",
      sql`(${table.state} <> ALL (ARRAY['runner-starting'::verification_state, 'running'::verification_state, 'succeeded'::verification_state, 'failed'::verification_state])) OR (${table.actionRunId} IS NOT NULL)`,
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

export const stagingPromotion = kabiroSchema.table(
  "staging_promotion",
  {
    id: uuid("id").primaryKey().notNull(),
    changeId: uuid("change_id").notNull(),
    projectId: uuid("project_id").notNull(),
    ordinal: integer("ordinal").default(1).notNull(),
    commitSha: text("commit_sha").notNull(),
    previousRuntimeAttemptId: uuid("previous_runtime_attempt_id"),
    replacementRuntimeAttemptId: uuid("replacement_runtime_attempt_id"),
    supersedesId: uuid("supersedes_id"),
    retryCommandId: uuid("retry_command_id"),
    state: text("state").notNull(),
    lastError: text("last_error"),
    activeKey: text("active_key"),
    idempotencyKey: text("idempotency_key"),
    createdBy: uuid("created_by"),
    requestedAt: timestamp("requested_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (table): PgTableExtraConfigValue[] => [
    index("staging_promotion_change_ordinal_idx").using(
      "btree",
      table.changeId.asc().nullsLast(),
      table.ordinal.desc().nullsFirst(),
    ),
    index("staging_promotion_project_idx").using("btree", table.projectId.asc().nullsLast()),
    foreignKey({
      columns: [table.changeId],
      foreignColumns: [change.id],
      name: "staging_promotion_change_id_fkey",
    }),
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [project.id],
      name: "staging_promotion_project_id_fkey",
    }),
    foreignKey({
      columns: [table.createdBy],
      foreignColumns: [authUser.id],
      name: "staging_promotion_created_by_fkey",
    }),
    unique("staging_promotion_change_ordinal_key").on(table.changeId, table.ordinal),
    unique("staging_promotion_active_key_key").on(table.activeKey),
    unique("staging_promotion_idempotency_key_key").on(table.idempotencyKey),
    check("staging_promotion_ordinal_check", sql`${table.ordinal} >= 1`),
  ],
);
