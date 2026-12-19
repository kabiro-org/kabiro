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
type RuntimeAttemptState = "starting" | "ready" | "paused" | "stopped" | "failed";
export type RuntimeComputeWaitReason = "compute-capacity";

export type RuntimeAttemptSpec = {
  connectorURL: string;
  publicOrigin?: string | null;
  egressHosts: string[];
  openRegistryEgress?: boolean;
  workerSelector: Record<string, string>;
  branch?: string | null;
  promotionID?: string | null;
  environment?: {
    environment: "development" | "main-preview";
    version: number;
    secretKey: string | null;
  } | null;
  projectTemplate?: { path: string; content: string; sha256: string } | null;
  systemContract?: Record<string, unknown> | null;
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
    oomCrashed: boolean("oom_crashed").default(false).notNull(),
    computeWaitReason: text("compute_wait_reason").$type<RuntimeComputeWaitReason>(),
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
    atespace: text("atespace").notNull(),
    actorName: text("actor_name").notNull(),
    actorUid: uuid("actor_uid"),
    templateName: text("template_name").default("runtime").notNull(),
    sourceTagName: text("source_tag_name"),
    cpuMilli: integer("cpu_milli").default(1000).notNull(),
    memoryMiB: integer("memory_mib").default(1536).notNull(),
    spec: jsonb("spec").$type<RuntimeAttemptSpec | null>(),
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
      .where(sql`${t.state} <> ALL (ARRAY['paused'::text, 'stopped'::text, 'failed'::text])`),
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
    kind: text("kind").$type<"build" | "preview">().default("build").notNull(),
    turnId: uuid("turn_id").references(() => agentTurn.id),
    changeId: uuid("change_id").references(() => change.id),
    generation: bigint("generation", { mode: "number" }).notNull(),
    agentSessionId: text("agent_session_id").notNull(),
    ownerId: text("owner_id").notNull(),
    ordinal: integer("ordinal").default(1).notNull(),
    state: text("state").$type<"active" | "closed">().notNull(),
    outcomeSummary: text("outcome_summary"),
    atespace: text("atespace"),
    actorName: text("actor_name"),
    cpuMilli: integer("cpu_milli"),
    memoryMiB: integer("memory_mib"),
    reservedCpuMilli: integer("reserved_cpu_milli"),
    reservedMemoryMiB: integer("reserved_memory_mib"),
    oomCrashed: boolean("oom_crashed").default(false).notNull(),
    connected: boolean("connected").default(false).notNull(),
    cleanedAt: timestamp("cleaned_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t): PgTableExtraConfigValue[] => [
    uniqueIndex("browser_session_turn_ordinal_uidx")
      .on(t.turnId, t.ordinal)
      .where(sql`${t.turnId} IS NOT NULL`),
    uniqueIndex("browser_session_one_open_per_turn_uidx")
      .on(t.turnId)
      .where(sql`${t.turnId} IS NOT NULL AND ${t.state} <> 'closed'::text`),
    uniqueIndex("browser_session_one_open_preview_per_attempt_uidx")
      .on(t.runtimeAttemptId)
      .where(sql`${t.kind} = 'preview'::text AND ${t.state} <> 'closed'::text`),
    index("browser_session_attempt_state_idx").on(t.runtimeAttemptId, t.state),
    index("browser_session_change_open_idx")
      .on(t.changeId)
      .where(sql`${t.changeId} IS NOT NULL AND ${t.state} <> 'closed'::text`),
    index("browser_session_open_native_idx")
      .on(t.projectId)
      .where(sql`${t.actorName} IS NOT NULL AND ${t.cleanedAt} IS NULL`),
    check(
      "browser_session_kind_check",
      sql`((${t.kind} = 'build'::text AND ${t.turnId} IS NOT NULL AND ${t.changeId} IS NOT NULL) OR (${t.kind} = 'preview'::text AND ${t.turnId} IS NULL AND ${t.changeId} IS NULL))`,
    ),
  ],
);
