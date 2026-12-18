import { sql } from "drizzle-orm";
import { doublePrecision, index, integer, jsonb, text, timestamp, uuid } from "drizzle-orm/pg-core";
import type { ProjectAgentRunStep } from "#domain/project-agents";
import { authUser } from "./auth";
import { kabiroSchema } from "./namespaces";
import { project } from "./projects";

export const projectAgentRun = kabiroSchema.table(
  "project_agent_run",
  {
    id: uuid("id").primaryKey().notNull(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => project.id, { onDelete: "cascade" }),
    agentSlug: text("agent_slug").notNull(),
    evalKey: text("eval_key"),
    evalReason: text("eval_reason"),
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
    createdBy: uuid("created_by").references(() => authUser.id),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index("project_agent_run_project_slug_created_idx").on(t.projectId, t.agentSlug, t.createdAt),
    index("project_agent_run_project_source_created_idx").on(t.projectId, t.source, t.createdAt),
    index("project_agent_run_eval_latest_idx")
      .on(t.projectId, t.agentSlug, t.evalKey, t.createdAt)
      .where(sql`${t.evalKey} IS NOT NULL`),
    index("project_agent_run_trace_idx").on(t.projectId, t.traceId),
    index("project_agent_run_source_created_idx")
      .on(t.createdAt)
      .where(sql`${t.source} = 'production'::text`),
  ],
);
