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
import { authUser } from "./auth";
import { kabiroSchema } from "./namespaces";
import { project } from "./projects";
import { ticket } from "./tickets";

export type WorkspaceKind = "personal" | "ticket" | "staging";
export type WorkspaceState = "starting" | "ready" | "paused" | "stopped" | "failed";

export type WorkspaceSpec = {
  connectorURL: string;
  publicOrigin?: string | null;
  egressHosts: string[];
  openRegistryEgress?: boolean;
  workerSelector: Record<string, string>;
  branch?: string | null;
  environment?: {
    environment: "development" | "main-preview";
    version: number;
    secretKey: string | null;
  } | null;
  projectTemplate?: { path: string; content: string; sha256: string } | null;
  systemContract?: Record<string, unknown> | null;
};

export const workspace = kabiroSchema.table(
  "workspace",
  {
    id: uuid("id").primaryKey().notNull(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => project.id),
    kind: text("kind").$type<WorkspaceKind>().notNull(),
    ownerUserId: uuid("owner_user_id").references(() => authUser.id),
    ticketId: uuid("ticket_id").references(() => ticket.id),
    branch: text("branch").notNull(),
    revision: text("revision").notNull(),
    state: text("state").$type<WorkspaceState>().default("stopped").notNull(),
    failure: text("failure"),
    declaredApps: jsonb("declared_apps").default([]).notNull(),
    atespace: text("atespace").notNull(),
    actorName: text("actor_name").notNull(),
    actorUid: uuid("actor_uid"),
    spec: jsonb("spec").$type<WorkspaceSpec | null>(),
    readyAt: timestamp("ready_at", { withTimezone: true }),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => authUser.id),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t): PgTableExtraConfigValue[] => [
    uniqueIndex("workspace_one_personal_uidx")
      .on(t.projectId, t.ownerUserId)
      .where(sql`${t.kind} = 'personal'::text`),
    uniqueIndex("workspace_one_ticket_uidx").on(t.ticketId).where(sql`${t.kind} = 'ticket'::text`),
    index("workspace_project_state_idx").on(t.projectId, t.state),
    unique("workspace_actor_uid_key").on(t.actorUid),
  ],
);

export const workspaceCodingSession = kabiroSchema.table(
  "workspace_coding_session",
  {
    id: uuid("id").primaryKey().notNull(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
    title: text("title").default("").notNull(),
    opencodeSessionId: text("opencode_session_id").notNull(),
    state: text("state").$type<"idle" | "working" | "failed">().default("idle").notNull(),
    activePromptId: text("active_prompt_id"),
    modelId: text("model_id"),
    modelConnection: jsonb("model_connection"),
    codingReasoning: text("coding_reasoning"),
    lastError: text("last_error"),
    lastCheckpointTree: text("last_checkpoint_tree"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t): PgTableExtraConfigValue[] => [
    index("workspace_coding_session_workspace_idx").on(t.workspaceId, t.updatedAt),
    foreignKey({
      columns: [t.workspaceId],
      foreignColumns: [workspace.id],
      name: "workspace_coding_session_workspace_id_fkey",
    }).onDelete("cascade"),
  ],
);
