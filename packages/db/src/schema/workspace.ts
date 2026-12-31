import { sql } from "drizzle-orm";
import type { CodingAdmission } from "#domain/agent-execution";
import {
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

export type WorkspaceKind = "personal" | "ticket" | "staging" | "verification" | "publication";
export type WorkspaceSpec = {
  environment?: {
    environment: "development" | "main-preview";
    version: number;
    secretKey: string | null;
  } | null;
  systemContract?: Record<string, unknown> | null;
  // Server-authored from the primary default branch, never from a Ticket/PR revision.
  approvedCompanionProjectSlugs?: string[];
};

export const workspace = kabiroSchema.table(
  "workspace",
  {
    id: uuid("id").primaryKey().notNull(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => project.id, { onDelete: "cascade" }),
    kind: text("kind").$type<WorkspaceKind>().notNull(),
    ownerUserId: uuid("owner_user_id").references(() => authUser.id),
    ticketId: uuid("ticket_id").references(() => ticket.id, { onDelete: "set null" }),
    branch: text("branch").notNull(),
    revision: text("revision").notNull(),
    atespace: text("atespace").notNull(),
    actorName: text("actor_name").notNull(),
    actorUid: uuid("actor_uid"),
    spec: jsonb("spec").$type<WorkspaceSpec | null>(),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => authUser.id),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t): PgTableExtraConfigValue[] => [
    index("workspace_project_created_idx").on(t.projectId, t.createdAt),
    index("workspace_active_actor_idx")
      .on(t.projectId, t.createdAt)
      .where(sql`${t.actorUid} IS NOT NULL`),
    uniqueIndex("workspace_one_personal_uidx")
      .on(t.projectId, t.ownerUserId)
      .where(sql`${t.kind} = 'personal'::text`),
    uniqueIndex("workspace_one_ticket_uidx").on(t.ticketId).where(sql`${t.kind} = 'ticket'::text`),
    index("workspace_ticket_fk_idx").on(t.ticketId),
    unique("workspace_actor_uid_key").on(t.actorUid),
  ],
);

export type WorkspaceSessionTranscript = {
  readonly messages: readonly Record<string, unknown>[];
  readonly archivedAt: string;
};

export const workspaceCodingSession = kabiroSchema.table(
  "workspace_coding_session",
  {
    id: uuid("id").primaryKey().notNull(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspace.id, { onDelete: "cascade" }),
    // Used only when the native session is offline or has not been created yet.
    offlineTitle: text("offline_title").default("").notNull(),
    opencodeSessionId: text("opencode_session_id").notNull(),
    admission: jsonb("admission").$type<CodingAdmission>(),
    // Compact bounded snapshot (<=40 truncated messages, kept for newest 20 sessions) so
    // Personal Coding chats stay readable offline and across Workspace rebuilds without DB bloat.
    transcript: jsonb("transcript").$type<WorkspaceSessionTranscript | null>(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t): PgTableExtraConfigValue[] => [
    index("workspace_coding_session_workspace_idx").on(t.workspaceId, t.updatedAt, t.id),
    index("workspace_coding_session_admission_idx").on(t.id).where(sql`${t.admission} IS NOT NULL`),
  ],
);
