import { sql } from "drizzle-orm";
import {
  index,
  integer,
  jsonb,
  type PgTableExtraConfigValue,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import { authUser } from "./auth";
import { kabiroSchema } from "./namespaces";
import { ticket } from "./tickets";
import { workspace } from "./workspace";

export const reviewMedia = kabiroSchema.table(
  "review_media",
  {
    id: uuid("id").primaryKey().notNull(),
    ticketId: uuid("ticket_id")
      .notNull()
      .references(() => ticket.id, { onDelete: "cascade" }),
    reviewId: uuid("review_id"),
    createdBy: uuid("created_by").references(() => authUser.id),
    commitSha: text("commit_sha").notNull(),
    workspaceId: uuid("workspace_id").references(() => workspace.id, { onDelete: "set null" }),
    sourceContext: jsonb("source_context"),
    byteLength: integer("byte_length"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .default(sql`clock_timestamp()`)
      .notNull(),
  },
  (t): PgTableExtraConfigValue[] => [
    index("review_media_created_at_idx").on(t.createdAt),
    index("review_media_ticket_fk_idx").on(t.ticketId),
    index("review_media_workspace_idx").on(t.workspaceId).where(sql`${t.workspaceId} IS NOT NULL`),
    index("review_media_evidence_idx")
      .on(t.ticketId, t.commitSha, t.createdAt, t.id)
      .where(sql`${t.reviewId} IS NOT NULL`),
  ],
);

export const reviewFeedback = kabiroSchema.table(
  "review_feedback",
  {
    id: uuid("id").primaryKey().notNull(),
    ticketId: uuid("ticket_id")
      .notNull()
      .references(() => ticket.id, { onDelete: "cascade" }),
    authorId: uuid("author_id")
      .notNull()
      .references(() => authUser.id),
    state: text("state").$type<"open" | "resolved">().default("open").notNull(),
    commitSha: text("commit_sha").notNull(),
    annotation: jsonb("annotation"),
    mediaId: uuid("media_id").references(() => reviewMedia.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t): PgTableExtraConfigValue[] => [
    index("review_feedback_ticket_idx").on(t.ticketId, t.createdAt),
    index("review_feedback_open_ticket_idx")
      .on(t.ticketId)
      .where(sql`${t.state} <> 'resolved'::text`),
    index("review_feedback_media_idx").on(t.mediaId).where(sql`${t.mediaId} IS NOT NULL`),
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
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t): PgTableExtraConfigValue[] => [
    index("review_feedback_message_thread_idx").on(t.feedbackId, t.createdAt, t.id),
  ],
);
