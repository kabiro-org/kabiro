import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  type PgTableExtraConfigValue,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { authUser } from "./auth";
import { agentTurn } from "./coding";
import { change, verification } from "./delivery";
import { kabiroSchema } from "./namespaces";
import { project } from "./projects";
import { developmentWorkspace } from "./workspace";

type IsolatedRuntimeKind = "staging" | "verification" | "publication";
export type RuntimeAttemptState = "starting" | "ready" | "paused" | "stopped" | "failed";
type RuntimeComputeWaitReason = "compute-capacity" | "accounting-incomplete";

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

type BuildBrowserSessionMeta = {
  createConfirmedAt?: string | null;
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
  templateUid: string | null;
  actorUid: string | null;
  resumeConfirmedAt: string | null;
  actorDeletedAt: string | null;
  templateDeletedAt: string | null;
  oomCrashed?: boolean;
  completedAt?: string | null;
};

type RuntimeAttemptMeta = {
  parentConnectorTokenHash?: string | null;
  actorName?: string | null;
  bindingIntent?: Record<string, unknown> | null;
  checkpoint?: Record<string, unknown> | null;
  environmentIntent?: Record<string, unknown> | null;
  computeWaitReason?: RuntimeComputeWaitReason | null;
};

export const runtimeAttempt = kabiroSchema.table(
  "runtime_attempt",
  {
    id: uuid("id").primaryKey().notNull(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => project.id),
    changeId: uuid("change_id"),
    workspaceId: uuid("workspace_id"),
    generation: bigint("generation", { mode: "number" }).notNull(),
    revision: text("revision").notNull(),
    state: text("state").$type<RuntimeAttemptState>().notNull(),
    failure: text("failure"),
    declaredApps: jsonb("declared_apps").default([]).notNull(),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => authUser.id),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    isolatedKind: text("isolated_kind").$type<IsolatedRuntimeKind>(),
    isolatedOwnerId: uuid("isolated_owner_id"),
    verificationId: uuid("verification_id"),
    readyAt: timestamp("ready_at", { withTimezone: true }),
    appReadyAt: jsonb("app_ready_at").default({}).notNull(),
    atespace: text("atespace"),
    actorUid: uuid("actor_uid"),
    cpuMilli: integer("cpu_milli").default(1500).notNull(),
    memoryMiB: integer("memory_mib").default(1024).notNull(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    observation: jsonb("observation").$type<RuntimeActorObservation | null>(),
    meta: jsonb("meta").$type<RuntimeAttemptMeta>().default({}).notNull(),
    provisionIntent: jsonb("provision_intent"),
    previewDesktop: jsonb("preview_desktop").$type<Record<string, unknown> | null>(),
  },
  (t): PgTableExtraConfigValue[] => [
    index("runtime_attempt_active_isolated_idx")
      .on(t.projectId, t.isolatedKind, t.state)
      .where(
        sql`${t.isolatedKind} IS NOT NULL AND ${t.state} = ANY (ARRAY['starting'::text, 'ready'::text])`,
      ),
    uniqueIndex("runtime_attempt_change_generation_uidx")
      .on(t.changeId, t.generation)
      .where(sql`${t.changeId} IS NOT NULL`),
    uniqueIndex("runtime_attempt_one_active_per_change")
      .on(t.changeId)
      .where(
        sql`${t.changeId} IS NOT NULL AND ${t.state} <> ALL (ARRAY['stopped'::text, 'failed'::text])`,
      ),
    uniqueIndex("runtime_attempt_one_active_per_workspace")
      .on(t.workspaceId)
      .where(
        sql`${t.workspaceId} IS NOT NULL AND ${t.state} <> ALL (ARRAY['stopped'::text, 'failed'::text])`,
      ),
    uniqueIndex("runtime_attempt_workspace_generation_uidx")
      .on(t.workspaceId, t.generation)
      .where(sql`${t.workspaceId} IS NOT NULL`),
    uniqueIndex("runtime_attempt_verification_generation_uidx")
      .on(t.verificationId, t.generation)
      .where(sql`${t.verificationId} IS NOT NULL`),
    uniqueIndex("runtime_attempt_isolated_owner_generation_uidx")
      .on(t.isolatedOwnerId, t.isolatedKind, t.generation)
      .where(sql`${t.isolatedOwnerId} IS NOT NULL`),
    index("runtime_attempt_state_updated_at_idx").on(t.state, t.updatedAt),
    index("runtime_attempt_project_created_at_idx").on(t.projectId, t.createdAt),
    index("runtime_attempt_project_state_created_at_idx").on(t.projectId, t.state, t.createdAt),
    index("runtime_attempt_active_alloc_idx")
      .on(t.projectId)
      .where(
        sql`${t.atespace} IS NOT NULL AND ${t.deletedAt} IS NULL AND ${t.state} <> 'paused'::text`,
      ),
    index("runtime_attempt_preview_desktop_open_idx")
      .on(t.projectId)
      .where(
        sql`${t.previewDesktop} IS NOT NULL AND ((${t.previewDesktop}->>'actorDeletedAt') IS NULL OR (${t.previewDesktop}->>'templateDeletedAt') IS NULL)`,
      ),
    foreignKey({
      columns: [t.changeId],
      foreignColumns: [change.id],
      name: "runtime_attempt_change_id_fkey",
    }),
    foreignKey({
      columns: [t.workspaceId],
      foreignColumns: [developmentWorkspace.id],
      name: "runtime_attempt_workspace_id_fkey",
    }),
    foreignKey({
      columns: [t.verificationId],
      foreignColumns: [verification.id],
      name: "runtime_attempt_verification_id_fkey",
    }),
    unique("runtime_attempt_actor_uid_key").on(t.actorUid),
    check(
      "runtime_attempt_native_owner",
      sql`(
        (${t.workspaceId} IS NOT NULL AND ${t.isolatedKind} IS NULL AND ${t.verificationId} IS NULL AND ${t.isolatedOwnerId} IS NULL)
        OR (${t.workspaceId} IS NULL AND ${t.changeId} IS NULL AND (
          (${t.isolatedKind} = 'verification'::text AND ${t.verificationId} IS NOT NULL AND ${t.isolatedOwnerId} IS NULL)
          OR (${t.isolatedKind} = ANY (ARRAY['staging'::text, 'publication'::text]) AND ${t.verificationId} IS NULL AND ${t.isolatedOwnerId} IS NOT NULL)
        ))
      ) IS TRUE`,
    ),
  ],
);

export const browserSession = kabiroSchema.table(
  "browser_session",
  {
    id: uuid("id").primaryKey().notNull(),
    runtimeAttemptId: uuid("runtime_attempt_id")
      .notNull()
      .references(() => runtimeAttempt.id, { onDelete: "cascade" }),
    projectId: uuid("project_id")
      .notNull()
      .references(() => project.id),
    turnId: uuid("turn_id")
      .notNull()
      .references(() => agentTurn.id),
    changeId: uuid("change_id")
      .notNull()
      .references(() => change.id),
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
  (t): PgTableExtraConfigValue[] => [
    unique("browser_session_turn_ordinal_key").on(t.turnId, t.ordinal),
    uniqueIndex("browser_session_one_open_per_turn_uidx")
      .on(t.turnId)
      .where(sql`${t.state} <> 'closed'::text`),
    index("browser_session_attempt_state_idx").on(t.runtimeAttemptId, t.state),
    index("browser_session_change_open_idx")
      .on(t.changeId)
      .where(sql`${t.state} <> 'closed'::text`),
    index("browser_session_open_native_idx")
      .on(t.projectId)
      .where(sql`${t.native} IS NOT NULL AND (${t.native}->>'actorDeletedAt') IS NULL`),
  ],
);
