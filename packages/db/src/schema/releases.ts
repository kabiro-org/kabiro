import { sql } from "drizzle-orm";
import {
  bigint,
  index,
  jsonb,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { authUser } from "./auth";
import { kabiroSchema } from "./namespaces";
import { project } from "./projects";

export const projectRelease = kabiroSchema.table(
  "project_release",
  {
    id: uuid("id").primaryKey().notNull(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => project.id, { onDelete: "cascade" }),
    commandId: uuid("command_id").notNull(),
    version: text("version").notNull(),
    commitSha: text("commit_sha").notNull(),
    contract: jsonb("contract"),
    notes: text("notes").notNull(),
    state: text("state")
      .$type<
        "pending" | "dispatching" | "running" | "checking" | "publishing" | "published" | "failed"
      >()
      .default("pending")
      .notNull(),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => authUser.id),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    runId: bigint("run_id", { mode: "number" }),
    runUrl: text("run_url"),
    releaseUrl: text("release_url"),
    artifacts: jsonb("artifacts").default([]).notNull(),
    attempt: jsonb("attempt").$type<Record<string, unknown> | null>(),
    failure: text("failure"),
  },
  (t) => [
    uniqueIndex("project_release_one_active")
      .on(t.projectId)
      .where(
        sql`${t.state} = ANY (ARRAY['pending'::text, 'dispatching'::text, 'running'::text, 'checking'::text, 'publishing'::text]) AND ${t.endedAt} IS NULL`,
      ),
    index("project_release_active_attempt_idx")
      .on(t.id)
      .where(sql`${t.attempt} IS NOT NULL AND (${t.attempt}->>'completedAt') IS NULL`),
    index("project_release_project_published_idx").on(t.projectId, t.publishedAt, t.id),
    unique("project_release_project_id_version_key").on(t.projectId, t.version),
    unique("project_release_command_id_key").on(t.commandId),
  ],
);

export const projectReleaseGrant = kabiroSchema.table(
  "project_release_grant",
  {
    id: uuid("id").primaryKey().notNull(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => project.id, { onDelete: "cascade" }),
    activeKey: text("active_key"),
    state: text("state").$type<"pending" | "active" | "revoking" | "revoked">().notNull(),
    name: text("name").notNull(),
    scope: text("scope").$type<"git" | "packages" | "publish">().notNull(),
    username: text("username").notNull(),
    secretKey: text("secret_key").notNull(),
    createdBy: uuid("created_by").references(() => authUser.id),
    releaseId: uuid("release_id").references(() => projectRelease.id, { onDelete: "cascade" }),
    tokenId: bigint("token_id", { mode: "number" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index("project_release_grant_project_idx").on(t.projectId, t.createdAt),
    uniqueIndex("project_release_grant_active_key_uidx")
      .on(t.projectId, t.activeKey)
      .where(sql`${t.activeKey} IS NOT NULL`),
  ],
);
