import { sql } from "drizzle-orm";
import { bigint, index, integer, primaryKey, text, timestamp, uuid } from "drizzle-orm/pg-core";
import type { UsagePurpose } from "#domain/usage";
import { authUser } from "./auth";
import { kabiroSchema } from "./namespaces";
import { project } from "./projects";
import { ticket } from "./tickets";

export const usageOperation = kabiroSchema.table(
  "usage_operation",
  {
    id: text("id").primaryKey().notNull(),
    projectId: uuid("project_id").references(() => project.id, { onDelete: "cascade" }),
    ticketId: uuid("ticket_id").references(() => ticket.id, { onDelete: "set null" }),
    runId: text("run_id"),
    userId: uuid("user_id").references(() => authUser.id),
    purpose: text("purpose").$type<UsagePurpose>().notNull(),
    provider: text("provider").notNull(),
    model: text("model").notNull(),
    inputTokens: bigint("input_tokens", { mode: "bigint" }).default(sql`0`).notNull(),
    outputTokens: bigint("output_tokens", { mode: "bigint" }).default(sql`0`).notNull(),
    cacheReadTokens: bigint("cache_read_tokens", { mode: "bigint" }).default(sql`0`).notNull(),
    durationMs: integer("duration_ms").default(0).notNull(),
    costMicroUsd: bigint("cost_micro_usd", { mode: "bigint" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index("usage_operation_scope_time_idx").on(t.projectId, t.createdAt),
    index("usage_operation_ticket_idx").on(t.ticketId).where(sql`${t.ticketId} IS NOT NULL`),
    index("usage_operation_user_time_idx").on(t.userId, t.createdAt),
    index("usage_operation_created_at_idx").on(t.createdAt),
    index("usage_operation_run_idx").on(t.runId).where(sql`${t.runId} IS NOT NULL`),
    index("usage_operation_project_ticket_idx")
      .on(t.projectId, t.ticketId)
      .where(sql`${t.ticketId} IS NOT NULL`),
  ],
);

export const usagePeriodTotal = kabiroSchema.table(
  "usage_period_total",
  {
    scopeKey: text("scope_key").notNull(),
    periodKey: text("period_key").notNull(),
    tokens: bigint("tokens", { mode: "bigint" }).default(sql`0`).notNull(),
    costMicroUsd: bigint("cost_micro_usd", { mode: "bigint" }).default(sql`0`).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.scopeKey, t.periodKey] }),
    index("usage_period_total_period_updated_idx").on(t.periodKey, t.updatedAt),
  ],
);
