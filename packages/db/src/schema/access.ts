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
import type { DesktopBackgroundKey } from "#domain/interface";
import { authUser } from "./auth";
import { kabiroSchema } from "./namespaces";

export type AccountAccessRevocationRecord = {
  state: "pending" | "processed";
  version: number;
  processedVersion: number;
  updatedAt: string;
  completedAt: string | null;
};

export type AccountExternalIdentityRecord = {
  id: string;
  issuer: string;
  subject: string;
  directorySubject: string | null;
  createdAt: string;
};

export type ProjectSetupDraftRecord = {
  id: string;
  state: "draft" | "creating" | "checking" | "failed" | "created";
  version: number;
  name: string;
  slug: string;
  kind: "starter" | "import";
  sourceURL: string;
  commandID: string | null;
  projectID: string | null;
  failure: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
};

export type RepositoryIntentState =
  | "credential-intended"
  | "create-intended"
  | "repository-ready"
  | "committed"
  | "uncertain"
  | "failed";

export type RepositoryIntentRecord = {
  commandID: string;
  setupID: string;
  userID: string;
  projectID: string;
  name: string;
  slug: string;
  kind: "starter" | "import";
  sourceURL: string;
  credentialKey: string | null;
  fingerprint: string;
  state: RepositoryIntentState;
  defaultBranch: string | null;
  error: string | null;
  credentialRemovedAt: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
};

export const accountAccess = kabiroSchema.table(
  "account_access",
  {
    userId: uuid("user_id").primaryKey().notNull(),
    disabledAt: timestamp("disabled_at", { withTimezone: true }),
    directoryDisabledAt: timestamp("directory_disabled_at", { withTimezone: true }),
    disabledBy: uuid("disabled_by"),
    administratorSince: timestamp("administrator_since", { withTimezone: true }),
    setupDraft: jsonb("setup_draft").$type<ProjectSetupDraftRecord | null>(),
    setupIntents: jsonb("setup_intents").$type<RepositoryIntentRecord[]>().default([]).notNull(),
    revocation: jsonb("revocation").$type<AccountAccessRevocationRecord | null>(),
    externalIdentities: jsonb("external_identities")
      .$type<AccountExternalIdentityRecord[]>()
      .default([])
      .notNull(),
    desktopBackgroundKey: text("desktop_background_key").$type<DesktopBackgroundKey>(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    check(
      "account_access_desktop_background_key_check",
      sql`(${table.desktopBackgroundKey} IS NULL) OR (${table.desktopBackgroundKey} = ANY (ARRAY['seaport-at-sunrise'::text, 'the-harvesters'::text, 'vesuvius-from-portici'::text, 'gulf-of-marseille'::text, 'grand-canal-venice'::text, 'keelmen-by-moonlight'::text]))`,
    ),
    index("account_access_revocation_idx")
      .on(table.userId)
      .where(sql`(${table.revocation}->>'state') = 'pending'::text`),
    index("account_access_external_identities_gin_idx")
      .using("gin", table.externalIdentities.op("jsonb_path_ops"))
      .where(sql`${table.externalIdentities} <> '[]'::jsonb`),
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
