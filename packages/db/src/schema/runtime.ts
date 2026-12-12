import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  foreignKey,
  index,
  jsonb,
  type PgTableExtraConfigValue,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { authUser } from "./auth";
import { change, verification } from "./delivery";
import type { IsolatedRuntimeKind, RuntimeAttemptState } from "./enums";
import { kabiroSchema } from "./namespaces";
import { project } from "./projects";
import { developmentWorkspace } from "./workspace";

export type RuntimeComputeWaitReason =
  | "compute-capacity"
  | "accounting-incomplete"
  | "coding-budget-used"
  | "finish-reserve-used";

export type BuildBrowserSessionMeta = {
  createConfirmedAt?: string | null;
  cleanupIntendedAt?: string | null;
  cleanupConfirmedAt?: string | null;
  outcomeSummary?: string | null;
  inspectionContext?: Record<string, unknown> | null;
  reopenAllowed?: boolean;
};

export type BuildBrowserNativeState = {
  state: "intended" | "active" | "closed";
  atespace: string;
  actorName: string;
  cpuMilli: number;
  memoryMiB: number;
  reservedCpuMilli?: number;
  reservedMemoryMiB?: number;
  intent: Record<string, unknown>;
  templateAttemptedAt: string | null;
  templateUid: string | null;
  templateVersion: string | null;
  actorAttemptedAt: string | null;
  actorUid: string | null;
  resumeAttemptedAt: string | null;
  resumeConfirmedAt: string | null;
  connectAttemptedAt: string | null;
  actorDeletedAt: string | null;
  templateDeletedAt: string | null;
  oomCrashed?: boolean;
  completedAt?: string | null;
};

export type BuildBrowserSessionRecord = {
  id: string;
  turnId: string;
  changeId: string;
  generation: number;
  agentSessionId: string;
  ownerId: string;
  ordinal: number;
  state: "intended" | "active" | "closing" | "closed";
  createdAt: string;
  meta: BuildBrowserSessionMeta;
  native?: BuildBrowserNativeState | null;
};

export type RuntimeAttemptMeta = {
  parentConnectorTokenHash?: string | null;
  createIntendedAt?: string | null;
  actorName?: string | null;
  bindingIntent?: Record<string, unknown> | null;
  createAttemptedAt?: string | null;
  createRejected?: boolean;
  checkpoint?: Record<string, unknown> | null;
  environmentIntent?: Record<string, unknown> | null;
  computeWaitReason?: string | null;
};

