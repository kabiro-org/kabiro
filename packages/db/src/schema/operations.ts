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

export const auditEvent = kabiroSchema.table(
  "audit_event",
  {
    id: uuid("id").primaryKey().notNull(),
    kind: text("kind").notNull(),
    scopeType: text("scope_type").notNull(),
    scopeId: text("scope_id").notNull(),
    dedupeKey: text("dedupe_key"),
    actorId: uuid("actor_id").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().default({}).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    index("audit_event_scope_idx").using(
      "btree",
      table.kind.asc().nullsLast(),
      table.scopeType.asc().nullsLast(),
      table.scopeId.asc().nullsLast(),
      table.createdAt.desc().nullsFirst(),
    ),
    index("audit_event_actor_idx").using(
      "btree",
      table.actorId.asc().nullsLast(),
      table.createdAt.desc().nullsFirst(),
    ),
    foreignKey({
      columns: [table.actorId],
      foreignColumns: [authUser.id],
      name: "audit_event_actor_id_fkey",
    }),
    unique("audit_event_dedupe_key_key").on(table.dedupeKey),
    check("audit_event_payload_check", sql`jsonb_typeof(${table.payload}) = 'object'::text`),
  ],
);
