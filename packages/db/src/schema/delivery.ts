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
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { authUser } from "./auth";
import { agentTurn } from "./coding";
import { kabiroSchema } from "./namespaces";
import { project } from "./projects";
import { runtimeAttempt } from "./runtime";
import { ticket, ticketRevision } from "./tickets";

type ChangeAgentState = "starting" | "working" | "waiting" | "stopped" | "failed" | "committed";

type ChangeState =
  "starting" | "active" | "cancelling" | "cancelled" | "failed" | "delivering" | "delivered";

type VerificationState =
  "pending" | "runner-starting" | "running" | "succeeded" | "failed" | "cancelled";

export type DeliveryApprovalRecord = {
  id: string;
  verificationId: string;
  commitSha: string;
  approvedBy: string;
  approvedAt: string;
  candidateReviewId: string | null;
};

export type StagingPromotionRecord = {
  id: string;
  ordinal: number;
  commitSha: string;
  previousRuntimeAttemptId: string | null;
  replacementRuntimeAttemptId: string | null;
  state: "pending" | "starting" | "succeeded" | "failed";
  lastError: string | null;
  createdBy: string | null;
  requestedAt: string;
  updatedAt: string;
  completedAt: string | null;
};

export const change = kabiroSchema.table(
  "change",
  {
    id: uuid("id").primaryKey().notNull(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => project.id),
    ticketId: uuid("ticket_id")
      .notNull()
      .references(() => ticket.id),
    approvedRequirementRevisionId: uuid("approved_requirement_revision_id")
      .notNull()
      .references(() => ticketRevision.id),
    branchName: text("branch_name").notNull(),
    baseSha: text("base_sha").notNull(),
    headSha: text("head_sha"),
    submittedCommitSha: text("submitted_commit_sha"),
    integrationBaseSha: text("integration_base_sha"),
    integrationConflictBaseSha: text("integration_conflict_base_sha"),
    commitSource: text("commit_source").$type<"agent" | "workspace" | "integration">(),
    committedAt: timestamp("committed_at", { withTimezone: true }),
    state: text("state").$type<ChangeState>().notNull(),
    version: bigint("version", { mode: "number" }).default(1).notNull(),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => authUser.id),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    cancelRequestedAt: timestamp("cancel_requested_at", { withTimezone: true }),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    failure: text("failure"),
    runtimeAttemptId: uuid("runtime_attempt_id"),
    sessionRuntimeAttemptId: uuid("session_runtime_attempt_id"),
    opencodeSessionId: text("opencode_session_id"),
    sessionState: text("session_state").$type<ChangeAgentState>(),
    sessionUpdatedAt: timestamp("session_updated_at", { withTimezone: true }),
    sessionActiveTurnId: uuid("session_active_turn_id"),
    sessionLastError: text("session_last_error"),
    pullRequestNumber: bigint("pull_request_number", { mode: "number" }),
    pullRequestUrl: text("pull_request_url"),
    mergeId: uuid("merge_id"),
    mergeSha: text("merge_sha"),
    mergeState: text("merge_state").$type<"pending" | "succeeded" | "failed">(),
    submissionId: uuid("submission_id"),
    submissionWorkspaceId: uuid("submission_workspace_id"),
    submissionActorId: uuid("submission_actor_id"),
    submissionAttemptId: uuid("submission_attempt_id"),
    submissionState: text("submission_state").$type<"succeeded" | "failed">(),
    submissionCommitSha: text("submission_commit_sha"),
    submissionCreatedAt: timestamp("submission_created_at", { withTimezone: true }),
    deliveryApproval: jsonb("delivery_approval").$type<DeliveryApprovalRecord | null>(),
    stagingPromotion: jsonb("staging_promotion").$type<StagingPromotionRecord | null>(),
  },
  (t): PgTableExtraConfigValue[] => [
    index("change_project_created_idx").on(t.projectId, t.createdAt),
    index("change_project_state_idx").on(t.projectId, t.state),
    index("change_ticket_id_idx").on(t.ticketId),
    index("change_project_pr_idx")
      .on(t.projectId, t.pullRequestNumber)
      .where(sql`${t.pullRequestNumber} IS NOT NULL`),
    uniqueIndex("change_submission_id_uidx")
      .on(t.submissionId)
      .where(sql`${t.submissionId} IS NOT NULL`),
    index("change_reconcilable_idx")
      .on(t.createdAt, t.id)
      .where(
        sql`${t.headSha} IS NOT NULL AND ${t.state} NOT IN ('delivered'::text, 'cancelled'::text)`,
      ),
    index("change_staging_promotion_active_idx")
      .on(t.state)
      .where(
        sql`${t.stagingPromotion} IS NOT NULL AND (${t.stagingPromotion}->>'completedAt') IS NULL`,
      ),
    uniqueIndex("change_one_active_per_ticket")
      .on(t.ticketId)
      .where(sql`${t.state} = ANY (ARRAY['starting'::text, 'active'::text, 'cancelling'::text])`),
    uniqueIndex("change_opencode_session_uidx")
      .on(t.opencodeSessionId)
      .where(sql`${t.opencodeSessionId} IS NOT NULL`),
    foreignKey({
      columns: [t.runtimeAttemptId],
      foreignColumns: [runtimeAttempt.id],
      name: "change_runtime_attempt_id_fkey",
    }),
    foreignKey({
      columns: [t.sessionRuntimeAttemptId],
      foreignColumns: [runtimeAttempt.id],
      name: "change_session_runtime_attempt_id_fkey",
    }),
    foreignKey({
      columns: [t.sessionActiveTurnId],
      foreignColumns: [agentTurn.id],
      name: "change_session_active_turn_id_fkey",
    }),
    unique("change_project_id_branch_name_key").on(t.projectId, t.branchName),
    unique("change_approved_requirement_revision_id_key").on(t.approvedRequirementRevisionId),
    unique("change_runtime_attempt_id_key").on(t.runtimeAttemptId),
    check("change_branch_name_check", sql`${t.branchName} ~ '^kabiro/change-[0-9a-f]{12}$'::text`),
  ],
);

