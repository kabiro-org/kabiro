import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  type PgTableExtraConfigValue,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type { DesktopBackgroundKey } from "#domain/interface/background";
import type { SetupTask } from "#domain/project/setup";
import { authUser } from "./auth";
import { kabiroSchema } from "./namespaces";

export type ProjectDeliveryPolicy = {
  id: string;
  active: boolean;
  delegatedBy: string;
  createdBy: string;
  revokedAt: string | null;
  revokedCommandId: string | null;
  revokedBy: string | null;
};

export type ProjectStagingPreview = {
  state: "pending" | "attached";
  revision: string;
  runtimeAttemptId: string | null;
};

export type ProjectLearningPolicyEntry = {
  enabled: boolean;
  automaticSkills: boolean;
  version: number;
  updatedBy: string;
  updatedAt: string;
};

export type ProjectLearningPolicyMap = Record<string, ProjectLearningPolicyEntry>;

export const project = kabiroSchema.table(
  "project",
  {
    id: uuid("id").primaryKey().notNull(),
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    repositoryUrl: text("repository_url").notNull(),
    defaultBranch: text("default_branch").notNull(),
    actorTemplatePath: text("actor_template_path").notNull(),
    createdBy: uuid("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    desktopBackgroundKey: text("desktop_background_key")
      .$type<DesktopBackgroundKey>()
      .default("seaport-at-sunrise")
      .notNull(),
    systemLayout: jsonb("system_layout").$type<Record<string, unknown>>(),
    otelTopology: jsonb("otel_topology").$type<Record<string, unknown>>(),
    deliveryPolicy: jsonb("delivery_policy").$type<ProjectDeliveryPolicy | null>(),
    deliveryPolicyVersion: integer("delivery_policy_version").default(0).notNull(),
    deliveryQueueChangeId: uuid("delivery_queue_change_id"),
    stagingPreview: jsonb("staging_preview").$type<ProjectStagingPreview | null>(),
    learningPolicy: jsonb("learning_policy").$type<ProjectLearningPolicyMap | null>(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      columns: [table.createdBy],
      foreignColumns: [authUser.id],
      name: "project_created_by_fkey",
    }),
    unique("project_slug_key").on(table.slug),
    unique("project_delivery_queue_change_id_key").on(table.deliveryQueueChangeId),
    check(
      "project_default_branch_check",
      sql`(length(${table.defaultBranch}) >= 1) AND (length(${table.defaultBranch}) <= 200)`,
    ),
    check(
      "project_desktop_background_key_check",
      sql`${table.desktopBackgroundKey} = ANY (ARRAY['seaport-at-sunrise'::text, 'the-harvesters'::text, 'vesuvius-from-portici'::text, 'gulf-of-marseille'::text, 'grand-canal-venice'::text, 'keelmen-by-moonlight'::text])`,
    ),
    check(
      "project_actor_template_path_check",
      sql`(${table.actorTemplatePath} <> ''::text) AND (${table.actorTemplatePath} !~ '(^/|(^|/)\\.\\.(/|$))'::text)`,
    ),
    check(
      "project_name_check",
      sql`(length(${table.name}) >= 1) AND (length(${table.name}) <= 200)`,
    ),
    check("project_slug_check", sql`${table.slug} ~ '^[a-z][a-z0-9-]{1,62}$'::text`),
    check(
      "project_delivery_policy_check",
      sql`${table.deliveryPolicy} IS NULL OR jsonb_typeof(${table.deliveryPolicy}) = 'object'::text`,
    ),
    check("project_delivery_policy_version_check", sql`${table.deliveryPolicyVersion} >= 0`),
    check(
      "project_staging_preview_check",
      sql`${table.stagingPreview} IS NULL OR (jsonb_typeof(${table.stagingPreview}) = 'object'::text AND (${table.stagingPreview}->>'state') = ANY (ARRAY['pending'::text, 'attached'::text]))`,
    ),
    check(
      "project_learning_policy_check",
      sql`${table.learningPolicy} IS NULL OR jsonb_typeof(${table.learningPolicy}) = 'object'::text`,
    ),
  ],
);

export const projectMembership = kabiroSchema.table(
  "project_membership",
  {
    projectId: uuid("project_id").notNull(),
    userId: uuid("user_id").notNull(),
    role: text("role").$type<"developer" | "product-contributor">().notNull(),
    updatedBy: uuid("updated_by").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    manageProject: boolean("manage_project").default(false).notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    index("project_membership_user_idx").using(
      "btree",
      table.userId.asc().nullsLast(),
      table.projectId.asc().nullsLast(),
    ),
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [project.id],
      name: "project_membership_project_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.updatedBy],
      foreignColumns: [authUser.id],
      name: "project_membership_updated_by_fkey",
    }),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [authUser.id],
      name: "project_membership_user_id_fkey",
    }).onDelete("cascade"),
    primaryKey({ columns: [table.projectId, table.userId], name: "project_membership_pkey" }),
    check(
      "project_membership_role_check",
      sql`${table.role} = ANY (ARRAY['product-contributor'::text, 'developer'::text])`,
    ),
  ],
);

