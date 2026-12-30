import { sql } from "drizzle-orm";
import { bigint, index, integer, text, timestamp, uuid } from "drizzle-orm/pg-core";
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
    userId: uuid("user_id").references(() => authUser.id),
    purpose: text("purpose").$type<UsagePurpose>().notNull(),
    provider: text("provider").notNull(),
    model: text("model").notNull(),
    inputTokens: bigint("input_tokens", { mode: "bigint" }).default(sql`0`).notNull(),
    outputTokens: bigint("output_tokens", { mode: "bigint" }).default(sql`0`).notNull(),
    cacheReadTokens: bigint("cache_read_tokens", { mode: "bigint" }).default(sql`0`).notNull(),
    durationMs: integer("duration_ms").default(0).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index("usage_operation_scope_time_idx").on(t.projectId, t.createdAt),
    index("usage_operation_ticket_idx").on(t.ticketId),
    index("usage_operation_user_time_idx").on(t.userId, t.createdAt),
    index("usage_operation_created_at_idx").on(t.createdAt),
  ],
);
