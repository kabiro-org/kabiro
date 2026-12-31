import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  index,
  jsonb,
  type PgTableExtraConfigValue,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import type { BlastRadius } from "#domain/review";
import { authUser } from "./auth";
import { kabiroSchema } from "./namespaces";
import { ticket } from "./tickets";

export const verification = kabiroSchema.table(
  "verification",
  {
    id: uuid("id").primaryKey().notNull(),
    ticketId: uuid("ticket_id")
      .notNull()
      .references(() => ticket.id, { onDelete: "cascade" }),
    commitSha: text("commit_sha").notNull(),
    actionRunId: bigint("action_run_id", { mode: "number" }),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    executionError: text("execution_error"),
    runnerId: bigint("runner_id", { mode: "number" }),
    runnerUuid: uuid("runner_uuid"),
    runnerToken: text("runner_token"),
    runnerJobHandle: text("runner_job_handle"),
    reviewId: uuid("review_id"),
    reviewState: text("review_state").$type<
      "pending" | "running" | "passed" | "changes-requested" | "incomplete"
    >(),
    reviewResult: jsonb("review_result"),
    reviewScenarios: jsonb("review_scenarios")
      .$type<Array<Record<string, unknown>>>()
      .default([])
      .notNull(),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => authUser.id),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    changedFiles: jsonb("changed_files").$type<string[] | null>(),
    blastRadius: text("blast_radius").$type<BlastRadius | null>(),
    repairPromptedAt: timestamp("repair_prompted_at", { withTimezone: true }),
    reviewRepairPromptedAt: timestamp("review_repair_prompted_at", { withTimezone: true }),
    hadRetry: boolean("had_retry").default(false).notNull(),
  },
  (t): PgTableExtraConfigValue[] => [
    index("verification_ticket_created_idx").on(t.ticketId, t.createdAt),
    index("verification_active_runner_idx").on(t.ticketId).where(sql`${t.runnerId} IS NOT NULL`),
    index("verification_review_running_idx")
      .on(t.ticketId)
      .where(sql`${t.reviewState} = 'running'::text`),
    unique("verification_ticket_commit_sha_key").on(t.ticketId, t.commitSha),
    unique("verification_review_id_key").on(t.reviewId),
  ],
);