export const verification = kabiroSchema.table(
  "verification",
  {
    id: uuid("id").primaryKey().notNull(),
    changeId: uuid("change_id")
      .notNull()
      .references(() => change.id),
    commitSha: text("commit_sha").notNull(),
    pullRequestNumber: bigint("pull_request_number", { mode: "number" }).notNull(),
    actionRunId: bigint("action_run_id", { mode: "number" }),
    actionRunUrl: text("action_run_url"),
    runtimeAttemptId: uuid("runtime_attempt_id"),
    state: text("state").$type<VerificationState>().default("pending").notNull(),
    summary: text("summary"),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => authUser.id),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    runnerId: bigint("runner_id", { mode: "number" }),
    runnerUuid: text("runner_uuid"),
    runnerToken: text("runner_token"),
    runnerJobHandle: text("runner_job_handle"),
    repairPromptedAt: timestamp("repair_prompted_at", { withTimezone: true }),
    diagnosis: jsonb("diagnosis").$type<Record<string, unknown> | null>(),
    reviewId: uuid("review_id"),
    reviewBaseSha: text("review_base_sha"),
    reviewCreatedBy: uuid("review_created_by").references(() => authUser.id),
    reviewTurnId: uuid("review_turn_id").references(() => agentTurn.id),
    reviewState: text("review_state").$type<
      "pending" | "running" | "passed" | "changes-requested" | "incomplete"
    >(),
    reviewResult: jsonb("review_result"),
    reviewScenarios: jsonb("review_scenarios")
      .$type<Array<Record<string, unknown>>>()
      .default([])
      .notNull(),
    reviewRepairCommandId: uuid("review_repair_command_id"),
    reviewRepairPromptedAt: timestamp("review_repair_prompted_at", { withTimezone: true }),
    reviewCompletedAt: timestamp("review_completed_at", { withTimezone: true }),
    reviewFocusId: uuid("review_focus_id"),
    reviewRetryCount: integer("review_retry_count").default(0).notNull(),
  },
  (t): PgTableExtraConfigValue[] => [
    index("verification_active_runner_idx").on(t.changeId).where(sql`${t.runnerId} IS NOT NULL`),
    uniqueIndex("verification_one_active_per_change")
      .on(t.changeId)
      .where(
        sql`${t.state} = ANY (ARRAY['pending'::text, 'runner-starting'::text, 'running'::text])`,
      ),
    foreignKey({
      columns: [t.runtimeAttemptId],
      foreignColumns: [runtimeAttempt.id],
      name: "verification_runtime_attempt_id_fkey",
    }),
    unique("verification_change_id_commit_sha_key").on(t.changeId, t.commitSha),
    unique("verification_runtime_attempt_id_key").on(t.runtimeAttemptId),
    unique("verification_review_id_key").on(t.reviewId),
    unique("verification_review_turn_id_key").on(t.reviewTurnId),
  ],
);
