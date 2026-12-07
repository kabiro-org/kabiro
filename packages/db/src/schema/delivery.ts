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
import { changeCommitSource, changeCommitState, changeState, verificationState } from "./enums";
import { monitoringIncident, monitoringPolicy } from "./monitoring";
import { kabiroSchema } from "./namespaces";
import { project } from "./projects";
import { candidateReview } from "./review";
import { runtimeAttempt } from "./runtime";
import { requirementApproval, ticket } from "./tickets";

export const deliveryPolicy = kabiroSchema.table(
  "delivery_policy",
  {
    id: uuid("id").primaryKey().notNull(),
    projectId: uuid("project_id").notNull(),
    version: integer("version").notNull(),
    active: boolean("active").default(true).notNull(),
    delegatedBy: uuid("delegated_by").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().default({}).notNull(),
    createdBy: uuid("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (table): PgTableExtraConfigValue[] => [
    uniqueIndex("delivery_policy_one_active_per_project")
      .using("btree", table.projectId.asc().nullsLast())
      .where(sql`${table.active}`),
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [project.id],
      name: "delivery_policy_project_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.delegatedBy],
      foreignColumns: [authUser.id],
      name: "delivery_policy_delegated_by_fkey",
    }),
    foreignKey({
      columns: [table.createdBy],
      foreignColumns: [authUser.id],
      name: "delivery_policy_created_by_fkey",
    }),
    check("delivery_policy_payload_check", sql`jsonb_typeof(${table.payload}) = 'object'::text`),
  ],
);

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
    deliveryWaitingSha: text("delivery_waiting_sha"),
    deliveryWaitingPolicyId: uuid("delivery_waiting_policy_id"),
  },
  (table): PgTableExtraConfigValue[] => [
    index("change_ticket_id_idx").using("btree", table.ticketId.asc().nullsLast()),
    uniqueIndex("change_one_active_per_ticket")
      .using("btree", table.ticketId.asc().nullsLast())
      .where(
        sql`(${table.state} = ANY (ARRAY['branch-pending'::change_state, 'starting'::change_state, 'active'::change_state, 'cancelling'::change_state]))`,
      ),
    foreignKey({
      columns: [table.createdBy],
      foreignColumns: [authUser.id],
      name: "change_created_by_fkey",
    }),
    foreignKey({
      columns: [table.deliveryWaitingPolicyId],
      foreignColumns: [deliveryPolicy.id],
      name: "change_delivery_waiting_policy_fk",
    }),
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [project.id],
      name: "change_project_id_fkey",
    }),
    foreignKey({
      columns: [table.requirementApprovalId, table.ticketId],
      foreignColumns: [requirementApproval.id, requirementApproval.ticketId],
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
    deliveryPolicyId: uuid("delivery_policy_id"),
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
      columns: [table.monitoringPolicyId],
      foreignColumns: [monitoringPolicy.id],
      name: "delivery_approval_monitoring_policy_id_fkey",
    }),
    foreignKey({
      columns: [table.verificationId, table.changeId, table.commitSha],
      foreignColumns: [verification.id, verification.changeId, verification.commitSha],
      name: "delivery_approval_verification_id_change_id_commit_sha_fkey",
    }),
    foreignKey({
      columns: [table.deliveryPolicyId],
      foreignColumns: [deliveryPolicy.id],
      name: "delivery_policy_basis_fk",
    }),
    unique("delivery_approval_exact_basis_key")
      .on(
        table.verificationId,
        table.candidateReviewId,
        table.approvedBy,
        table.monitoringPolicyId,
        table.deliveryPolicyId,
      )
      .nullsNotDistinct(),
    check(
      "delivery_approval_commit_sha_check",
      sql`${table.commitSha} ~ '^[0-9a-f]{40}$|^[0-9a-f]{64}$'::text`,
    ),
    check(
      "delivery_monitoring_basis",
      sql`(${table.monitoringIncidentId} IS NULL) = (${table.monitoringPolicyId} IS NULL)`,
    ),
    check(
      "delivery_one_delegation",
      sql`(${table.deliveryPolicyId} IS NULL) OR (${table.monitoringPolicyId} IS NULL)`,
    ),
  ],
);

