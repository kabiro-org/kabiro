import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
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

export type SetupInspectionRecord = {
  sourceCommit: string;
  state: "complete" | "failed";
  failure: string | null;
};

export type SetupStateRecord = {
  repositoryIntent?: { kind: "starter" | "import"; state: "committed" } | null;
  inspection?: SetupInspectionRecord | null;
};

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

export type ProjectSetupReadinessEntry = {
  state: "pending" | "running" | "ready" | "failed";
  failure?: string | null;
  operationId?: string | null;
};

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
    setupReadiness: jsonb("setup_readiness")
      .$type<Record<string, ProjectSetupReadinessEntry>>()
      .default({})
      .notNull(),
    setupState: jsonb("setup_state").$type<SetupStateRecord>().default({}).notNull(),
    knowledgeState: jsonb("knowledge_state").$type<Record<string, unknown>>().default({}).notNull(),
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
