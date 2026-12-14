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
  | "user-message"
  | "agent-message"
  | "question"
  | "answer"
  | "requirement";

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

export const conversationEntry = kabiroSchema.table(
  "conversation_entry",
  {
    id: uuid("id").primaryKey().notNull(),
    conversationId: uuid("conversation_id").notNull(),
    ordinal: bigint("ordinal", { mode: "number" }).notNull(),
    kind: text("kind").$type<ConversationEntryKind>().notNull(),
    actor: text("actor").$type<ConversationActor>().notNull(),
    mode: text("mode").$type<ConversationMode>().notNull(),
    body: text("body").notNull(),
    visibility: text("visibility").$type<"all" | "developer">().default("all").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().default({}).notNull(),
    citations: jsonb("citations").$type<SourceCitation[]>().default([]).notNull(),
    inReplyToEntryId: uuid("in_reply_to_entry_id"),
    requirementRevisionId: uuid("requirement_revision_id"),
    createdBy: uuid("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    mentionedUserIds: uuid("mentioned_user_ids").array().default(sql`'{}'::uuid[]`).notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    index("conversation_entry_conversation_kind_ordinal_idx").on(
      table.conversationId,
      table.kind,
      table.ordinal,
    ),
    index("conversation_entry_created_by_idx")
      .on(table.createdBy)
      .where(sql`${table.createdBy} IS NOT NULL`),
    index("conversation_entry_mentioned_user_ids_idx").using("gin", table.mentionedUserIds),
    uniqueIndex("conversation_entry_question_answer_uidx")
      .using("btree", table.inReplyToEntryId.asc().nullsLast())
      .where(sql`((${table.kind} = 'answer'::text) AND (${table.inReplyToEntryId} IS NOT NULL))`),
    uniqueIndex("conversation_entry_requirement_uidx")
      .using("btree", table.requirementRevisionId.asc().nullsLast())
      .where(sql`(${table.requirementRevisionId} IS NOT NULL)`),
    foreignKey({
      columns: [table.conversationId],
      foreignColumns: [ticketConversation.id],
      name: "conversation_entry_conversation_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.createdBy],
      foreignColumns: [authUser.id],
      name: "conversation_entry_created_by_fkey",
    }),
    foreignKey({
      columns: [table.inReplyToEntryId],
      foreignColumns: [conversationEntry.id],
      name: "conversation_entry_in_reply_to_entry_id_fkey",
    }).onDelete("restrict"),
    foreignKey({
      columns: [table.requirementRevisionId],
      foreignColumns: [ticketRevision.id],
      name: "conversation_entry_requirement_revision_id_fkey",
    }).onDelete("restrict"),
    unique("conversation_entry_conversation_id_ordinal_key").on(
      table.conversationId,
      table.ordinal,
    ),
  ],
);

export const ticketConversation = kabiroSchema.table(
  "ticket_conversation",
  {
    id: uuid("id").primaryKey().notNull(),
    projectId: uuid("project_id").notNull(),
    ticketId: uuid("ticket_id"),
    space: text("space").$type<NonTicketConversationSpace>().default("project").notNull(),
    mode: text("mode").$type<ConversationMode>().default("plan").notNull(),
    version: bigint("version", { mode: "number" }).default(1).notNull(),
    createdBy: uuid("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    activeCodingContextId: uuid("active_coding_context_id"),
    contexts: jsonb("contexts").$type<ConversationContextRecord[]>().default([]).notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    index("ticket_conversation_project_ticket_idx")
      .on(table.projectId)
      .where(sql`${table.ticketId} IS NOT NULL`),
    uniqueIndex("ticket_conversation_project_draft_uidx")
      .using(
        "btree",
        table.projectId.asc().nullsLast(),
        table.createdBy.asc().nullsLast(),
        table.space.asc().nullsLast(),
      )
      .where(sql`(${table.ticketId} IS NULL)`),
    uniqueIndex("ticket_conversation_ticket_uidx")
      .using("btree", table.ticketId.asc().nullsLast())
      .where(sql`(${table.ticketId} IS NOT NULL)`),
    foreignKey({
      columns: [table.createdBy],
      foreignColumns: [authUser.id],
      name: "ticket_conversation_created_by_fkey",
    }),
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [project.id],
      name: "ticket_conversation_project_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.ticketId, table.projectId],
      foreignColumns: [ticket.id, ticket.projectId],
      name: "ticket_conversation_ticket_id_project_id_fkey",
    }).onDelete("restrict"),
  ],
);