export const projectEnvironment = kabiroSchema.table(
  "project_environment",
  {
    projectId: uuid("project_id").notNull(),
    environment: text("environment").$type<"development" | "main-preview">().notNull(),
    version: bigint("version", { mode: "number" }).default(0).notNull(),
    manifest: jsonb("manifest")
      .$type<Record<string, unknown>>()
      .default({ variables: [] })
      .notNull(),
    secretKey: text("secret_key"),
    updatedBy: uuid("updated_by"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    primaryKey({
      columns: [table.projectId, table.environment],
      name: "project_environment_pkey",
    }),
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [project.id],
      name: "project_environment_project_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.updatedBy],
      foreignColumns: [authUser.id],
      name: "project_environment_updated_by_fkey",
    }),
    check(
      "project_environment_environment_check",
      sql`${table.environment} = ANY (ARRAY['development'::text, 'main-preview'::text])`,
    ),
    check("project_environment_version_check", sql`${table.version} >= 0`),
    check(
      "project_environment_manifest_check",
      sql`jsonb_typeof(${table.manifest}) = 'object'::text`,
    ),
  ],
);

export const projectSetupDraft = kabiroSchema.table(
  "project_setup_draft",
  {
    id: uuid("id").primaryKey().defaultRandom().notNull(),
    userId: uuid("user_id").notNull(),
    state: text("state")
      .$type<"draft" | "creating" | "checking" | "failed" | "created">()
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
    uniqueIndex("project_setup_draft_one_active_per_user")
      .using("btree", table.userId.asc().nullsLast())
      .where(sql`${table.completedAt} IS NULL`),
    index("project_setup_draft_user_idx").using(
      "btree",
      table.userId.asc().nullsLast(),
      table.createdAt.desc().nullsFirst(),
    ),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [authUser.id],
      name: "project_setup_draft_user_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.createdBy],
      foreignColumns: [authUser.id],
      name: "project_setup_draft_created_by_fkey",
    }).onDelete("set null"),
    check(
      "project_setup_draft_state_check",
      sql`${table.state} = ANY (ARRAY['draft'::text, 'creating'::text, 'checking'::text, 'failed'::text, 'created'::text])`,
    ),
    check(
      "project_setup_draft_created_completed_check",
      sql`(${table.state} <> 'created'::text) OR (${table.completedAt} IS NOT NULL)`,
    ),
    check(
      "project_setup_draft_payload_check",
      sql`jsonb_typeof(${table.payload}) = 'object'::text`,
    ),
  ],
);

export const projectSetupReadiness = kabiroSchema.table(
  "project_setup_readiness",
  {
    id: uuid("id").primaryKey().defaultRandom().notNull(),
    projectId: uuid("project_id").notNull(),
    task: text("task").$type<SetupTask>().notNull(),
    state: text("state").$type<"pending" | "running" | "ready" | "failed">().notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().default({}).notNull(),
    result: jsonb("result").$type<Record<string, unknown>>(),
    error: text("error"),
    createdBy: uuid("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (table): PgTableExtraConfigValue[] => [
    index("project_setup_readiness_project_id_idx").using(
      "btree",
      table.projectId.asc().nullsLast(),
    ),
    index("project_setup_readiness_created_by_idx").using(
      "btree",
      table.createdBy.asc().nullsLast(),
    ),
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [project.id],
      name: "project_setup_readiness_project_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.createdBy],
      foreignColumns: [authUser.id],
      name: "project_setup_readiness_created_by_fkey",
    }).onDelete("set null"),
    unique("project_setup_readiness_project_id_task_key").on(table.projectId, table.task),
    check(
      "project_setup_readiness_task_check",
      sql`${table.task} = ANY (ARRAY['configuration'::text, 'development-secrets'::text, 'preview-secrets'::text, 'protection'::text, 'hook'::text, 'wiki'::text, 'main-preview'::text])`,
    ),
    check(
      "project_setup_readiness_state_check",
      sql`${table.state} = ANY (ARRAY['pending'::text, 'running'::text, 'ready'::text, 'failed'::text])`,
    ),
    check(
      "project_setup_readiness_payload_check",
      sql`jsonb_typeof(${table.payload}) = 'object'::text`,
    ),
  ],
);
