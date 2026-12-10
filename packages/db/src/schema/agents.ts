import { sql } from "drizzle-orm";
import {
  boolean,
  check,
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
import { authUser } from "./auth";
import { kabiroSchema } from "./namespaces";
import { project } from "./projects";

export type ProjectAgentSkillRecord = {
  id: string;
  name: string;
  content: string;
};

export type ProjectAgentKnowledgeRecord = {
  id: string;
  name: string;
  mediaType: string;
  content: string;
  bytes: number;
  addedAt: string;
};

export type ProjectAgentRevisionRecord = {
  version: number;
  savedAt: string;
  instructions: string;
  modelId: string | null;
  evalPassed?: number | undefined;
  evalTotal?: number | undefined;
};

export type ProjectAgentCapabilitiesRecord = {
  tools?: string[] | undefined;
  mcpServers?: Array<{
    id: string;
    name: string;
    url: string;
    authEnvVar?: string | undefined;
    enabled: boolean;
  }>;
  voice?: {
    mode: "off" | "composite" | "realtime";
    provider?: string | undefined;
    inputProvider?: string | undefined;
    outputProvider?: string | undefined;
    model?: string | undefined;
    speaker?: string | undefined;
    language?: string | undefined;
  } | null;
  channels?: Array<{ kind: "web" | "voice-ws" | "slack" | "teams" | "discord"; enabled: boolean }>;
  guardrails?: {
    pii?: Array<"iban" | "email" | "phone" | "secrets"> | undefined;
    promptInjection?: boolean | undefined;
    customProcessors?: string[] | undefined;
  };
  scorers?: string[] | undefined;
  schedules?: Array<{ id: string; cron: string; prompt: string; enabled: boolean }>;
  a2a?: { enabled: boolean } | undefined;
};

export type ProjectAgentRunStepRecord = {
  id: string;
  kind: "model" | "tool" | "sub-agent" | "workflow-step";
  name: string;
  status: "ok" | "error";
  durationMs: number;
  inputPreview?: string | undefined;
  outputPreview?: string | undefined;
  error?: string | undefined;
};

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
    reasoningEffort: text("reasoning_effort").$type<"low" | "medium" | "high">(),
    memoryEnabled: boolean("memory_enabled").default(true).notNull(),
    mcpConnectionIds: jsonb("mcp_connection_ids").$type<string[]>().default([]).notNull(),
    subAgentIds: jsonb("sub_agent_ids").$type<string[]>().default([]).notNull(),
    skills: jsonb("skills").$type<ProjectAgentSkillRecord[]>().default([]).notNull(),
    knowledgeDocs: jsonb("knowledge_docs")
      .$type<ProjectAgentKnowledgeRecord[]>()
      .default([])
      .notNull(),
    capabilities: jsonb("capabilities")
      .$type<ProjectAgentCapabilitiesRecord>()
      .default({})
      .notNull(),
    revisions: jsonb("revisions").$type<ProjectAgentRevisionRecord[]>().default([]).notNull(),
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
    check(
      "project_agent_slug_check",
      sql`(length(${table.slug}) >= 1) AND (length(${table.slug}) <= 80)`,
    ),
    check(
      "project_agent_name_check",
      sql`(length(${table.name}) >= 1) AND (length(${table.name}) <= 120)`,
    ),
    check(
      "project_agent_reasoning_effort_check",
      sql`(${table.reasoningEffort} IS NULL) OR (${table.reasoningEffort} = ANY (ARRAY['low'::text, 'medium'::text, 'high'::text]))`,
    ),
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
    check(
      "project_agent_eval_status_check",
      sql`${table.lastStatus} = ANY (ARRAY['pending'::text, 'pass'::text, 'fail'::text])`,
    ),
    check(
      "project_agent_eval_score_check",
      sql`(${table.lastScore} IS NULL) OR ((${table.lastScore} >= 0) AND (${table.lastScore} <= 1))`,
    ),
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
    steps: jsonb("steps").$type<ProjectAgentRunStepRecord[]>().default([]).notNull(),
    createdBy: uuid("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    index("project_agent_run_project_created_idx").on(table.projectId, table.createdAt),
    index("project_agent_run_agent_created_idx").on(table.agentId, table.createdAt),
    index("project_agent_run_project_source_created_idx").on(
      table.projectId,
      table.source,
      table.createdAt,
    ),
    index("project_agent_run_trace_idx").on(table.projectId, table.traceId),
    index("project_agent_run_source_created_idx").on(table.source, table.createdAt),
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
    check(
      "project_agent_run_source_check",
      sql`${table.source} = ANY (ARRAY['studio'::text, 'production'::text])`,
    ),
    check(
      "project_agent_run_kind_check",
      sql`${table.kind} = ANY (ARRAY['chat'::text, 'eval'::text, 'workflow'::text])`,
    ),
    check(
      "project_agent_run_status_check",
      sql`${table.status} = ANY (ARRAY['ok'::text, 'error'::text])`,
    ),
    check("project_agent_run_duration_check", sql`${table.durationMs} >= 0`),
    check(
      "project_agent_run_feedback_score_check",
      sql`(${table.feedbackScore} IS NULL) OR ((${table.feedbackScore} >= 0) AND (${table.feedbackScore} <= 1))`,
    ),
  ],
);
