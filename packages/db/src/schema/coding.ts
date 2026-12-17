import { sql } from "drizzle-orm";
import {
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
import type { AgentTurnState } from "#domain/conversation";
import { authUser } from "./auth";
import { ticketConversation } from "./conversations";
import { change } from "./delivery";
import { kabiroSchema } from "./namespaces";
import { project } from "./projects";
import { runtimeAttempt } from "./runtime";
import { ticket } from "./tickets";

export type AgentTurnMcpObservation = {
  connectionId: string;
  toolName: string;
  toolDigest: string;
  resultDigest: string;
  isError: boolean;
};

type AgentTurnMeta = {
  inputDigest?: string | null;
  loadedSkillRevisionIds?: string[];
  admittedMcp?: Record<string, Record<string, unknown>>;
  mcpObservations?: AgentTurnMcpObservation[];
  attachmentContexts?:
    | Record<string, unknown>
    | { $blob: "s3"; key: string; sha256: string; bytes: number; encoding: "gzip" };
  codingPromptText?: string | null;
  codingBootstrap?: boolean | null;
  codingSessionTitle?: string | null;
  codingSkillAttachments?: unknown[];
  codingTerminalOutcome?: Record<string, unknown> | null;
  codingIntentCreatedAt?: string | null;
  committedSha?: string | null;
  parentSha?: string | null;
  committedAt?: string | null;
  emptyCommitSummary?: string | null;
  reviewFeedbackBatch?: Array<{ id: string; version: number }>;
};

export const agentTurn = kabiroSchema.table(
  "agent_turn",
  {
    id: uuid("id").primaryKey().notNull(),
    commandId: uuid("command_id").notNull(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => project.id, { onDelete: "cascade" }),
    ticketId: uuid("ticket_id").references(() => ticket.id, { onDelete: "cascade" }),
    conversationId: uuid("conversation_id").references(() => ticketConversation.id, {
      onDelete: "cascade",
    }),
    changeId: uuid("change_id"),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => authUser.id),
    input: jsonb("input").notNull(),
    authority: jsonb("authority").notNull(),
    state: text("state").$type<AgentTurnState>().default("pending").notNull(),
    outcomeSummary: text("outcome_summary"),
    codingSessionId: text("coding_session_id"),
    codingPromptId: text("coding_prompt_id"),
    codingRuntimeAttemptId: uuid("coding_runtime_attempt_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    mentionedUserIds: uuid("mentioned_user_ids").array().default(sql`'{}'::uuid[]`).notNull(),
    meta: jsonb("meta").$type<AgentTurnMeta>().default({}).notNull(),
  },
  (t): PgTableExtraConfigValue[] => [
    index("agent_turn_change_id_idx").on(t.changeId, t.createdAt, t.id),
    index("agent_turn_conversation_id_idx").on(t.conversationId),
    index("agent_turn_ticket_id_idx").on(t.ticketId),
    index("agent_turn_project_state_idx").on(t.projectId, t.state),
    index("agent_turn_project_created_by_idx").on(t.projectId, t.createdBy),
    index("agent_turn_mentioned_user_ids_idx").using("gin", t.mentionedUserIds),
    index("agent_turn_coding_runtime_attempt_idx")
      .on(t.codingRuntimeAttemptId)
      .where(sql`${t.codingRuntimeAttemptId} IS NOT NULL`),
    uniqueIndex("agent_turn_active_boundary_uidx")
      .on(
        t.projectId,
        sql`(CASE WHEN ${t.changeId} IS NULL AND (${t.input} ->> 'contextId'::text) IS NOT NULL THEN 'context:'::text || (${t.input} ->> 'contextId'::text) ELSE COALESCE(${t.ticketId}::text, 'draft:'::text || ${t.createdBy}::text) END)`,
      )
      .where(sql`${t.state} = ANY (ARRAY['pending'::text, 'dispatching'::text, 'running'::text])`),
    uniqueIndex("agent_turn_unresolved_change_boundary_uidx")
      .on(t.projectId, t.ticketId)
      .where(
        sql`${t.changeId} IS NOT NULL AND ${t.state} = ANY (ARRAY['pending'::text, 'dispatching'::text, 'running'::text])`,
      ),
    foreignKey({
      columns: [t.changeId],
      foreignColumns: [change.id],
      name: "agent_turn_change_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.codingRuntimeAttemptId],
      foreignColumns: [runtimeAttempt.id],
      name: "agent_turn_coding_runtime_attempt_id_fkey",
    }),
    unique("agent_turn_coding_prompt_id_key").on(t.codingPromptId),
    unique("agent_turn_command_id_key").on(t.commandId),
  ],
);
