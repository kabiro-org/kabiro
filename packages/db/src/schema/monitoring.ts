import { bigint, boolean, index, text, timestamp, unique, uuid } from "drizzle-orm/pg-core";
import { kabiroSchema } from "./namespaces";
import { project } from "./projects";

export const monitoringHook = kabiroSchema.table(
  "monitoring_hook",
  {
    id: uuid("id").primaryKey().notNull(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => project.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    enabled: boolean("enabled").default(true).notNull(),
    secretDigest: text("secret_digest").notNull(),
  },
  (t) => [index("monitoring_hook_project_idx").on(t.projectId)],
);

export const monitoringIncident = kabiroSchema.table(
  "monitoring_incident",
  {
    id: uuid("id").primaryKey().notNull(),
    hookId: uuid("hook_id")
      .notNull()
      .references(() => monitoringHook.id, { onDelete: "cascade" }),
    projectId: uuid("project_id")
      .notNull()
      .references(() => project.id, { onDelete: "cascade" }),
    fingerprint: text("fingerprint").notNull(),
    title: text("title").notNull(),
    reference: text("reference"),
    occurrences: bigint("occurrences", { mode: "number" }).default(1).notNull(),
    context: text("context"),
    receivedAt: timestamp("received_at", { withTimezone: true }).defaultNow().notNull(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index("monitoring_incident_project_seen_idx").on(t.projectId, t.lastSeenAt),
    unique("monitoring_incident_hook_id_fingerprint_key").on(t.hookId, t.fingerprint),
  ],
);
