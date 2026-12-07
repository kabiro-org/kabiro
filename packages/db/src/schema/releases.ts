import { sql } from "drizzle-orm";
import {
  bigint,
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
import { kabiroSchema } from "./namespaces";
import { project } from "./projects";

export const projectRelease = kabiroSchema.table(
  "project_release",
  {
    id: uuid("id").primaryKey().notNull(),
    projectId: uuid("project_id").notNull(),
    commandId: uuid("command_id").notNull(),
    version: text("version").notNull(),
    commitSha: text("commit_sha").notNull(),
    workflow: text("workflow"),
    contract: jsonb("contract"),
    notes: text("notes").notNull(),
    state: text("state")
      .$type<
        | "pending"
        | "dispatching"
        | "running"
        | "checking"
        | "publishing"
        | "published"
        | "failed"
        | "uncertain"
      >()
      .default("pending")
      .notNull(),
    createdBy: uuid("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    runId: bigint("run_id", { mode: "number" }),
    runUrl: text("run_url"),
    releaseUrl: text("release_url"),
    artifacts: jsonb("artifacts").default([]).notNull(),
    failure: text("failure"),
  },
  (table): PgTableExtraConfigValue[] => [
    uniqueIndex("project_release_one_active")
      .using("btree", table.projectId.asc().nullsLast())
      .where(
        sql`((${table.state} = ANY (ARRAY['pending'::text, 'dispatching'::text, 'running'::text, 'checking'::text, 'publishing'::text, 'uncertain'::text])) AND (${table.endedAt} IS NULL))`,
      ),
    foreignKey({
      columns: [table.createdBy],
      foreignColumns: [authUser.id],
      name: "project_release_created_by_fkey",
    }),
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [project.id],
      name: "project_release_project_id_fkey",
    }),
    unique("project_release_project_id_version_key").on(table.projectId, table.version),
    unique("project_release_command_id_key").on(table.commandId),
    check("project_release_artifacts_check", sql`jsonb_typeof(${table.artifacts}) = 'array'::text`),
    check("project_release_commit_sha_check", sql`${table.commitSha} ~ '^[a-f0-9]{40}$'::text`),
    check(
      "project_release_contract_check",
      sql`(${table.contract} IS NULL) OR (jsonb_typeof(${table.contract}) = 'object'::text)`,
    ),
    check(
      "project_release_state_check",
      sql`${table.state} = ANY (ARRAY['pending'::text, 'dispatching'::text, 'running'::text, 'checking'::text, 'publishing'::text, 'published'::text, 'failed'::text, 'uncertain'::text])`,
    ),
    check(
      "project_release_version_check",
      sql`${table.version} ~ '^(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)$'::text`,
    ),
  ],
);

export const releaseAccessGrant = kabiroSchema.table(
  "release_access_grant",
  {
    id: uuid("id").primaryKey().defaultRandom().notNull(),
    projectId: uuid("project_id").notNull(),
    activeKey: text("active_key"),
    state: text("state")
      .$type<"pending" | "active" | "revoking" | "revoked" | "uncertain">()
      .notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().default({}).notNull(),
    result: jsonb("result").$type<Record<string, unknown>>(),
    error: text("error"),
    createdBy: uuid("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (table): PgTableExtraConfigValue[] => [
    index("release_access_grant_project_idx").using(
      "btree",
      table.projectId.asc().nullsLast(),
      table.createdAt.desc().nullsFirst(),
    ),
    index("release_access_grant_created_by_idx").using("btree", table.createdBy.asc().nullsLast()),
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [project.id],
      name: "release_access_grant_project_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.createdBy],
      foreignColumns: [authUser.id],
      name: "release_access_grant_created_by_fkey",
    }).onDelete("set null"),
    unique("release_access_grant_active_key_key").on(table.activeKey),
    check(
      "release_access_grant_state_check",
      sql`${table.state} = ANY (ARRAY['pending'::text, 'active'::text, 'revoking'::text, 'revoked'::text, 'uncertain'::text])`,
    ),
    check(
      "release_access_grant_payload_check",
      sql`jsonb_typeof(${table.payload}) = 'object'::text`,
    ),
  ],
);
