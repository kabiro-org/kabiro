import { sql } from "drizzle-orm";
import { bigint, check, index, jsonb, text, timestamp, unique, uuid } from "drizzle-orm/pg-core";
import { authUser } from "./auth";
import { kabiroSchema } from "./namespaces";
import { project } from "./projects";

export const libraryItem = kabiroSchema.table(
  "library_item",
  {
    id: uuid("id").primaryKey().notNull(),
    scope: text("scope").$type<"system" | "project" | "personal">().notNull(),
    ownerId: uuid("owner_id").references(() => authUser.id),
    projectId: uuid("project_id").references(() => project.id),
    latestRevision: bigint("latest_revision", { mode: "number" }).default(0).notNull(),
    currentContent: jsonb("current_content").$type<Record<string, unknown>>(),
  },
  (t) => [
    index("library_item_scope_idx").on(t.scope),
    index("library_item_project_idx").on(t.projectId),
    index("library_item_owner_idx").on(t.ownerId),
    check(
      "library_item_scope_check",
      sql`((${t.scope} = 'personal'::text) AND (${t.ownerId} IS NOT NULL) AND (${t.projectId} IS NULL)) OR ((${t.scope} = 'project'::text) AND (${t.ownerId} IS NULL) AND (${t.projectId} IS NOT NULL)) OR ((${t.scope} = 'system'::text) AND (${t.ownerId} IS NULL) AND (${t.projectId} IS NULL))`,
    ),
  ],
);

export const libraryChoice = kabiroSchema.table(
  "library_choice",
  {
    id: uuid("id").primaryKey().notNull(),
    itemId: uuid("item_id")
      .notNull()
      .references(() => libraryItem.id, { onDelete: "cascade" }),
    scope: text("scope").$type<"system" | "project" | "personal">().notNull(),
    projectId: uuid("project_id").references(() => project.id, { onDelete: "cascade" }),
    userId: uuid("user_id").references(() => authUser.id, { onDelete: "cascade" }),
    role: text("role").$type<"planning" | "build">().notNull(),
    state: text("state").$type<"enable" | "disable">().notNull(),
    createdBy: uuid("created_by").references(() => authUser.id),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    unique("library_choice_scope_key")
      .on(t.itemId, t.scope, t.projectId, t.userId, t.role)
      .nullsNotDistinct(),
    index("library_choice_project_idx").on(t.projectId).where(sql`${t.projectId} IS NOT NULL`),
  ],
);
