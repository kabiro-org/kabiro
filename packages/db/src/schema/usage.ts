import { sql } from "drizzle-orm";
import {
  check,
  foreignKey,
  index,
  jsonb,
  type PgTableExtraConfigValue,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import type { UsageCounters, UsagePurpose, UsageRate } from "#domain/usage";
import { authUser } from "./auth";
import { kabiroSchema } from "./namespaces";
import { project } from "./projects";

export type UsageOperationEntryRecord = {
  source: "step" | "title" | "compaction" | "unobserved";
  outcome: "completed" | "failed" | "interrupted" | "unknown";
  counters: UsageCounters;
  nanoUsd: string | null;
  knownNanoUsd: string;
  occurredAt: string;
};

export const usageOperation = kabiroSchema.table(
  "usage_operation",
  {
    id: text("id").primaryKey().notNull(),
    projectId: uuid("project_id"),
    userId: uuid("user_id"),
    purpose: text("purpose").$type<UsagePurpose>().notNull(),
    engine: text("engine").$type<"opencode" | "mastra">().notNull(),
    provider: text("provider").notNull(),
    model: text("model").notNull(),
    rate: jsonb("rate").$type<UsageRate>(),
    replayCursors: jsonb("replay_cursors")
      .$type<Record<string, { sequence: number; startSequence: number }>>()
      .default({})
      .notNull(),
    entries: jsonb("entries")
      .$type<Record<string, UsageOperationEntryRecord>>()
      .default({})
      .notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    settledAt: timestamp("settled_at", { withTimezone: true }),
    outcome: text("outcome").$type<"completed" | "failed" | "interrupted" | "unknown">(),
  },
  (table): PgTableExtraConfigValue[] => [
    index("usage_operation_scope_time_idx").using(
      "btree",
      table.projectId.asc().nullsLast(),
      table.createdAt.asc().nullsLast(),
    ),
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [project.id],
      name: "usage_operation_project_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [authUser.id],
      name: "usage_operation_user_id_fkey",
    }),
    check(
      "usage_operation_engine_check",
      sql`${table.engine} = ANY (ARRAY['opencode'::text, 'mastra'::text])`,
    ),
    check(
      "usage_operation_outcome_check",
      sql`${table.outcome} = ANY (ARRAY['completed'::text, 'failed'::text, 'interrupted'::text, 'unknown'::text])`,
    ),
    check(
      "usage_operation_purpose_check",
      sql`${table.purpose} = ANY (ARRAY['coding'::text, 'research'::text, 'requirements'::text, 'wiki'::text, 'setup'::text, 'probe'::text, 'learning'::text])`,
    ),
  ],
);
