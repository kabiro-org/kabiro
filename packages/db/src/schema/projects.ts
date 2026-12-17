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
  id: string;
  projectId: string;
  sourceCommit: string;
  state: "complete" | "failed";
  failure: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
};

export type SetupStateRecord = {
  repositoryIntent?: Record<string, unknown> | null;
  inspection?: SetupInspectionRecord | null;
  [key: string]: unknown;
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

export type ProjectEnvironmentsMap = Partial<
  Record<"development" | "main-preview", ProjectEnvironmentRecord>
>;

type ProjectStagingPreview = {
  state: "pending" | "attached";
  revision: string;
  runtimeAttemptId: string | null;
};

export type ProjectSetupReadinessEntry = {
  id: string;
  state: "pending" | "running" | "ready" | "failed";
  payload: Record<string, unknown>;
  result: Record<string, unknown> | null;
  error: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
};

export type ReleaseAccessGrantRecord = {
  id: string;
  activeKey: string | null;
  state: "pending" | "active" | "revoking" | "revoked";
  name: string;
  scope: "git" | "packages" | "publish";
  username: string;
  secretKey: string;
  createdBy: string | null;
  releaseId: string | null;
  tokenId: number | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  revokedAt: string | null;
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
    deliveryQueueChangeId: uuid("delivery_queue_change_id"),
    stagingPreview: jsonb("staging_preview").$type<ProjectStagingPreview | null>(),
    setupReadiness: jsonb("setup_readiness")
      .$type<Record<string, ProjectSetupReadinessEntry>>()
      .default({})
      .notNull(),
    setupState: jsonb("setup_state").$type<SetupStateRecord>().default({}).notNull(),
    knowledgeState: jsonb("knowledge_state").$type<Record<string, unknown>>().default({}).notNull(),
    releaseGrants: jsonb("release_grants")
      .$type<ReleaseAccessGrantRecord[]>()
      .default([])
      .notNull(),
    executionPolicy: jsonb("execution_policy").$type<ProjectExecutionPolicyRecord | null>(),
    environments: jsonb("environments").$type<ProjectEnvironmentsMap>().default({}).notNull(),
  },
  (t) => [
    unique("project_slug_key").on(t.slug),
    unique("project_delivery_queue_change_id_key").on(t.deliveryQueueChangeId),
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
