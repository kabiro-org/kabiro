import { sql } from "drizzle-orm";
import {
  check,
  foreignKey,
  index,
  jsonb,
  type PgTableExtraConfigValue,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type { DevelopmentWorkspaceKind } from "#domain/workspace";
import { authUser } from "./auth";
import { change } from "./delivery";
import { kabiroSchema } from "./namespaces";
import { project } from "./projects";
import { runtimeAttempt } from "./runtime";
import { ticket } from "./tickets";

export const developmentWorkspace = kabiroSchema.table(
  "development_workspace",
  {
    id: uuid("id").primaryKey().notNull(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => project.id),
    kind: text("kind").$type<DevelopmentWorkspaceKind>().notNull(),
    ownerUserId: uuid("owner_user_id").references(() => authUser.id),
    ticketId: uuid("ticket_id").references(() => ticket.id),
    changeId: uuid("change_id").references(() => change.id),
    sourceBranch: text("source_branch").notNull(),
    sourceRevision: text("source_revision").notNull(),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => authUser.id),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t): PgTableExtraConfigValue[] => [
    uniqueIndex("development_workspace_one_per_ticket")
      .on(t.ticketId)
      .where(sql`${t.kind} = 'ticket'::text`),
    uniqueIndex("development_workspace_one_personal_per_user_project")
      .on(t.projectId, t.ownerUserId)
      .where(sql`${t.kind} = 'personal'::text`),
    index("development_workspace_personal_owner_idx")
      .on(t.ownerUserId)
      .where(sql`${t.kind} = 'personal'::text`),
    check(
      "development_workspace_kind_check",
      sql`((${t.kind} = 'personal'::text) AND (${t.ownerUserId} IS NOT NULL) AND (${t.ticketId} IS NULL) AND (${t.changeId} IS NULL)) OR ((${t.kind} = 'ticket'::text) AND (${t.ownerUserId} IS NULL) AND (${t.ticketId} IS NOT NULL) AND (${t.changeId} IS NOT NULL))`,
    ),
  ],
);

export const workspaceCodingSession = kabiroSchema.table(
  "workspace_coding_session",
  {
    id: uuid("id").primaryKey().notNull(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => developmentWorkspace.id, { onDelete: "cascade" }),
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
  (t): PgTableExtraConfigValue[] => [
    index("workspace_coding_session_workspace_space_idx").on(t.workspaceId, t.space, t.updatedAt),
    foreignKey({
      columns: [t.runtimeAttemptId],
      foreignColumns: [runtimeAttempt.id],
      name: "workspace_coding_session_runtime_attempt_id_fkey",
    }).onDelete("set null"),
  ],
);
