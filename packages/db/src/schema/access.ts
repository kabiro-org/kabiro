import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  type PgTableExtraConfigValue,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { authUser } from "./auth";
import { change } from "./delivery";
import { kabiroSchema } from "./namespaces";
import { runtimeAttempt } from "./runtime";

export const accountAccess = kabiroSchema.table(
  "account_access",
  {
    userId: uuid("user_id").primaryKey().notNull(),
    disabledAt: timestamp("disabled_at", { withTimezone: true }),
    directoryDisabledAt: timestamp("directory_disabled_at", { withTimezone: true }),
    disabledBy: uuid("disabled_by"),
    administratorSince: timestamp("administrator_since", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    index("account_access_administrator_idx")
      .using("btree", table.userId.asc().nullsLast())
      .where(sql`${table.administratorSince} IS NOT NULL`),
    foreignKey({
      columns: [table.disabledBy],
      foreignColumns: [authUser.id],
      name: "account_access_disabled_by_fkey",
    }),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [authUser.id],
      name: "account_access_user_id_fkey",
    }).onDelete("cascade"),
  ],
);

export const changeWriter = kabiroSchema.table(
  "change_writer",
  {
    changeId: uuid("change_id").primaryKey().notNull(),
    state: text("state")
      .$type<"unassigned" | "agent-preparing" | "agent" | "handoff" | "human">()
      .default("unassigned")
      .notNull(),
    epoch: bigint("epoch", { mode: "number" }).default(1).notNull(),
    userId: uuid("user_id"),
    turnId: uuid("turn_id"),
    fenceAttemptId: uuid("fence_attempt_id"),
    fenceRequired: boolean("fence_required").default(false).notNull(),
    requestedBy: uuid("requested_by"),
    requestId: uuid("request_id"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    handoffKind: text("handoff_kind").$type<"takeover" | "release">().default("takeover").notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      columns: [table.changeId],
      foreignColumns: [change.id],
      name: "change_writer_change_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.fenceAttemptId],
      foreignColumns: [runtimeAttempt.id],
      name: "change_writer_fence_attempt_id_fkey",
    }),
    foreignKey({
      columns: [table.requestedBy],
      foreignColumns: [authUser.id],
      name: "change_writer_requested_by_fkey",
    }),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [authUser.id],
      name: "change_writer_user_id_fkey",
    }),
    check(
      "change_writer_check",
      sql`(${table.state} = 'human'::text) = (${table.userId} IS NOT NULL)`,
    ),
    check(
      "change_writer_check1",
      sql`(${table.state} = ANY (ARRAY['agent-preparing'::text, 'agent'::text])) = (${table.turnId} IS NOT NULL)`,
    ),
    check(
      "change_writer_check2",
      sql`(${table.state} = 'handoff'::text) = ((${table.requestedBy} IS NOT NULL) AND (${table.requestId} IS NOT NULL))`,
    ),
    check("change_writer_epoch_check", sql`${table.epoch} > 0`),
    check(
      "change_writer_handoff_kind_check",
      sql`${table.handoffKind} = ANY (ARRAY['takeover'::text, 'release'::text])`,
    ),
    check(
      "change_writer_state_check",
      sql`${table.state} = ANY (ARRAY['unassigned'::text, 'agent-preparing'::text, 'agent'::text, 'handoff'::text, 'human'::text])`,
    ),
  ],
);

export const userSSHKey = kabiroSchema.table(
  "user_ssh_key",
  {
    id: uuid("id").primaryKey().notNull(),
    userId: uuid("user_id").notNull(),
    title: text("title").notNull(),
    keyType: text("key_type").notNull(),
    publicKey: text("public_key").notNull(),
    fingerprint: text("fingerprint").notNull(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    index("user_ssh_key_user_created_idx").using(
      "btree",
      table.userId.asc().nullsLast(),
      table.createdAt.desc().nullsFirst(),
    ),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [authUser.id],
      name: "user_ssh_key_user_id_fkey",
    }).onDelete("cascade"),
    unique("user_ssh_key_fingerprint_key").on(table.fingerprint),
  ],
);

export const changeEditingRequest = kabiroSchema.table(
  "change_editing_request",
  {
    id: uuid("id").primaryKey().defaultRandom().notNull(),
    changeId: uuid("change_id").notNull(),
    requesterId: uuid("requester_id").notNull(),
    ownerId: uuid("owner_id").notNull(),
    writerEpoch: integer("writer_epoch").notNull(),
    state: text("state")
      .$type<"requested" | "accepted" | "superseded">()
      .default("requested")
      .notNull(),
    decidedBy: uuid("decided_by"),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    createdBy: uuid("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (table): PgTableExtraConfigValue[] => [
    uniqueIndex("change_editing_request_active_uidx")
      .using(
        "btree",
        table.changeId.asc().nullsLast(),
        table.requesterId.asc().nullsLast(),
        table.writerEpoch.asc().nullsLast(),
      )
      .where(sql`${table.completedAt} IS NULL`),
    index("change_editing_request_change_id_idx").using(
      "btree",
      table.changeId.asc().nullsLast(),
      table.createdAt.asc().nullsLast(),
    ),
    index("change_editing_request_requester_id_idx").using(
      "btree",
      table.requesterId.asc().nullsLast(),
    ),
    index("change_editing_request_owner_id_idx").using("btree", table.ownerId.asc().nullsLast()),
    index("change_editing_request_decided_by_idx").using(
      "btree",
      table.decidedBy.asc().nullsLast(),
    ),
    index("change_editing_request_created_by_idx").using(
      "btree",
      table.createdBy.asc().nullsLast(),
    ),
    foreignKey({
      columns: [table.changeId],
      foreignColumns: [change.id],
      name: "change_editing_request_change_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.requesterId],
      foreignColumns: [authUser.id],
      name: "change_editing_request_requester_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.ownerId],
      foreignColumns: [authUser.id],
      name: "change_editing_request_owner_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.decidedBy],
      foreignColumns: [authUser.id],
      name: "change_editing_request_decided_by_fkey",
    }).onDelete("set null"),
    foreignKey({
      columns: [table.createdBy],
      foreignColumns: [authUser.id],
      name: "change_editing_request_created_by_fkey",
    }).onDelete("set null"),
    check(
      "change_editing_request_state_check",
      sql`${table.state} = ANY (ARRAY['requested'::text, 'accepted'::text, 'superseded'::text])`,
    ),
    check("change_editing_request_writer_epoch_check", sql`${table.writerEpoch} > 0`),
    check(
      "change_editing_request_completed_check",
      sql`(${table.state} = 'requested'::text) = (${table.completedAt} IS NULL)`,
    ),
  ],
);
