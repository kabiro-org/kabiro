import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  foreignKey,
  jsonb,
  type PgTableExtraConfigValue,
  primaryKey,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import type { DesktopBackgroundKey } from "#domain/interface/background";
import { authUser } from "./auth";
import { kabiroSchema } from "./namespaces";
import { project } from "./projects";
import { ticket } from "./tickets";

export interface PersistedOrchestratorReceipt {
  readonly id: string;
  readonly ticketId?: string | null;
  readonly ref?: string | null;
  readonly label: string;
  readonly completedAt: string;
}

export const userDesktopState = kabiroSchema.table(
  "user_desktop_state",
  {
    userId: uuid("user_id").notNull(),
    projectId: uuid("project_id").notNull(),
    chatOpen: boolean("chat_open").default(false).notNull(),
    activeThreadTicketId: uuid("active_thread_ticket_id"),
    completedReceipts: jsonb("completed_receipts")
      .$type<PersistedOrchestratorReceipt[]>()
      .default([])
      .notNull(),
    desktopBackgroundKey: text("desktop_background_key").$type<DesktopBackgroundKey>(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    primaryKey({ columns: [table.userId, table.projectId], name: "user_desktop_state_pkey" }),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [authUser.id],
      name: "user_desktop_state_user_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [project.id],
      name: "user_desktop_state_project_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.activeThreadTicketId],
      foreignColumns: [ticket.id],
      name: "user_desktop_state_active_thread_ticket_id_fkey",
    }).onDelete("set null"),
    check(
      "user_desktop_state_receipts_check",
      sql`(jsonb_typeof(${table.completedReceipts}) = 'array'::text) AND (jsonb_array_length(${table.completedReceipts}) <= 12)`,
    ),
    check(
      "user_desktop_state_desktop_background_key_check",
      sql`(${table.desktopBackgroundKey} IS NULL) OR (${table.desktopBackgroundKey} = ANY (ARRAY['seaport-at-sunrise'::text, 'the-harvesters'::text, 'vesuvius-from-portici'::text, 'gulf-of-marseille'::text, 'grand-canal-venice'::text, 'keelmen-by-moonlight'::text]))`,
    ),
  ],
);
