import { sql } from "drizzle-orm";
import {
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
  learningArtifacts?: unknown[];
  codingPromptText?: string | null;
  codingBootstrap?: boolean | null;
  codingSessionTitle?: string | null;
  codingSkillAttachments?: unknown[];
  codingModelRequestEpoch?: number | null;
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
    projectId: uuid("project_id").notNull(),
    ticketId: uuid("ticket_id"),
    conversationId: uuid("conversation_id"),
    changeId: uuid("change_id"),
    createdBy: uuid("created_by").notNull(),
    input: jsonb("input").notNull(),
    authority: jsonb("authority").notNull(),
    state: text("state").$type<AgentTurnState>().default("pending").notNull(),
    ownerToken: uuid("owner_token"),
    ownerExpiresAt: timestamp("owner_expires_at", { withTimezone: true }),
    outcomeSummary: text("outcome_summary"),
    codingSessionId: text("coding_session_id"),
    codingPromptId: text("coding_prompt_id"),
    codingRuntimeAttemptId: uuid("coding_runtime_attempt_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    mentionedUserIds: uuid("mentioned_user_ids").array().default(sql`'{}'::uuid[]`).notNull(),
    meta: jsonb("meta").$type<AgentTurnMeta>().default({}).notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    index("agent_turn_change_id_idx").using(
      "btree",
      table.changeId.asc().nullsLast(),
      table.createdAt.desc().nullsFirst(),
      table.id.desc().nullsFirst(),
    ),
    index("agent_turn_conversation_id_idx").using("btree", table.conversationId.asc().nullsLast()),
    index("agent_turn_ticket_id_idx").using("btree", table.ticketId.asc().nullsLast()),
    index("agent_turn_project_state_idx").on(table.projectId, table.state),
    index("agent_turn_project_created_by_idx").on(table.projectId, table.createdBy),
    index("agent_turn_mentioned_user_ids_idx").using("gin", table.mentionedUserIds),
    index("agent_turn_coding_runtime_attempt_idx")
      .on(table.codingRuntimeAttemptId)
      .where(sql`${table.codingRuntimeAttemptId} IS NOT NULL`),
    uniqueIndex("agent_turn_active_boundary_uidx")
      .using(
        "btree",
        table.projectId.asc().nullsLast(),
        sql`(
CASE
    WHEN ${table.changeId} IS NULL AND (${table.input} ->> 'contextId'::text) IS NOT NULL THEN 'context:'::text || (${table.input} ->> 'contextId'::text)
    ELSE COALESCE(${table.ticketId}::text, 'draft:'::text || ${table.createdBy}::text)
END) text_ops`,
      )
      .where(
        sql`(${table.state} = ANY (ARRAY['pending'::text, 'dispatching'::text, 'running'::text]))`,
      ),
    index("agent_turn_recovery_idx")
      .using("btree", table.state.asc().nullsLast(), table.ownerExpiresAt.asc().nullsLast())
      .where(
        sql`(${table.state} = ANY (ARRAY['pending'::text, 'dispatching'::text, 'running'::text]))`,
      ),
    uniqueIndex("agent_turn_unresolved_change_boundary_uidx")
      .using("btree", table.projectId.asc().nullsLast(), table.ticketId.asc().nullsLast())
      .where(
        sql`((${table.changeId} IS NOT NULL) AND (${table.state} = ANY (ARRAY['pending'::text, 'dispatching'::text, 'running'::text])))`,
      ),
    foreignKey({
      columns: [table.changeId],
      foreignColumns: [change.id],
      name: "agent_turn_change_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.codingRuntimeAttemptId, table.changeId],
      foreignColumns: [runtimeAttempt.id, runtimeAttempt.changeId],
      name: "agent_turn_coding_runtime_attempt_id_change_id_fkey",
    }),
    foreignKey({
      columns: [table.conversationId],
      foreignColumns: [ticketConversation.id],
      name: "agent_turn_conversation_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.createdBy],
      foreignColumns: [authUser.id],
      name: "agent_turn_created_by_fkey",
    }),
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [project.id],
      name: "agent_turn_project_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.ticketId],
      foreignColumns: [ticket.id],
      name: "agent_turn_ticket_id_fkey",
    }).onDelete("cascade"),
    unique("agent_turn_coding_prompt_id_key").on(table.codingPromptId),
    unique("agent_turn_command_id_key").on(table.commandId),
    check(
      "agent_turn_authority_check",
      sql`(jsonb_typeof(${table.authority}) = 'object'::text) AND (${table.authority} ? 'mode'::text) AND (octet_length((${table.authority})::text) <= 2000)`,
    ),
    check("agent_turn_meta_object_check", sql`jsonb_typeof(${table.meta}) = 'object'::text`),
  ],
);
