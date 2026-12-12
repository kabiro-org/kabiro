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
import { authUser } from "./auth";
import { change } from "./delivery";
import type { WorkspaceKind } from "./enums";
import { kabiroSchema } from "./namespaces";
import { project } from "./projects";
import { runtimeAttempt } from "./runtime";
import { ticket } from "./tickets";

export const developmentWorkspace = kabiroSchema.table(
  "development_workspace",
  {
    id: uuid("id").primaryKey().notNull(),
    projectId: uuid("project_id").notNull(),
    kind: text("kind").$type<WorkspaceKind>().notNull(),
    ownerUserId: uuid("owner_user_id"),
    ticketId: uuid("ticket_id"),
    changeId: uuid("change_id"),
    sourceBranch: text("source_branch").notNull(),
    sourceRevision: text("source_revision").notNull(),
    createdBy: uuid("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    uniqueIndex("development_workspace_one_per_ticket")
      .using("btree", table.ticketId.asc().nullsLast())
      .where(sql`(${table.kind} = 'ticket'::text)`),
    uniqueIndex("development_workspace_one_personal_per_user_project")
      .using("btree", table.projectId.asc().nullsLast(), table.ownerUserId.asc().nullsLast())
      .where(sql`(${table.kind} = 'personal'::text)`),
    foreignKey({
      columns: [table.changeId, table.projectId],
      foreignColumns: [change.id, change.projectId],
      name: "development_workspace_change_id_project_id_fkey",
    }),
    foreignKey({
      columns: [table.changeId, table.ticketId],
      foreignColumns: [change.id, change.ticketId],
      name: "development_workspace_change_id_ticket_id_fkey",
    }),
    foreignKey({
      columns: [table.createdBy],
      foreignColumns: [authUser.id],
      name: "development_workspace_created_by_fkey",
    }),
    foreignKey({
      columns: [table.ownerUserId],
      foreignColumns: [authUser.id],
      name: "development_workspace_owner_user_id_fkey",
    }),
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [project.id],
      name: "development_workspace_project_id_fkey",
    }),
    foreignKey({
      columns: [table.ticketId, table.projectId],
      foreignColumns: [ticket.id, ticket.projectId],
      name: "development_workspace_ticket_id_project_id_fkey",
    }),
    unique("development_workspace_id_change_id_key").on(table.id, table.changeId),
    unique("development_workspace_id_project_id_key").on(table.id, table.projectId),
    check("development_workspace_kind_check", sql`${table.kind} IN ('personal', 'ticket')`),
    check(
      "development_workspace_check",
      sql`((${table.kind} = 'personal'::text) AND (${table.ownerUserId} IS NOT NULL) AND (${table.ticketId} IS NULL) AND (${table.changeId} IS NULL)) OR ((${table.kind} = 'ticket'::text) AND (${table.ownerUserId} IS NULL) AND (${table.ticketId} IS NOT NULL) AND (${table.changeId} IS NOT NULL))`,
    ),
    check(
      "development_workspace_source_branch_check",
      sql`(length(${table.sourceBranch}) >= 1) AND (length(${table.sourceBranch}) <= 200)`,
    ),
    check(
      "development_workspace_source_revision_check",
      sql`${table.sourceRevision} ~ '^[0-9a-f]{40}$|^[0-9a-f]{64}$'::text`,
    ),
  ],
);

export const workspaceCodingSession = kabiroSchema.table(
  "workspace_coding_session",
  {
    id: uuid("id").primaryKey().notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    space: text("space").$type<"ide" | "system" | "agents">().default("ide").notNull(),
    title: text("title").default("").notNull(),
    runtimeAttemptId: uuid("runtime_attempt_id"),
    opencodeSessionId: text("opencode_session_id").notNull(),
    state: text("state").$type<"idle" | "working" | "failed">().default("idle").notNull(),
    activePromptId: text("active_prompt_id"),
    modelId: text("model_id"),
    modelConnection: jsonb("model_connection"),
    codingReasoning: text("coding_reasoning"),
    lastError: text("last_error"),
    lastCheckpointTree: text("last_checkpoint_tree"),
    cachedMessages: jsonb("cached_messages")
      .$type<Array<Record<string, unknown>>>()
      .default([])
      .notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    index("workspace_coding_session_workspace_space_idx").using(
      "btree",
      table.workspaceId.asc().nullsLast(),
      table.space.asc().nullsLast(),
      table.updatedAt.desc().nullsLast(),
    ),
    foreignKey({
      columns: [table.workspaceId],
      foreignColumns: [developmentWorkspace.id],
      name: "workspace_coding_session_workspace_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.runtimeAttemptId],
      foreignColumns: [runtimeAttempt.id],
      name: "workspace_coding_session_runtime_attempt_id_fkey",
    }).onDelete("set null"),
    check(
      "workspace_coding_session_state_check",
      sql`${table.state} = ANY (ARRAY['idle'::text, 'working'::text, 'failed'::text])`,
    ),
    check(
      "workspace_coding_session_space_check",
      sql`${table.space} = ANY (ARRAY['ide'::text, 'system'::text, 'agents'::text])`,
    ),
    check(
      "workspace_coding_session_session_id_check",
      sql`(${table.opencodeSessionId} ~~ 'ses%'::text) AND (length(${table.opencodeSessionId}) <= 200)`,
    ),
  ],
);
