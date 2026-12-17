import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import { authUser } from "./auth";
import { kabiroSchema } from "./namespaces";
import { project } from "./projects";

export const attachment = kabiroSchema.table(
  "attachment",
  {
    id: uuid("id").primaryKey().notNull(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => project.id, { onDelete: "cascade" }),
    ownerId: uuid("owner_id")
      .notNull()
      .references(() => authUser.id),
    draftId: uuid("draft_id"),
    shared: boolean("shared").default(false).notNull(),
    name: text("name").notNull(),
    mediaType: text("media_type").notNull(),
    sha256: text("sha256").notNull(),
    byteLength: bigint("byte_length", { mode: "number" }).notNull(),
    reservedBytes: bigint("reserved_bytes", { mode: "number" }).notNull(),
    state: text("state")
      .$type<"uploading" | "ready" | "failed" | "deleting" | "deleted">()
      .notNull(),
    textContent: text("text_content").default("").notNull(),
    textCharacters: integer("text_characters"),
    objects: jsonb("objects")
      .$type<{ key: string; sha256: string; bytes: number; mediaType: string; name: string }[]>()
      .default([])
      .notNull(),
    failure: text("failure"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (t) => [
    index("attachment_project_storage").on(t.projectId, t.state),
    index("attachment_sweep_idx").on(t.createdAt, t.id).where(sql`${t.state} <> 'deleted'::text`),
    check("attachment_byte_length_check", sql`${t.byteLength} > 0`),
    check("attachment_reserved_check", sql`${t.reservedBytes} >= ${t.byteLength}`),
  ],
);
