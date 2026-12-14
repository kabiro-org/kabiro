import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  foreignKey,
  index,
  jsonb,
  type PgTableExtraConfigValue,
  primaryKey,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import type { DesktopBackgroundKey } from "#domain/interface";
import type { SetupInspectionOutput } from "#domain/project";
import type { ExecutionPolicy, MemberSpendingCapRecord } from "#domain/usage";
import { authUser } from "./auth";
import { kabiroSchema } from "./namespaces";

export type SetupInspectionRecord = {
  id: string;
  projectId: string;
  sourceCommit: string;
  state:
    | "inspecting"
    | "complete"
    | "proposal"
    | "failed"
    | "confirming"
    | "confirmed"
    | "superseded";
  output: unknown;
  failure: string | null;
  modelId: string | null;
  connectionId: string | null;
  connectionVersion: number | null;
  parentId: string | null;
  answers: Record<string, string>;
  context?: { question: string; answer: string }[];
  previousProposal?: SetupInspectionOutput | null;
  configurationFeedback?: string | null;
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

type ProjectLearningPolicyEntry = {
  enabled: boolean;
  version: number;
  updatedBy: string;
  updatedAt: string;
};

type ProjectLearningPolicyMap = Record<string, ProjectLearningPolicyEntry>;

type ProjectLearningReviewRequest = {
  id: string;
  actorId: string;
  ownerId: string | null;
  developerOnly: boolean;
  cases: number;
  requestedAt: string;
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
  state: "pending" | "active" | "revoking" | "revoked" | "uncertain";
  name: string;
  scope: "git" | "packages" | "publish";
  username: string;
  secretKey: string;
  createdBy: string | null;
  releaseId: string | null;
  replacesId: string | null;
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
    createdBy: uuid("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    desktopBackgroundKey: text("desktop_background_key")
      .$type<DesktopBackgroundKey>()
      .default("seaport-at-sunrise")
      .notNull(),
    otelTopology: jsonb("otel_topology").$type<Record<string, unknown>>(),
    deliveryQueueChangeId: uuid("delivery_queue_change_id"),
    stagingPreview: jsonb("staging_preview").$type<ProjectStagingPreview | null>(),
    learningPolicy: jsonb("learning_policy").$type<ProjectLearningPolicyMap | null>(),
    learningReviewRequests: jsonb("learning_review_requests")
      .$type<ProjectLearningReviewRequest[]>()
      .default([])
      .notNull(),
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
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      columns: [table.createdBy],
      foreignColumns: [authUser.id],
      name: "project_created_by_fkey",
    }),
    unique("project_slug_key").on(table.slug),
    unique("project_delivery_queue_change_id_key").on(table.deliveryQueueChangeId),
    check(
      "project_actor_template_path_check",
      sql`(${table.actorTemplatePath} <> ''::text) AND (${table.actorTemplatePath} !~ '(^/|(^|/)\\.\\.(/|$))'::text)`,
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
    spendingCap: jsonb("spending_cap").$type<MemberSpendingCapRecord | null>(),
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
  ],
);
