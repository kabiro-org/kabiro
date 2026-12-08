import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  type PgTableExtraConfigValue,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { authUser } from "./auth";
import { ticketConversation } from "./conversations";
import { change } from "./delivery";
import { agentTurnState } from "./enums";
import { kabiroSchema } from "./namespaces";
import { project } from "./projects";
import { runtimeAttempt } from "./runtime";
import { ticket } from "./tickets";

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
    inputDigest: text("input_digest").notNull(),
    authority: jsonb("authority").notNull(),
    state: agentTurnState("state").default("pending").notNull(),
    ownerToken: uuid("owner_token"),
    ownerExpiresAt: timestamp("owner_expires_at", { withTimezone: true }),
    outcomeSummary: text("outcome_summary"),
    loadedSkillRevisionIds: jsonb("loaded_skill_revision_ids")
      .$type<string[]>()
      .default([])
      .notNull(),
    admittedMcp: jsonb("admitted_mcp")
      .$type<Record<string, Record<string, unknown>>>()
      .default({})
      .notNull(),
    attachmentContexts: jsonb("attachment_contexts")
      .$type<Record<string, string>>()
      .default({})
      .notNull(),
    learningArtifacts: jsonb("learning_artifacts")
      .$type<Array<{ ordinal: number; reference: string; body: string; truncated: boolean }>>()
      .default([])
      .notNull(),
    codingSessionId: text("coding_session_id"),
    codingPromptId: text("coding_prompt_id"),
    codingPromptText: text("coding_prompt_text"),
    codingBootstrap: boolean("coding_bootstrap"),
    codingSessionTitle: text("coding_session_title"),
    codingRuntimeAttemptId: uuid("coding_runtime_attempt_id"),
    codingSkillManifest: jsonb("coding_skill_manifest"),
    codingSkillAttachments: jsonb("coding_skill_attachments").default([]).notNull(),
    codingModelRequestEpoch: bigint("coding_model_request_epoch", { mode: "number" })
      .default(0)
      .notNull(),
    codingTerminalOutcome: jsonb("coding_terminal_outcome"),
    codingIntentCreatedAt: timestamp("coding_intent_created_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    index("agent_turn_change_id_idx").using("btree", table.changeId.asc().nullsLast()),
    index("agent_turn_conversation_id_idx").using("btree", table.conversationId.asc().nullsLast()),
    index("agent_turn_ticket_id_idx").using("btree", table.ticketId.asc().nullsLast()),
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
        sql`(${table.state} = ANY (ARRAY['pending'::agent_turn_state, 'dispatching'::agent_turn_state, 'running'::agent_turn_state]))`,
      ),
    index("agent_turn_recovery_idx")
      .using("btree", table.state.asc().nullsLast(), table.ownerExpiresAt.asc().nullsLast())
      .where(
        sql`(${table.state} = ANY (ARRAY['pending'::agent_turn_state, 'dispatching'::agent_turn_state, 'running'::agent_turn_state, 'uncertain'::agent_turn_state]))`,
      ),
    uniqueIndex("agent_turn_unresolved_change_boundary_uidx")
      .using("btree", table.projectId.asc().nullsLast(), table.ticketId.asc().nullsLast())
      .where(
        sql`((${table.changeId} IS NOT NULL) AND (${table.state} = ANY (ARRAY['pending'::agent_turn_state, 'dispatching'::agent_turn_state, 'running'::agent_turn_state, 'uncertain'::agent_turn_state])))`,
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
    check(
      "agent_turn_check",
      sql`(${table.ownerToken} IS NULL) = (${table.ownerExpiresAt} IS NULL)`,
    ),
    check(
      "agent_turn_check1",
      sql`(((${table.input} ->> 'kind'::text) = ANY (ARRAY['project-message'::text, 'project-answer'::text])) AND (${table.conversationId} IS NOT NULL) AND (${table.changeId} IS NULL) AND ((${table.authority} ->> 'mode'::text) = 'plan'::text)) OR (((${table.input} ->> 'kind'::text) = ANY (ARRAY['change-start'::text, 'change-prompt'::text, 'change-repair'::text, 'change-review'::text])) AND (${table.changeId} IS NOT NULL) AND (${table.ticketId} IS NOT NULL) AND ((${table.authority} ->> 'mode'::text) = 'build'::text))`,
    ),
    check(
      "agent_turn_check2",
      sql`((${table.input} ->> 'kind'::text) <> 'project-answer'::text) OR ((${table.authority} ->> 'mode'::text) = 'plan'::text)`,
    ),
    check(
      "agent_turn_check3",
      sql`(${table.state} <> ALL (ARRAY['dispatching'::agent_turn_state, 'running'::agent_turn_state])) OR (${table.ownerToken} IS NOT NULL)`,
    ),
    check(
      "agent_turn_check4",
      sql`(${table.state} <> ALL (ARRAY['completed'::agent_turn_state, 'failed'::agent_turn_state, 'stopped'::agent_turn_state, 'uncertain'::agent_turn_state])) OR (${table.ownerToken} IS NULL)`,
    ),
    check(
      "agent_turn_coding_intent_presence_check",
      sql`(((${table.codingPromptId} IS NULL) AND (${table.codingSessionId} IS NULL) AND (${table.codingPromptText} IS NULL) AND (${table.codingBootstrap} IS NULL) AND (${table.codingSessionTitle} IS NULL) AND (${table.codingIntentCreatedAt} IS NULL)) OR ((${table.codingPromptId} IS NOT NULL) AND (${table.codingSessionId} IS NOT NULL) AND (${table.codingPromptText} IS NOT NULL) AND (${table.codingBootstrap} IS NOT NULL) AND (${table.codingSessionTitle} IS NOT NULL) AND (${table.codingIntentCreatedAt} IS NOT NULL))) AND ((${table.codingRuntimeAttemptId} IS NULL) OR (${table.codingPromptId} IS NOT NULL)) AND ((${table.codingTerminalOutcome} IS NULL) OR (${table.codingPromptId} IS NOT NULL)) AND ((${table.codingPromptId} IS NULL) OR (${table.changeId} IS NOT NULL))`,
    ),
    check("agent_turn_coding_model_epoch_check", sql`${table.codingModelRequestEpoch} >= 0`),
    check(
      "agent_turn_coding_prompt_id_check",
      sql`(${table.codingPromptId} IS NULL) OR ((${table.codingPromptId} ~~ 'msg_%'::text) AND (length(${table.codingPromptId}) <= 200))`,
    ),
    check(
      "agent_turn_coding_prompt_text_check",
      sql`(${table.codingPromptText} IS NULL) OR ((length(btrim(${table.codingPromptText})) > 0) AND (octet_length(${table.codingPromptText}) <= 4000000))`,
    ),
    check(
      "agent_turn_coding_session_id_check",
      sql`(${table.codingSessionId} IS NULL) OR ((${table.codingSessionId} ~~ 'ses%'::text) AND (length(${table.codingSessionId}) <= 200))`,
    ),
    check(
      "agent_turn_coding_session_title_check",
      sql`(${table.codingSessionTitle} IS NULL) OR ((length(${table.codingSessionTitle}) >= 1) AND (length(${table.codingSessionTitle}) <= 200))`,
    ),
    check(
      "agent_turn_coding_terminal_check",
      sql`(${table.codingTerminalOutcome} IS NULL) OR ((jsonb_typeof(${table.codingTerminalOutcome}) = 'object'::text) AND (octet_length((${table.codingTerminalOutcome})::text) <= 8192) AND (${table.codingTerminalOutcome} ?& ARRAY['version'::text, 'turnID'::text, 'attemptID'::text, 'sessionID'::text, 'promptID'::text, 'outcome'::text]) AND ((${table.codingTerminalOutcome} ->> 'turnID'::text) = (${table.id})::text) AND (${table.codingRuntimeAttemptId} IS NOT NULL) AND ((${table.codingTerminalOutcome} ->> 'attemptID'::text) = (${table.codingRuntimeAttemptId})::text) AND ((${table.codingTerminalOutcome} ->> 'sessionID'::text) = ${table.codingSessionId}) AND ((${table.codingTerminalOutcome} ->> 'promptID'::text) = ${table.codingPromptId}) AND (jsonb_typeof((${table.codingTerminalOutcome} -> 'outcome'::text)) = 'object'::text) AND ((((${table.codingTerminalOutcome} -> 'outcome'::text) ->> 'state'::text) = ANY (ARRAY['succeeded'::text, 'failed'::text]))))`,
    ),
    check(
      "agent_turn_input_check",
      sql`(jsonb_typeof(${table.input}) = 'object'::text) AND (${table.input} ? 'kind'::text) AND (octet_length((${table.input})::text) <= 100000)`,
    ),
    check("agent_turn_input_digest_check", sql`${table.inputDigest} ~ '^[a-f0-9]{64}$'::text`),
    check("agent_turn_outcome_summary_check", sql`length(${table.outcomeSummary}) <= 2000`),
    check(
      "agent_turn_review_authority",
      sql`((${table.input} ->> 'kind'::text) = 'change-review'::text) = (${table.authority} ? 'review'::text)`,
    ),
  ],
);

