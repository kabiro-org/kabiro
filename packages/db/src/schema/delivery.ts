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
import { kabiroSchema } from "./namespaces";
import { project } from "./projects";
import { runtimeAttempt } from "./runtime";
import { ticket } from "./tickets";

export type ChangeAgentState =
  | "starting"
  | "working"
  | "waiting"
  | "stopped"
  | "failed"
  | "committed";

type ChangeState =
  | "starting"
  | "active"
  | "cancelling"
  | "cancelled"
  | "failed"
  | "delivering"
  | "delivered";

type VerificationState =
  | "pending"
  | "runner-starting"
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled";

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
  supersedesId: string | null;
  retryCommandId: string | null;
  state: "pending" | "starting" | "succeeded" | "failed";
  lastError: string | null;
  activeKey: string | null;
  idempotencyKey: string | null;
  createdBy: string | null;
  requestedAt: string;
  updatedAt: string;
  completedAt: string | null;
};

type ChangeMeta = {
  deliveryWaitingSha?: string | null;
  committedAt?: string | null;
  commitSource?: "agent" | "workspace" | "integration" | null;
  integrationConflictBaseSha?: string | null;
  pullRequest?: {
    number: number;
    url: string;
    state: "succeeded";
  } | null;
  merge?: {
    id: string;
    approvalId: string;
    commitSha: string;
    baseSha: string;
    pullRequestNumber: number;
    mergeSha: string | null;
    state: "pending" | "succeeded" | "failed";
  } | null;
  submission?: {
    id: string;
    workspaceId: string;
    actorId: string;
    attemptId: string;
    expectedHead: string;
    remoteHead: string;
    message: string;
    repositoryUrl: string;
    state: "succeeded" | "failed";
    commitSha: string | null;
    error: string | null;
    createdAt: string;
    updatedAt: string;
    completedAt: string | null;
  } | null;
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
    approvedRequirementRevisionId: uuid("approved_requirement_revision_id").notNull(),
    branchName: text("branch_name").notNull(),
    baseSha: text("base_sha").notNull(),
    headSha: text("head_sha"),
    integrationBaseSha: text("integration_base_sha"),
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
    deliveryApproval: jsonb("delivery_approval").$type<DeliveryApprovalRecord | null>(),
    stagingPromotion: jsonb("staging_promotion").$type<StagingPromotionRecord | null>(),
  },
  (table): PgTableExtraConfigValue[] => [
    index("change_project_created_idx").on(table.projectId, table.createdAt),
    index("change_project_state_idx").on(table.projectId, table.state),
    index("change_ticket_id_idx").using("btree", table.ticketId.asc().nullsLast()),
    index("change_stop_pending_idx")
      .on(table.sessionRuntimeAttemptId)
      .where(sql`${table.sessionStopPending} = true`),
    index("change_reconcilable_idx")
      .on(table.createdAt, table.id)
      .where(
        sql`${table.headSha} IS NOT NULL AND ${table.state} NOT IN ('delivered'::text, 'cancelled'::text)`,
      ),
    uniqueIndex("change_one_active_per_ticket")
      .using("btree", table.ticketId.asc().nullsLast())
      .where(
        sql`(${table.state} = ANY (ARRAY['starting'::text, 'active'::text, 'cancelling'::text]))`,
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
      columns: [table.approvedRequirementRevisionId, table.ticketId],
      foreignColumns: [ticket.approvedRequirementRevisionId, ticket.id],
      name: "change_approved_requirement_revision_id_ticket_id_fkey",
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
    unique("change_approved_requirement_revision_id_key").on(table.approvedRequirementRevisionId),
    unique("change_runtime_attempt_id_key").on(table.runtimeAttemptId),
    check(
      "change_branch_name_check",
      sql`${table.branchName} ~ '^kabiro/change-[0-9a-f]{12}$'::text`,
    ),
    check("change_meta_object_check", sql`jsonb_typeof(${table.meta}) = 'object'::text`),
  ],
);

type VerificationMeta = {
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
    check("verification_meta_object_check", sql`jsonb_typeof(${table.meta}) = 'object'::text`),
  ],
);
