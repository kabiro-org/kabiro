import { sql } from "drizzle-orm";
import {
  bigint,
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
import type {
  ConversationMode,
  NonTicketConversationSpace,
  SourceCitation,
} from "#domain/conversation";
import { authUser } from "./auth";
import { kabiroSchema } from "./namespaces";
import { project } from "./projects";
import { ticket, ticketRevision } from "./tickets";

type ConversationActor = "user" | "project-agent" | "change-agent" | "system";
type ConversationEntryKind =
  "user-message" | "agent-message" | "question" | "answer" | "requirement";

export type ConversationContextRecord = {
  id: string;
  commandId: string;
  kind: "research" | "coding";
  mode: ConversationMode;
  ordinal: number;
  title: string;
  createdBy: string;
  createdAt: string;
  changeId: string | null;
  nativeSessionId: string | null;
  previousContextId: string | null;
  original: boolean;
  archivedSession: unknown;
  transcript: unknown;
};

export const ticketConversation = kabiroSchema.table(
  "ticket_conversation",
  {
    id: uuid("id").primaryKey().notNull(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => project.id, { onDelete: "cascade" }),
    ticketId: uuid("ticket_id").references(() => ticket.id, { onDelete: "restrict" }),
    space: text("space").$type<NonTicketConversationSpace>().default("project").notNull(),
    mode: text("mode").$type<ConversationMode>().default("plan").notNull(),
    version: bigint("version", { mode: "number" }).default(1).notNull(),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => authUser.id),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    activeCodingContextId: uuid("active_coding_context_id"),
    contexts: jsonb("contexts").$type<ConversationContextRecord[]>().default([]).notNull(),
  },
  (t): PgTableExtraConfigValue[] => [
    index("ticket_conversation_project_ticket_idx")
      .on(t.projectId)
      .where(sql`${t.ticketId} IS NOT NULL`),
    uniqueIndex("ticket_conversation_project_draft_uidx")
      .on(t.projectId, t.createdBy, t.space)
      .where(sql`${t.ticketId} IS NULL`),
    uniqueIndex("ticket_conversation_ticket_uidx")
      .on(t.ticketId)
      .where(sql`${t.ticketId} IS NOT NULL`),
  ],
);

export const conversationEntry = kabiroSchema.table(
  "conversation_entry",
  {
    id: uuid("id").primaryKey().notNull(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => ticketConversation.id, { onDelete: "cascade" }),
    ordinal: bigint("ordinal", { mode: "number" }).notNull(),
    kind: text("kind").$type<ConversationEntryKind>().notNull(),
    actor: text("actor").$type<ConversationActor>().notNull(),
    mode: text("mode").$type<ConversationMode>().notNull(),
    body: text("body").notNull(),
    visibility: text("visibility").$type<"all" | "developer">().default("all").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().default({}).notNull(),
    citations: jsonb("citations").$type<SourceCitation[]>().default([]).notNull(),
    inReplyToEntryId: uuid("in_reply_to_entry_id"),
    requirementRevisionId: uuid("requirement_revision_id").references(() => ticketRevision.id, {
      onDelete: "restrict",
    }),
    createdBy: uuid("created_by").references(() => authUser.id),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    mentionedUserIds: uuid("mentioned_user_ids").array().default(sql`'{}'::uuid[]`).notNull(),
  },
  (t): PgTableExtraConfigValue[] => [
    index("conversation_entry_conversation_kind_ordinal_idx").on(
      t.conversationId,
      t.kind,
      t.ordinal,
    ),
    index("conversation_entry_created_by_idx")
      .on(t.createdBy)
      .where(sql`${t.createdBy} IS NOT NULL`),
    index("conversation_entry_mentioned_user_ids_idx").using("gin", t.mentionedUserIds),
    uniqueIndex("conversation_entry_question_answer_uidx")
      .on(t.inReplyToEntryId)
      .where(sql`${t.kind} = 'answer'::text AND ${t.inReplyToEntryId} IS NOT NULL`),
    uniqueIndex("conversation_entry_requirement_uidx")
      .on(t.requirementRevisionId)
      .where(sql`${t.requirementRevisionId} IS NOT NULL`),
    foreignKey({
      columns: [t.inReplyToEntryId],
      foreignColumns: [conversationEntry.id],
      name: "conversation_entry_in_reply_to_entry_id_fkey",
    }).onDelete("restrict"),
    unique("conversation_entry_conversation_id_ordinal_key").on(t.conversationId, t.ordinal),
  ],
);
