import { sql } from "drizzle-orm";
import {
  foreignKey,
  index,
  integer,
  jsonb,
  type PgTableExtraConfigValue,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { authUser } from "./auth";
import { agentTurn } from "./coding";
import { change, verification } from "./delivery";
import { kabiroSchema } from "./namespaces";
import { runtimeAttempt } from "./runtime";

export const candidateReview = kabiroSchema.table(
  "candidate_review",
  {
    id: uuid("id").primaryKey().notNull(),
    verificationId: uuid("verification_id")
      .notNull()
      .references(() => verification.id),
    ordinal: integer("ordinal").default(1).notNull(),
    supersedesId: uuid("supersedes_id"),
    focusReviewId: uuid("focus_review_id"),
    changeId: uuid("change_id")
      .notNull()
      .references(() => change.id),
    commitSha: text("commit_sha").notNull(),
    baseSha: text("base_sha").notNull(),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => authUser.id),
    turnId: uuid("turn_id").references(() => agentTurn.id),
    state: text("state")
      .$type<"pending" | "running" | "passed" | "changes-requested" | "incomplete">()
      .default("pending")
      .notNull(),
    result: jsonb("result"),
    evidence: jsonb("evidence").default([]).notNull(),
    scenarios: jsonb("scenarios").$type<Array<Record<string, unknown>>>().default([]).notNull(),
    repairCommandId: uuid("repair_command_id").defaultRandom().notNull(),
    repairPromptedAt: timestamp("repair_prompted_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (t): PgTableExtraConfigValue[] => [
    index("candidate_review_change_idx").on(t.changeId),
    foreignKey({
      columns: [t.focusReviewId],
      foreignColumns: [candidateReview.id],
      name: "candidate_review_focus_fkey",
    }),
    foreignKey({
      columns: [t.supersedesId],
      foreignColumns: [candidateReview.id],
      name: "candidate_review_supersedes_id_fkey",
    }),
    unique("candidate_review_verification_id_ordinal_key").on(t.verificationId, t.ordinal),
    unique("candidate_review_supersedes_id_key").on(t.supersedesId),
    unique("candidate_review_turn_id_key").on(t.turnId),
    unique("candidate_review_repair_command_id_key").on(t.repairCommandId),
  ],
);

export const reviewMedia = kabiroSchema.table(
  "review_media",
  {
    id: uuid("id").primaryKey().notNull(),
    changeId: uuid("change_id")
      .notNull()
      .references(() => change.id),
    reviewId: uuid("review_id").references(() => candidateReview.id),
    browserSessionId: uuid("browser_session_id"),
    createdBy: uuid("created_by").references(() => authUser.id),
    kind: text("kind").$type<"recording" | "still">().notNull(),
    commitSha: text("commit_sha").notNull(),
    runtimeAttemptId: uuid("runtime_attempt_id").references(() => runtimeAttempt.id),
    sourceContext: jsonb("source_context"),
    state: text("state")
      .$type<"intended" | "recording" | "complete" | "unavailable" | "deleted">()
      .notNull(),
    byteLength: integer("byte_length"),
    sha256: text("sha256"),
    durationMs: integer("duration_ms"),
    reason: text("reason"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .default(sql`clock_timestamp()`)
      .notNull(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    objectDeletedAt: timestamp("object_deleted_at", { withTimezone: true }),
  },
  (t): PgTableExtraConfigValue[] => [
    index("review_media_retention").on(t.changeId, t.kind, t.state),
    index("review_media_sweep_idx")
      .on(t.state, t.kind, t.createdAt)
      .where(sql`${t.objectDeletedAt} IS NULL`),
    unique("review_media_browser_session_id_kind_key").on(t.browserSessionId, t.kind),
  ],
);

export const reviewFeedback = kabiroSchema.table(
  "review_feedback",
  {
    id: uuid("id").primaryKey().notNull(),
    changeId: uuid("change_id")
      .notNull()
      .references(() => change.id),
    authorId: uuid("author_id")
      .notNull()
      .references(() => authUser.id),
    kind: text("kind").$type<"comment" | "thread">().notNull(),
    state: text("state").$type<"open" | "implemented" | "resolved">().default("open").notNull(),
    version: integer("version").default(1).notNull(),
    commitSha: text("commit_sha").notNull(),
    annotation: jsonb("annotation"),
    mentionedUserIds: uuid("mentioned_user_ids").array().default(sql`'{}'::uuid[]`).notNull(),
    mediaId: uuid("media_id").references(() => reviewMedia.id),
    resolvedBy: uuid("resolved_by").references(() => authUser.id),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t): PgTableExtraConfigValue[] => [
    index("review_feedback_change_idx").on(t.changeId, t.createdAt),
    index("review_feedback_mentioned_user_ids_idx").using("gin", t.mentionedUserIds),
  ],
);

export const reviewFeedbackMessage = kabiroSchema.table(
  "review_feedback_message",
  {
    id: uuid("id").primaryKey().notNull(),
    feedbackId: uuid("feedback_id")
      .notNull()
      .references(() => reviewFeedback.id, { onDelete: "cascade" }),
    authorId: uuid("author_id")
      .notNull()
      .references(() => authUser.id),
    body: text("body").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .default(sql`clock_timestamp()`)
      .notNull(),
  },
  (t): PgTableExtraConfigValue[] => [
    index("review_feedback_message_feedback_idx").on(t.feedbackId, t.createdAt, t.id),
  ],
);