export const changeCommitOperation = kabiroSchema.table(
  "change_commit_operation",
  {
    id: uuid("id").primaryKey().notNull(),
    changeId: uuid("change_id").notNull(),
    runtimeAttemptId: uuid("runtime_attempt_id").notNull(),
    sequence: integer("sequence").notNull(),
    branchName: text("branch_name").notNull(),
    expectedParentSha: text("expected_parent_sha").notNull(),
    integrationBaseSha: text("integration_base_sha"),
    isMerge: boolean("is_merge").default(false).notNull(),
    commitSha: text("commit_sha"),
    observedRemoteSha: text("observed_remote_sha"),
    commitMessage: text("commit_message").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    state: changeCommitState("state").notNull(),
    lastError: text("last_error"),
    createdBy: uuid("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    source: changeCommitSource("source").default("agent").notNull(),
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
      "change_commit_operation_expected_parent_sha_check",
      sql`${table.expectedParentSha} ~ '^[0-9a-f]{40}$|^[0-9a-f]{64}$'::text`,
    ),
    check(
      "change_commit_integration_base",
      sql`(${table.integrationBaseSha} IS NULL) OR (${table.integrationBaseSha} ~ '^[0-9a-f]{40}$|^[0-9a-f]{64}$'::text)`,
    ),
    check(
      "change_commit_is_merge",
      sql`(NOT ${table.isMerge}) OR ((${table.integrationBaseSha} IS NOT NULL) AND (${table.integrationBaseSha} <> ${table.expectedParentSha}))`,
    ),
    check(
      "change_commit_operation_check",
      sql`(${table.state} = ANY (ARRAY['succeeded'::change_commit_state, 'failed'::change_commit_state])) = (${table.completedAt} IS NOT NULL)`,
    ),
    check(
      "change_commit_operation_check2",
      sql`(${table.state} <> 'succeeded'::change_commit_state) OR (${table.observedRemoteSha} = ${table.commitSha})`,
    ),
    check(
      "change_commit_operation_commit_message_check",
      sql`(length(btrim(${table.commitMessage})) >= 1) AND (length(btrim(${table.commitMessage})) <= 240)`,
    ),
    check(
      "change_commit_operation_commit_presence_check",
      sql`(${table.state} <> ALL (ARRAY['committed'::change_commit_state, 'push-intended'::change_commit_state, 'succeeded'::change_commit_state])) OR (${table.commitSha} IS NOT NULL)`,
    ),
    check(
      "change_commit_operation_commit_sha_check",
      sql`(${table.commitSha} IS NULL) OR (${table.commitSha} ~ '^[0-9a-f]{40}$|^[0-9a-f]{64}$'::text)`,
    ),
    check(
      "change_commit_operation_observed_remote_sha_check",
      sql`(${table.observedRemoteSha} IS NULL) OR (${table.observedRemoteSha} ~ '^[0-9a-f]{40}$|^[0-9a-f]{64}$'::text)`,
    ),
    check("change_commit_operation_sequence_check", sql`${table.sequence} > 0`),
    check(
      "change_commit_operation_source_check",
      sql`((${table.source})::text = ANY (ARRAY['agent'::text, 'integration'::text, 'workspace'::text])) AND (${table.runtimeAttemptId} IS NOT NULL)`,
    ),
  ],
);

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
    runnerId: bigint("runner_id", { mode: "number" }),
    runnerUuid: uuid("runner_uuid"),
    runnerToken: text("runner_token"),
    state: verificationState("state").default("pending").notNull(),
    summary: text("summary"),
    diagnosis: jsonb("diagnosis"),
    repairPromptedAt: timestamp("repair_prompted_at", { withTimezone: true }),
    createdBy: uuid("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    runnerJobHandle: text("runner_job_handle"),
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
      "verification_check2",
      sql`(${table.runtimeAttemptId} IS NULL) OR (${table.runnerToken} IS NOT NULL)`,
    ),
    check(
      "verification_check3",
      sql`(${table.runnerJobHandle} IS NULL) OR ((${table.actionRunId} IS NOT NULL) AND (${table.runnerJobHandle} ~ '^[A-Za-z0-9_-]{1,200}$'::text))`,
    ),
    check(
      "verification_commit_sha_check",
      sql`${table.commitSha} ~ '^[0-9a-f]{40}$|^[0-9a-f]{64}$'::text`,
    ),
    check(
      "verification_diagnosis_check",
      sql`(${table.diagnosis} IS NULL) OR ((jsonb_typeof(${table.diagnosis}) = 'object'::text) AND (octet_length((${table.diagnosis})::text) <= 24000))`,
    ),
    check(
      "verification_summary_check",
      sql`(${table.summary} IS NULL) OR (length(${table.summary}) <= 2000)`,
    ),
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

export const projectDeliveryQueue = kabiroSchema.table(
  "project_delivery_queue",
  {
    projectId: uuid("project_id").primaryKey().notNull(),
    changeId: uuid("change_id"),
    state: text("state").$type<"idle" | "active">().default("idle").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [project.id],
      name: "project_delivery_queue_project_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.changeId],
      foreignColumns: [change.id],
      name: "project_delivery_queue_change_id_fkey",
    }).onDelete("set null"),
    unique("project_delivery_queue_change_id_key").on(table.changeId),
    check(
      "project_delivery_queue_state_check",
      sql`${table.state} = ANY (ARRAY['idle'::text, 'active'::text])`,
    ),
  ],
);

export const projectStagingPreview = kabiroSchema.table(
  "project_staging_preview",
  {
    projectId: uuid("project_id").primaryKey().notNull(),
    state: text("state").$type<"pending" | "attached">().default("pending").notNull(),
    revision: text("revision").notNull(),
    runtimeAttemptId: uuid("runtime_attempt_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    index("project_staging_preview_runtime_attempt_id_idx").using(
      "btree",
      table.runtimeAttemptId.asc().nullsLast(),
    ),
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [project.id],
      name: "project_staging_preview_project_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.runtimeAttemptId],
      foreignColumns: [runtimeAttempt.id],
      name: "project_staging_preview_runtime_attempt_id_fkey",
    }).onDelete("set null"),
    check(
      "project_staging_preview_state_check",
      sql`${table.state} = ANY (ARRAY['pending'::text, 'attached'::text])`,
    ),
  ],
);
