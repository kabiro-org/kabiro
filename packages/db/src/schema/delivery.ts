import { sql } from "drizzle-orm";
import {
  bigint,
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
import { kabiroSchema } from "./namespaces";
import { ticket } from "./tickets";

export type VerificationState =
  "pending" | "runner-starting" | "running" | "succeeded" | "failed" | "cancelled";

export const verification = kabiroSchema.table(
  "verification",
  {
    id: uuid("id").primaryKey().notNull(),
    ticketId: uuid("ticket_id")
      .notNull()
      .references(() => ticket.id),
    commitSha: text("commit_sha").notNull(),
    prNumber: bigint("pr_number", { mode: "number" }).notNull(),
    actionRunId: bigint("action_run_id", { mode: "number" }),
    actionRunUrl: text("action_run_url"),
    state: text("state").$type<VerificationState>().default("pending").notNull(),
    summary: text("summary"),
    diagnosis: jsonb("diagnosis").$type<Record<string, unknown> | null>(),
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
    repairPromptedAt: timestamp("repair_prompted_at", { withTimezone: true }),
    reviewRepairPromptedAt: timestamp("review_repair_prompted_at", { withTimezone: true }),
  },
  (t): PgTableExtraConfigValue[] => [
    index("verification_active_runner_idx").on(t.ticketId).where(sql`${t.runnerId} IS NOT NULL`),
    uniqueIndex("verification_one_active_per_ticket")
      .on(t.ticketId)
      .where(
        sql`${t.state} = ANY (ARRAY['pending'::text, 'runner-starting'::text, 'running'::text])`,
      ),
    unique("verification_ticket_commit_sha_key").on(t.ticketId, t.commitSha),
    unique("verification_review_id_key").on(t.reviewId),
  ],
);
