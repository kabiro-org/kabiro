import { sql } from "drizzle-orm";
import {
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
import { change } from "./delivery";
import { kabiroSchema } from "./namespaces";
import { runtimeAttempt } from "./runtime";

export const reviewMedia = kabiroSchema.table(
  "review_media",
  {
    id: uuid("id").primaryKey().notNull(),
    changeId: uuid("change_id")
      .notNull()
      .references(() => change.id),
    reviewId: uuid("review_id"),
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

export type ReviewFeedbackMessageRecord = {
  id: string;
  authorId: string;
  author: string;
  body: string;
  createdAt: string;
};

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
    mediaId: uuid("media_id").references(() => reviewMedia.id),
    messages: jsonb("messages").$type<ReviewFeedbackMessageRecord[]>().default([]).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t): PgTableExtraConfigValue[] => [
    index("review_feedback_change_idx").on(t.changeId, t.createdAt),
  ],
);
