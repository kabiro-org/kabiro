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
  uuid,
} from "drizzle-orm/pg-core";
import { authUser } from "./auth";
import { kabiroSchema } from "./namespaces";
import { project } from "./projects";

type KnowledgePageState = "active" | "archived";

export const knowledgePage = kabiroSchema.table(
  "knowledge_page",
  {
    id: uuid("id").primaryKey().notNull(),
    projectId: uuid("project_id").notNull(),
    slug: text("slug").notNull(),
    title: text("title").notNull(),
    state: text("state").$type<KnowledgePageState>().default("active").notNull(),
    version: bigint("version", { mode: "number" }).default(1).notNull(),
    currentRevisionId: uuid("current_revision_id"),
    currentBody: text("current_body").notNull(),
    generatedBody: text("generated_body").notNull(),
    sourceCommitSha: text("source_commit_sha").notNull(),
    citations: jsonb("citations")
      .$type<Array<{ path: string; commitSha: string }>>()
      .default([])
      .notNull(),
    createdBy: uuid("created_by").notNull(),
    updatedBy: uuid("updated_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    parentId: uuid("parent_id"),
    sortOrder: integer("sort_order").default(0).notNull(),
    icon: text("icon")
      .$type<"knowledge" | "home" | "ticket" | "ide" | "preview" | "settings">()
      .default("knowledge")
      .notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    index("knowledge_page_parent_order").using(
      "btree",
      table.projectId.asc().nullsLast(),
      table.parentId.asc().nullsLast(),
      table.sortOrder.asc().nullsLast(),
      table.id.asc().nullsLast(),
    ),
    index("knowledge_research_idx").using(
      "gin",
      sql`research_vector(title, current_body) tsvector_ops`,
    ),
    index("knowledge_title_trgm_idx").using("gin", sql`lower(title) gin_trgm_ops`),
    foreignKey({
      columns: [table.createdBy],
      foreignColumns: [authUser.id],
      name: "knowledge_page_created_by_fkey",
    }),
    foreignKey({
      columns: [table.updatedBy],
      foreignColumns: [authUser.id],
      name: "knowledge_page_updated_by_fkey",
    }),
    foreignKey({
      columns: [table.projectId, table.parentId],
      foreignColumns: [knowledgePage.projectId, knowledgePage.id],
      name: "knowledge_page_parent_project",
    }),
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [project.id],
      name: "knowledge_page_project_id_fkey",
    }),
    unique("knowledge_page_project_identity").on(table.projectId, table.id),
    unique("knowledge_page_project_id_slug_key").on(table.projectId, table.slug),
    check("knowledge_page_not_own_parent", sql`${table.parentId} IS DISTINCT FROM ${table.id}`),
  ],
);
