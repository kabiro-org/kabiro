import { sql } from "drizzle-orm";
import {
  boolean,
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
import type {
  AgentReasoningEffort,
  ProjectAgentCapabilitiesInput,
  ProjectAgentKnowledgeDoc,
  ProjectAgentRunStep,
  ProjectAgentSkill,
} from "#domain/project-agents";
import { authUser } from "./auth";
import { kabiroSchema } from "./namespaces";
import { project } from "./projects";

export const projectAgent = kabiroSchema.table(
  "project_agent",
  {
    id: uuid("id").primaryKey().notNull(),
    projectId: uuid("project_id").notNull(),
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    description: text("description").default("").notNull(),
    instructions: text("instructions").default("").notNull(),
    modelId: text("model_id"),
    reasoningEffort: text("reasoning_effort").$type<AgentReasoningEffort>(),
    memoryEnabled: boolean("memory_enabled").default(true).notNull(),
    subAgentIds: jsonb("sub_agent_ids").$type<string[]>().default([]).notNull(),
    skills: jsonb("skills").$type<ProjectAgentSkill[]>().default([]).notNull(),
    knowledgeDocs: jsonb("knowledge_docs")
      .$type<ProjectAgentKnowledgeDoc[]>()
      .default([])
      .notNull(),
    capabilities: jsonb("capabilities")
      .$type<ProjectAgentCapabilitiesInput>()
      .default({})
      .notNull(),
    publishedBranch: text("published_branch"),
    publishedPrUrl: text("published_pr_url"),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    createdBy: uuid("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    unique("project_agent_project_slug_key").on(table.projectId, table.slug),
    index("project_agent_project_updated_idx").on(table.projectId, table.updatedAt),
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [project.id],
      name: "project_agent_project_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.createdBy],
      foreignColumns: [authUser.id],
      name: "project_agent_created_by_fkey",
    }),
  ],
);

export const projectAgentEval = kabiroSchema.table(
  "project_agent_eval",
  {
    id: uuid("id").primaryKey().notNull(),
    projectId: uuid("project_id").notNull(),
    agentId: uuid("agent_id").notNull(),
    name: text("name").notNull(),
    prompt: text("prompt").notNull(),
    expected: text("expected").notNull(),
    lastStatus: text("last_status")
      .$type<"pending" | "pass" | "fail">()
      .default("pending")
      .notNull(),
    lastScore: doublePrecision("last_score"),
    lastOutput: text("last_output"),
    lastReason: text("last_reason"),
    lastDurationMs: integer("last_duration_ms"),
    lastRunAt: timestamp("last_run_at", { withTimezone: true }),
    createdBy: uuid("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    index("project_agent_eval_agent_idx").on(table.agentId, table.createdAt),
    index("project_agent_eval_project_idx").on(table.projectId, table.createdAt),
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [project.id],
      name: "project_agent_eval_project_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.agentId],
      foreignColumns: [projectAgent.id],
      name: "project_agent_eval_agent_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.createdBy],
      foreignColumns: [authUser.id],
      name: "project_agent_eval_created_by_fkey",
    }),
  ],
);

export const projectAgentRun = kabiroSchema.table(
  "project_agent_run",
  {
    id: uuid("id").primaryKey().notNull(),
    projectId: uuid("project_id").notNull(),
    agentId: uuid("agent_id"),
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
    index("project_agent_run_agent_created_idx").on(table.agentId, table.createdAt),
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
      columns: [table.agentId],
      foreignColumns: [projectAgent.id],
      name: "project_agent_run_agent_id_fkey",
    }).onDelete("set null"),
    foreignKey({
      columns: [table.createdBy],
      foreignColumns: [authUser.id],
      name: "project_agent_run_created_by_fkey",
    }),
  ],
);
