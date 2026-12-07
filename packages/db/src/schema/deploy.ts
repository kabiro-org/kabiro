import { sql } from "drizzle-orm";
import {
  check,
  foreignKey,
  index,
  jsonb,
  type PgTableExtraConfigValue,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { authUser } from "./auth";
import { kabiroSchema } from "./namespaces";
import { project } from "./projects";

export const deployTarget = kabiroSchema.table(
  "deploy_target",
  {
    id: uuid("id").primaryKey().notNull(),
    projectId: uuid("project_id").notNull(),
    state: text("state").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().default({}).notNull(),
    result: jsonb("result").$type<Record<string, unknown>>(),
    error: text("error"),
    createdBy: uuid("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (table): PgTableExtraConfigValue[] => [
    index("deploy_target_project_created_idx").using(
      "btree",
      table.projectId.asc().nullsLast(),
      table.createdAt.desc().nullsFirst(),
    ),
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [project.id],
      name: "deploy_target_project_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.createdBy],
      foreignColumns: [authUser.id],
      name: "deploy_target_created_by_fkey",
    }),
    check("deploy_target_payload_check", sql`jsonb_typeof(${table.payload}) = 'object'::text`),
  ],
);

export const deployPromotion = kabiroSchema.table(
  "deploy_promotion",
  {
    id: uuid("id").primaryKey().notNull(),
    projectId: uuid("project_id").notNull(),
    targetId: uuid("target_id").notNull(),
    activeKey: text("active_key"),
    state: text("state").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().default({}).notNull(),
    result: jsonb("result").$type<Record<string, unknown>>(),
    error: text("error"),
    createdBy: uuid("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (table): PgTableExtraConfigValue[] => [
    index("deploy_promotion_project_created_idx").using(
      "btree",
      table.projectId.asc().nullsLast(),
      table.createdAt.desc().nullsFirst(),
    ),
    index("deploy_promotion_target_created_idx").using(
      "btree",
      table.targetId.asc().nullsLast(),
      table.createdAt.desc().nullsFirst(),
    ),
    index("deploy_promotion_active_state_idx")
      .using("btree", table.state.asc().nullsLast())
      .where(sql`${table.state} IN ('planning', 'applying')`),
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [project.id],
      name: "deploy_promotion_project_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.targetId],
      foreignColumns: [deployTarget.id],
      name: "deploy_promotion_target_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.createdBy],
      foreignColumns: [authUser.id],
      name: "deploy_promotion_created_by_fkey",
    }),
    unique("deploy_promotion_active_key_key").on(table.activeKey),
    check("deploy_promotion_payload_check", sql`jsonb_typeof(${table.payload}) = 'object'::text`),
  ],
);