export const runtimeAttempt = kabiroSchema.table(
  "runtime_attempt",
  {
    id: uuid("id").primaryKey().notNull(),
    projectId: uuid("project_id").notNull(),
    changeId: uuid("change_id"),
    workspaceId: uuid("workspace_id"),
    generation: bigint("generation", { mode: "number" }).notNull(),
    revision: text("revision").notNull(),
    state: text("state").$type<RuntimeAttemptState>().notNull(),
    stopIntendedAt: timestamp("stop_intended_at", { withTimezone: true }),
    failure: text("failure"),
    declaredApps: jsonb("declared_apps").default([]).notNull(),
    createdBy: uuid("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    isolatedKind: text("isolated_kind").$type<IsolatedRuntimeKind>(),
    verificationId: uuid("verification_id"),
    readyAt: timestamp("ready_at", { withTimezone: true }),
    appReadyAt: jsonb("app_ready_at").default({}).notNull(),
    atespace: text("atespace"),
    actorUid: uuid("actor_uid"),
    deleteIntendedAt: timestamp("delete_intended_at", { withTimezone: true }),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    observation: jsonb("observation"),
    meta: jsonb("meta").$type<RuntimeAttemptMeta>().default({}).notNull(),
    browserSessions: jsonb("browser_sessions")
      .$type<BuildBrowserSessionRecord[]>()
      .default([])
      .notNull(),
    previewDesktop: jsonb("preview_desktop").$type<Record<string, unknown> | null>(),
  },
  (table): PgTableExtraConfigValue[] => [
    index("runtime_attempt_active_isolated_idx")
      .using(
        "btree",
        table.projectId.asc().nullsLast(),
        table.isolatedKind.asc().nullsLast(),
        table.state.asc().nullsLast(),
      )
      .where(
        sql`((${table.isolatedKind} IS NOT NULL) AND (${table.state} = ANY (ARRAY['create-intended'::text, 'starting'::text, 'ready'::text, 'stop-intended'::text, 'stopping'::text, 'cleanup-failed'::text])))`,
      ),
    uniqueIndex("runtime_attempt_change_generation_uidx")
      .using("btree", table.changeId.asc().nullsLast(), table.generation.asc().nullsLast())
      .where(sql`(${table.changeId} IS NOT NULL)`),
    uniqueIndex("runtime_attempt_one_active_per_change")
      .using("btree", table.changeId.asc().nullsLast())
      .where(
        sql`((${table.changeId} IS NOT NULL) AND (${table.state} <> ALL (ARRAY['stopped'::text, 'failed'::text])))`,
      ),
    uniqueIndex("runtime_attempt_one_active_per_workspace")
      .using("btree", table.workspaceId.asc().nullsLast())
      .where(
        sql`((${table.workspaceId} IS NOT NULL) AND (${table.state} <> ALL (ARRAY['stopped'::text, 'failed'::text])))`,
      ),
    uniqueIndex("runtime_attempt_workspace_generation_uidx")
      .using("btree", table.workspaceId.asc().nullsLast(), table.generation.asc().nullsLast())
      .where(sql`(${table.workspaceId} IS NOT NULL)`),
    uniqueIndex("runtime_attempt_atespace_uidx")
      .on(table.atespace)
      .where(sql`${table.atespace} LIKE 'fa-%'`),
    index("runtime_attempt_state_updated_at_idx").on(table.state, table.updatedAt),
    index("runtime_attempt_project_created_at_idx").on(table.projectId, table.createdAt),
    index("runtime_attempt_browser_sessions_gin_idx").using("gin", table.browserSessions),
    index("runtime_attempt_active_browser_idx")
      .on(table.id)
      .where(sql`${table.browserSessions} <> '[]'::jsonb`),
    index("runtime_attempt_preview_desktop_idx")
      .on(table.id)
      .where(sql`${table.previewDesktop} IS NOT NULL`),
    foreignKey({
      columns: [table.changeId, table.projectId],
      foreignColumns: [change.id, change.projectId],
      name: "runtime_attempt_change_project_fk",
    }),
    foreignKey({
      columns: [table.createdBy],
      foreignColumns: [authUser.id],
      name: "runtime_attempt_created_by_fkey",
    }),
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [project.id],
      name: "runtime_attempt_project_id_fkey",
    }),
    foreignKey({
      columns: [table.verificationId],
      foreignColumns: [verification.id],
      name: "runtime_attempt_verification_id_fkey",
    }),
    foreignKey({
      columns: [table.workspaceId, table.changeId],
      foreignColumns: [developmentWorkspace.id, developmentWorkspace.changeId],
      name: "runtime_attempt_workspace_change_fk",
    }),
    foreignKey({
      columns: [table.workspaceId, table.projectId],
      foreignColumns: [developmentWorkspace.id, developmentWorkspace.projectId],
      name: "runtime_attempt_workspace_project_fk",
    }),
    unique("runtime_attempt_id_change_id_key").on(table.id, table.changeId),
    unique("runtime_attempt_verification_identity_unique").on(table.id, table.verificationId),
    unique("runtime_attempt_actor_uid_key").on(table.actorUid),
    check(
      "runtime_attempt_binding_delete_check",
      sql`(${table.deletedAt} IS NULL) OR (${table.deleteIntendedAt} IS NOT NULL)`,
    ),
    check("runtime_attempt_generation_check", sql`${table.generation} > 0`),
    check(
      "runtime_attempt_state_check",
      sql`${table.state} IN ('create-intended', 'starting', 'ready', 'stop-intended', 'stopping', 'stopped', 'cleanup-failed', 'failed', 'pausing', 'paused', 'resuming')`,
    ),
    check(
      "runtime_attempt_isolated_kind_check",
      sql`(${table.isolatedKind} IS NULL) OR (${table.isolatedKind} IN ('staging', 'verification', 'publication'))`,
    ),
    check(
      "runtime_attempt_native_owner",
      sql`(
        (${table.workspaceId} IS NOT NULL AND ${table.isolatedKind} IS NULL AND ${table.verificationId} IS NULL)
        OR (${table.workspaceId} IS NULL AND ${table.changeId} IS NULL AND (
          (${table.isolatedKind} = 'verification'::text AND ${table.verificationId} IS NOT NULL)
          OR (${table.isolatedKind} = ANY (ARRAY['staging'::text, 'publication'::text]) AND ${table.verificationId} IS NULL)
        ))
      ) IS TRUE`,
    ),
    check("runtime_attempt_meta_object_check", sql`jsonb_typeof(${table.meta}) = 'object'::text`),
    check(
      "runtime_attempt_browser_sessions_array_check",
      sql`jsonb_typeof(${table.browserSessions}) = 'array'::text`,
    ),
    check(
      "runtime_attempt_preview_desktop_object_check",
      sql`(${table.previewDesktop} IS NULL) OR (jsonb_typeof(${table.previewDesktop}) = 'object'::text)`,
    ),
  ],
);

