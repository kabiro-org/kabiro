import { sql } from "drizzle-orm";
import { bigint, boolean, index, integer, text, timestamp, uuid } from "drizzle-orm/pg-core";
import type { UsagePurpose } from "#domain/usage";
import { authUser } from "./auth";
import { kabiroSchema } from "./namespaces";
import { project } from "./projects";

export const usageOperation = kabiroSchema.table(
  "usage_operation",
  {
    id: text("id").primaryKey().notNull(),
    projectId: uuid("project_id").references(() => project.id, { onDelete: "cascade" }),
    userId: uuid("user_id").references(() => authUser.id),
    purpose: text("purpose").$type<UsagePurpose>().notNull(),
    engine: text("engine").$type<"opencode" | "ai-sdk">().notNull(),
    provider: text("provider").notNull(),
    model: text("model").notNull(),
    steps: integer("steps").default(0).notNull(),
    inputTokens: bigint("input_tokens", { mode: "bigint" }).default(sql`0`).notNull(),
    outputTokens: bigint("output_tokens", { mode: "bigint" }).default(sql`0`).notNull(),
    cacheReadTokens: bigint("cache_read_tokens", { mode: "bigint" }).default(sql`0`).notNull(),
    cacheWriteTokens: bigint("cache_write_tokens", { mode: "bigint" }).default(sql`0`).notNull(),
    hasUnknown: boolean("has_unknown").default(false).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    settledAt: timestamp("settled_at", { withTimezone: true }),
    outcome: text("outcome").$type<"completed" | "failed" | "interrupted" | "unknown">(),
  },
  (t) => [
    index("usage_operation_scope_time_idx").on(t.projectId, t.createdAt),
    index("usage_operation_user_time_idx").on(t.userId, t.createdAt),
    index("usage_operation_created_at_idx").on(t.createdAt),
  ],
);
