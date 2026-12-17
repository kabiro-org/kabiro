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
    projectId: uuid("project_id")
      .notNull()
      .references(() => project.id, { onDelete: "cascade" }),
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
    createdBy: uuid("created_by")
      .notNull()
      .references(() => authUser.id),
    updatedBy: uuid("updated_by").references(() => authUser.id),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    parentId: uuid("parent_id"),
    sortOrder: integer("sort_order").default(0).notNull(),
    icon: text("icon")
      .$type<"knowledge" | "home" | "ticket" | "ide" | "preview" | "settings">()
      .default("knowledge")
      .notNull(),
  },
  (t): PgTableExtraConfigValue[] => [
    index("knowledge_page_parent_order").on(t.projectId, t.parentId, t.sortOrder, t.id),
    index("knowledge_research_idx").using(
      "gin",
      sql`research_vector(title, current_body) tsvector_ops`,
    ),
    index("knowledge_title_trgm_idx").using("gin", sql`lower(title) gin_trgm_ops`),
    foreignKey({
      columns: [t.parentId],
      foreignColumns: [knowledgePage.id],
      name: "knowledge_page_parent_id_fkey",
    }),
    unique("knowledge_page_project_id_slug_key").on(t.projectId, t.slug),
    check("knowledge_page_not_own_parent", sql`${t.parentId} IS DISTINCT FROM ${t.id}`),
  ],
);
