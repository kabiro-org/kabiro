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
import type { ProvenanceBundle } from "#domain/provenance";
import { authUser } from "./auth";
import { kabiroSchema } from "./namespaces";
import { project } from "./projects";

type ReleaseState = "running" | "published" | "failed";

export const projectRelease = kabiroSchema.table(
  "project_release",
  {
    id: uuid("id").primaryKey().notNull(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => project.id, { onDelete: "cascade" }),
    version: text("version").notNull(),
    commitSha: text("commit_sha").notNull(),
    contract: jsonb("contract"),
    notes: text("notes").notNull(),
    state: text("state").$type<ReleaseState>().default("running").notNull(),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => authUser.id),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    runId: bigint("run_id", { mode: "number" }),
    runUrl: text("run_url"),
    releaseUrl: text("release_url"),
    provenanceBundle: jsonb("provenance_bundle").$type<ProvenanceBundle | null>(),
    runnerId: bigint("runner_id", { mode: "number" }),
    runnerUuid: text("runner_uuid"),
    runnerToken: text("runner_token"),
    jobHandle: text("job_handle"),
    publishUsername: text("publish_username"),
    failure: text("failure"),
  },
  (t) => [
    uniqueIndex("project_release_one_active")
      .on(t.projectId)
      .where(sql`${t.state} = 'running'::text AND ${t.endedAt} IS NULL`),
    index("project_release_project_published_idx").on(t.projectId, t.publishedAt, t.id),
    index("project_release_project_created_idx").on(t.projectId, t.createdAt, t.id),
    unique("project_release_project_id_version_key").on(t.projectId, t.version),
  ],
);
