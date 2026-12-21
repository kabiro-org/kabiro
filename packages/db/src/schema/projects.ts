import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  primaryKey,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import type { DesktopBackgroundKey } from "#domain/interface";
import type { ExecutionPolicy } from "#domain/usage";
import { authUser } from "./auth";
import { kabiroSchema } from "./namespaces";

export type ProjectExecutionPolicyRecord = {
  version: number;
  policy: ExecutionPolicy;
  updatedBy: string;
  updatedAt: string;
};

type ProjectEnvironmentRecord = {
  version: number;
  manifest: Record<string, unknown>;
  secretKey: string | null;
  updatedBy: string | null;
  updatedAt: string;
};

type ProjectEnvironmentsMap = Partial<
  Record<"development" | "main-preview", ProjectEnvironmentRecord>
>;

export const project = kabiroSchema.table(
  "project",
  {
    id: uuid("id").primaryKey().notNull(),
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    repositoryUrl: text("repository_url").notNull(),
    defaultBranch: text("default_branch").notNull(),
    actorTemplatePath: text("actor_template_path").notNull(),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => authUser.id),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    desktopBackgroundKey: text("desktop_background_key")
      .$type<DesktopBackgroundKey>()
      .default("seaport-at-sunrise")
      .notNull(),
    otelTopology: jsonb("otel_topology").$type<Record<string, unknown>>(),
    stagingWorkspaceId: uuid("staging_workspace_id"),
    repositoryKind: text("repository_kind").$type<"starter" | "import">(),
    configurationReady: boolean("configuration_ready"),
    protectionReady: boolean("protection_ready").default(false).notNull(),
    devSecretsReady: boolean("dev_secrets_ready").default(false).notNull(),
    previewSecretsReady: boolean("preview_secrets_ready").default(false).notNull(),
    inspectionCommitSha: text("inspection_commit_sha"),
    inspectionState: text("inspection_state").$type<"complete" | "failed">(),
    inspectionFailure: text("inspection_failure"),
    wikiHookState: text("wiki_hook_state").$type<"ready" | "failed">(),
    wikiHookUrl: text("wiki_hook_url"),
    wikiHookId: integer("wiki_hook_id"),
    wikiLastCommitSha: text("wiki_last_commit_sha"),
    wikiGenerationId: uuid("wiki_generation_id"),
    wikiGenerationState: text("wiki_generation_state").$type<
      "pending" | "running" | "succeeded" | "failed"
    >(),
    wikiGeneration: jsonb("wiki_generation").$type<Record<string, unknown> | null>(),
    executionPolicy: jsonb("execution_policy").$type<ProjectExecutionPolicyRecord | null>(),
    environments: jsonb("environments").$type<ProjectEnvironmentsMap>().default({}).notNull(),
  },
  (t) => [
    unique("project_slug_key").on(t.slug),
    check(
      "project_actor_template_path_check",
      sql`(${t.actorTemplatePath} <> ''::text) AND (${t.actorTemplatePath} !~ '(^/|(^|/)\\.\\.(/|$))'::text)`,
    ),
  ],
);

export const projectMembership = kabiroSchema.table(
  "project_membership",
  {
    projectId: uuid("project_id")
      .notNull()
      .references(() => project.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => authUser.id, { onDelete: "cascade" }),
    role: text("role").$type<"developer" | "product-contributor">().notNull(),
    updatedBy: uuid("updated_by")
      .notNull()
      .references(() => authUser.id),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    manageProject: boolean("manage_project").default(false).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.userId], name: "project_membership_pkey" }),
    index("project_membership_user_idx").on(t.userId, t.projectId),
  ],
);
