import { sql } from "drizzle-orm";
import {
  bigint,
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
import { authUser } from "./auth";
import { agentTurn } from "./coding";
import { change, verification } from "./delivery";
import type { IsolatedRuntimeKind, RuntimeAttemptState } from "./enums";
import { kabiroSchema } from "./namespaces";
import { project } from "./projects";
import { developmentWorkspace } from "./workspace";

export type RuntimeComputeWaitReason =
  | "compute-capacity"
  | "accounting-incomplete"
  | "coding-budget-used";

export type RuntimeActorObservation = {
  state: string;
  version: string;
  hasWorkerAssignment: boolean;
  crashMessage?: string | null;
  lastAssignedGeneration?: number;
  pauseSnapshot?: {
    uuid: string;
    generation: number;
    state: "SNAPSHOT_STORAGE_STATE_PENDING" | "SNAPSHOT_STORAGE_STATE_COMPLETED";
    snapshotUri: string;
  } | null;
};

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
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    observation: jsonb("observation").$type<RuntimeActorObservation | null>(),
    meta: jsonb("meta").$type<RuntimeAttemptMeta>().default({}).notNull(),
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
  ],
);

export const browserSession = kabiroSchema.table(
  "browser_session",
  {
    id: uuid("id").primaryKey().notNull(),
    runtimeAttemptId: uuid("runtime_attempt_id").notNull(),
    projectId: uuid("project_id").notNull(),
    turnId: uuid("turn_id").notNull(),
    changeId: uuid("change_id").notNull(),
    generation: bigint("generation", { mode: "number" }).notNull(),
    agentSessionId: text("agent_session_id").notNull(),
    ownerId: text("owner_id").notNull(),
    ordinal: integer("ordinal").notNull(),
    state: text("state").$type<"intended" | "active" | "closing" | "closed">().notNull(),
    meta: jsonb("meta").$type<BuildBrowserSessionMeta>().default({}).notNull(),
    native: jsonb("native").$type<BuildBrowserNativeState | null>(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      columns: [table.runtimeAttemptId],
      foreignColumns: [runtimeAttempt.id],
      name: "browser_session_runtime_attempt_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [project.id],
      name: "browser_session_project_id_fkey",
    }),
    foreignKey({
      columns: [table.turnId],
      foreignColumns: [agentTurn.id],
      name: "browser_session_turn_id_fkey",
    }),
    foreignKey({
      columns: [table.changeId],
      foreignColumns: [change.id],
      name: "browser_session_change_id_fkey",
    }),
    unique("browser_session_turn_owner_ordinal_key").on(table.turnId, table.ownerId, table.ordinal),
    uniqueIndex("browser_session_one_open_per_turn_owner_uidx")
      .on(table.turnId, table.ownerId)
      .where(sql`${table.state} <> 'closed'::text`),
    index("browser_session_attempt_state_idx").on(table.runtimeAttemptId, table.state),
    index("browser_session_change_open_idx")
      .on(table.changeId)
      .where(sql`${table.state} <> 'closed'::text`),
    index("browser_session_open_native_idx")
      .on(table.projectId)
      .where(sql`${table.native} IS NOT NULL AND (${table.native}->>'actorDeletedAt') IS NULL`),
    check(
      "browser_session_state_check",
      sql`${table.state} = ANY (ARRAY['intended'::text, 'active'::text, 'closing'::text, 'closed'::text])`,
    ),
    check("browser_session_meta_object_check", sql`jsonb_typeof(${table.meta}) = 'object'::text`),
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
      "substrate_provision_attempt_check",
      sql`(${table.kind} = 'workspace'::text) = (${table.runtimeAttemptId} IS NULL)`,
    ),
    check(
      "substrate_provision_project_check",
      sql`(${table.kind} = ANY (ARRAY['staging'::text, 'publication'::text])) = (${table.projectId} IS NOT NULL)`,
    ),
  ],
);
