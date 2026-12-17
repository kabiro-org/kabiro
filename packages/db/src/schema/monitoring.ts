import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  index,
  jsonb,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type { MCPAssignment } from "#domain/skills-and-mcp";
import { authUser } from "./auth";
import { kabiroSchema } from "./namespaces";
import { project } from "./projects";
import { ticket } from "./tickets";

export const monitoringHook = kabiroSchema.table(
  "monitoring_hook",
  {
    id: uuid("id").primaryKey().notNull(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => project.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    version: bigint("version", { mode: "number" }).default(1).notNull(),
    enabled: boolean("enabled").default(true).notNull(),
    secretDigest: text("secret_digest").notNull(),
    delegatedBy: uuid("delegated_by")
      .notNull()
      .references(() => authUser.id),
    instructions: text("instructions"),
    captureOtelPayloads: boolean("capture_otel_payloads").default(false).notNull(),
    sourceAssignments: jsonb("source_assignments").$type<MCPAssignment[]>().default([]).notNull(),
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
    state: text("state")
      .$type<
        | "queued"
        | "diagnosing"
        | "insufficient-context"
        | "not-application-defect"
        | "prepared"
        | "blocked"
      >()
      .default("queued")
      .notNull(),
    reason: text("reason"),
    modelId: text("model_id"),
    ticketId: uuid("ticket_id").references(() => ticket.id, { onDelete: "set null" }),
    payloadDigest: text("payload_digest"),
    context: text("context"),
    diagnosis: jsonb("diagnosis").$type<Record<string, unknown> | null>(),
    modelConnection: jsonb("model_connection").$type<Record<string, unknown> | null>(),
    skillAssignment: jsonb("skill_assignment").$type<Record<string, unknown> | null>(),
    receivedAt: timestamp("received_at", { withTimezone: true }).defaultNow().notNull(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).defaultNow().notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    settledAt: timestamp("settled_at", { withTimezone: true }),
  },
  (t) => [
    index("monitoring_incident_project_seen_idx").on(t.projectId, t.lastSeenAt),
    index("monitoring_pending")
      .on(t.projectId, t.receivedAt, t.id)
      .where(sql`${t.state} = ANY (ARRAY['queued'::text, 'diagnosing'::text])`),
    uniqueIndex("monitoring_ticket").on(t.ticketId).where(sql`${t.ticketId} IS NOT NULL`),
    uniqueIndex("monitoring_incident_project_diagnosing_idx")
      .on(t.projectId)
      .where(sql`${t.state} = 'diagnosing'::text`),
    unique("monitoring_incident_hook_id_fingerprint_key").on(t.hookId, t.fingerprint),
  ],
);