export const buildBrowserSession = kabiroSchema.table(
  "build_browser_session",
  {
    id: uuid("id").primaryKey().notNull(),
    turnId: uuid("turn_id").notNull(),
    changeId: uuid("change_id").notNull(),
    runtimeAttemptId: uuid("runtime_attempt_id").notNull(),
    generation: bigint("generation", { mode: "number" }).notNull(),
    agentSessionId: text("agent_session_id").notNull(),
    ownerId: text("owner_id").notNull(),
    state: text("state")
      .$type<"intended" | "active" | "closing" | "closed">()
      .default("intended")
      .notNull(),
    createIntendedAt: timestamp("create_intended_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    createConfirmedAt: timestamp("create_confirmed_at", { withTimezone: true }),
    cleanupIntendedAt: timestamp("cleanup_intended_at", { withTimezone: true }),
    cleanupConfirmedAt: timestamp("cleanup_confirmed_at", { withTimezone: true }),
    outcomeSummary: text("outcome_summary"),
    inspectionContext: jsonb("inspection_context"),
    ordinal: integer("ordinal").default(1).notNull(),
    reopenAllowed: boolean("reopen_allowed").default(false).notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    uniqueIndex("build_browser_one_unclosed_session")
      .using("btree", table.turnId.asc().nullsLast(), table.ownerId.asc().nullsLast())
      .where(sql`(${table.state} <> 'closed'::text)`),
    index("build_browser_session_cleanup_idx")
      .using("btree", table.runtimeAttemptId.asc().nullsLast())
      .where(sql`(${table.state} <> 'closed'::text)`),
    foreignKey({
      columns: [table.changeId],
      foreignColumns: [change.id],
      name: "build_browser_session_change_id_fkey",
    }),
    foreignKey({
      columns: [table.runtimeAttemptId, table.changeId],
      foreignColumns: [runtimeAttempt.id, runtimeAttempt.changeId],
      name: "build_browser_session_runtime_attempt_id_change_id_fkey",
    }),
    foreignKey({
      columns: [table.turnId],
      foreignColumns: [agentTurn.id],
      name: "build_browser_session_turn_id_fkey",
    }).onDelete("cascade"),
    unique("build_browser_session_owner_ordinal_key").on(
      table.turnId,
      table.ownerId,
      table.ordinal,
    ),
    check(
      "build_browser_session_agent_session_id_check",
      sql`(${table.agentSessionId} ~~ 'ses%'::text) AND (length(${table.agentSessionId}) <= 200)`,
    ),
    check(
      "build_browser_session_check",
      sql`(${table.inspectionContext} IS NULL) OR (((jsonb_typeof(${table.inspectionContext}) = 'object'::text) AND (octet_length((${table.inspectionContext})::text) <= 2048) AND ((${table.inspectionContext} ->> 'sessionId'::text) = (${table.id})::text) AND ((${table.inspectionContext} ->> 'turnId'::text) = (${table.turnId})::text) AND ((${table.inspectionContext} ->> 'changeId'::text) = (${table.changeId})::text) AND ((${table.inspectionContext} ->> 'runtimeAttemptId'::text) = (${table.runtimeAttemptId})::text) AND (((${table.inspectionContext} ->> 'generation'::text))::bigint = ${table.generation}) AND ((${table.inspectionContext} ->> 'headCommit'::text) ~ '^[a-f0-9]{40}$'::text) AND ((${table.inspectionContext} ->> 'app'::text) ~ '^[a-z][a-z0-9-]{0,31}$'::text) AND (jsonb_typeof((${table.inspectionContext} -> 'workingTreeModified'::text)) = 'boolean'::text)) IS TRUE)`,
    ),
    check(
      "build_browser_session_check1",
      sql`(${table.state} <> 'active'::text) OR (${table.createConfirmedAt} IS NOT NULL)`,
    ),
    check(
      "build_browser_session_check2",
      sql`(${table.state} <> 'active'::text) OR (${table.inspectionContext} IS NOT NULL)`,
    ),
    check(
      "build_browser_session_check3",
      sql`(${table.state} = ANY (ARRAY['closing'::text, 'closed'::text])) = (${table.cleanupIntendedAt} IS NOT NULL)`,
    ),
    check(
      "build_browser_session_check4",
      sql`(${table.state} = 'closed'::text) = (${table.cleanupConfirmedAt} IS NOT NULL)`,
    ),
    check("build_browser_session_generation_check", sql`${table.generation} > 0`),
    check("build_browser_session_ordinal_check", sql`${table.ordinal} > 0`),
    check(
      "build_browser_session_outcome_summary_check",
      sql`octet_length(${table.outcomeSummary}) <= 512`,
    ),
    check("build_browser_session_owner_id_check", sql`${table.ownerId} ~ '^[a-f0-9]{64}$'::text`),
    check(
      "build_browser_session_state_check",
      sql`${table.state} = ANY (ARRAY['intended'::text, 'active'::text, 'closing'::text, 'closed'::text])`,
    ),
  ],
);