export type SubstrateProvisionResourceState = {
  attemptedAt?: string | null;
  rejected?: boolean;
  value?: Record<string, unknown> | null;
};

export type SubstrateProvisionResources = {
  atespace?: SubstrateProvisionResourceState;
  policy?: SubstrateProvisionResourceState;
  template?: SubstrateProvisionResourceState;
};

export const substrateProvision = kabiroSchema.table(
  "substrate_provision",
  {
    ownerId: uuid("owner_id").notNull(),
    kind: text("kind").$type<"workspace" | "verification" | "staging" | "publication">().notNull(),
    generation: bigint("generation", { mode: "number" }).default(1).notNull(),
    projectId: uuid("project_id"),
    runtimeAttemptId: uuid("runtime_attempt_id"),
    intent: jsonb("intent").notNull(),
    resources: jsonb("resources").$type<SubstrateProvisionResources>().default({}).notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [project.id],
      name: "substrate_provision_project_id_fkey",
    }),
    primaryKey({
      columns: [table.ownerId, table.kind, table.generation],
      name: "substrate_provision_pkey",
    }),
    unique("substrate_provision_runtime_attempt_id_key").on(table.runtimeAttemptId),
    check(
      "substrate_provision_kind_check",
      sql`${table.kind} = ANY (ARRAY['workspace'::text, 'verification'::text, 'staging'::text, 'publication'::text])`,
    ),
    check(
      "substrate_provision_generation_check",
      sql`(${table.generation} > 0) AND (${table.generation} <= '9007199254740991'::bigint)`,
    ),
    check(
      "substrate_provision_attempt_check",
      sql`(${table.kind} = 'workspace'::text) = (${table.runtimeAttemptId} IS NULL)`,
    ),
    check(
      "substrate_provision_project_check",
      sql`(${table.kind} = ANY (ARRAY['staging'::text, 'publication'::text])) = (${table.projectId} IS NOT NULL)`,
    ),
    check(
      "substrate_provision_publication_generation_check",
      sql`(${table.kind} <> 'publication'::text) OR (${table.generation} = 1)`,
    ),
    check(
      "substrate_provision_promotion_check",
      sql`((${table.intent} ->> 'promotionID'::text) IS NULL) OR ((${table.kind} = 'staging'::text) AND (${table.generation} = 1))`,
    ),
    check(
      "substrate_provision_declaration_check",
      sql`((${table.kind} <> 'staging'::text) OR (jsonb_typeof((${table.intent} -> 'declaration'::text)) = 'object'::text))
        AND ((${table.kind} <> 'publication'::text) OR (${table.intent} -> 'declaration'::text) IS NULL OR (${table.intent} -> 'declaration'::text) = 'null'::jsonb)`,
    ),
  ],
);
