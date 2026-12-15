import { sql } from "drizzle-orm";
import {
  doublePrecision,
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
import type { ProjectAgentRunStep } from "#domain/project-agents";
import { authUser } from "./auth";
import { kabiroSchema } from "./namespaces";
import { project } from "./projects";

export const projectAgentEvalResult = kabiroSchema.table(
  "project_agent_eval_result",
  {
    id: uuid("id").primaryKey().notNull(),
    projectId: uuid("project_id").notNull(),
    agentSlug: text("agent_slug").notNull(),
    evalKey: text("eval_key").notNull(),
    lastStatus: text("last_status")
      .$type<"pending" | "pass" | "fail">()
      .default("pending")
      .notNull(),
    lastScore: doublePrecision("last_score"),
    lastOutput: text("last_output"),
    lastReason: text("last_reason"),
    lastDurationMs: integer("last_duration_ms"),
    lastTools: jsonb("last_tools").$type<string[]>().default([]).notNull(),
    lastRunAt: timestamp("last_run_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    unique("project_agent_eval_result_key").on(table.projectId, table.agentSlug, table.evalKey),
    index("project_agent_eval_result_project_slug_idx").on(table.projectId, table.agentSlug),
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [project.id],
      name: "project_agent_eval_result_project_id_fkey",
    }).onDelete("cascade"),
  ],
);

export const projectAgentRun = kabiroSchema.table(
  "project_agent_run",
  {
    id: uuid("id").primaryKey().notNull(),
    projectId: uuid("project_id").notNull(),
    agentSlug: text("agent_slug").notNull(),
    threadId: text("thread_id"),
    source: text("source").$type<"studio" | "production">().default("studio").notNull(),
    environment: text("environment"),
    promptVersion: text("prompt_version"),
    feedbackScore: doublePrecision("feedback_score"),
    traceId: text("trace_id"),
    kind: text("kind").$type<"chat" | "eval" | "workflow">().notNull(),
    entityName: text("entity_name").notNull(),
    status: text("status").$type<"ok" | "error">().notNull(),
    inputText: text("input_text").notNull(),
    outputText: text("output_text").default("").notNull(),
    errorMessage: text("error_message"),
    modelId: text("model_id"),
    durationMs: integer("duration_ms").default(0).notNull(),
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    steps: jsonb("steps").$type<ProjectAgentRunStep[]>().default([]).notNull(),
    createdBy: uuid("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    index("project_agent_run_project_slug_created_idx").on(
      table.projectId,
      table.agentSlug,
      table.createdAt,
    ),
    index("project_agent_run_project_source_created_idx").on(
      table.projectId,
      table.source,
      table.createdAt,
    ),
    index("project_agent_run_trace_idx").on(table.projectId, table.traceId),
    index("project_agent_run_source_created_idx")
      .using("btree", table.createdAt.asc().nullsLast())
      .where(sql`${table.source} = 'production'::text`),
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [project.id],
      name: "project_agent_run_project_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.createdBy],
      foreignColumns: [authUser.id],
      name: "project_agent_run_created_by_fkey",
    }),
  ],
);
