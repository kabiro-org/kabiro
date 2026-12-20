import {
  boolean,
  foreignKey,
  index,
  type PgTableExtraConfigValue,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { authSchema } from "./namespaces";

export const authVerification = authSchema.table(
  "verification",
  {
    id: uuid("id").primaryKey().notNull(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    index("auth_verification_identifier_idx").using("btree", table.identifier.asc().nullsLast()),
    index("auth_verification_expires_at_idx").on(table.expiresAt),
  ],
);

export const authSession = authSchema.table(
  "session",
  {
    id: uuid("id").primaryKey().notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    token: text("token").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    userId: uuid("user_id").notNull(),
    authenticatedAt: timestamp("authenticated_at", { withTimezone: true }).defaultNow().notNull(),
    loginMethod: text("login_method")
      .$type<"password" | "sso" | "emergency">()
      .default("password")
      .notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    index("auth_session_user_idx").using("btree", table.userId.asc().nullsLast()),
    index("session_expires_at_idx").on(table.expiresAt),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [authUser.id],
      name: "session_user_id_fkey",
    }).onDelete("cascade"),
    unique("session_token_key").on(table.token),
  ],
);

export const authUser = authSchema.table(
  "user",
  {
    id: uuid("id").primaryKey().notNull(),
    name: text("name").notNull(),
    email: text("email").notNull(),
    emailVerified: boolean("email_verified").default(false).notNull(),
    image: text("image"),
    disabledAt: timestamp("disabled_at", { withTimezone: true }),
    disabledBy: uuid("disabled_by"),
    administratorSince: timestamp("administrator_since", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    unique("user_email_key").on(table.email),
    foreignKey({
      columns: [table.disabledBy],
      foreignColumns: [table.id],
      name: "user_disabled_by_fkey",
    }),
  ],
);

export const authExternalIdentity = authSchema.table(
  "external_identity",
  {
    id: uuid("id").primaryKey().notNull(),
    userId: uuid("user_id")
      .notNull()
      .references(() => authUser.id, { onDelete: "cascade" }),
    issuer: text("issuer").notNull(),
    subject: text("subject").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    unique("external_identity_issuer_subject_key").on(table.issuer, table.subject),
    index("external_identity_user_idx").on(table.userId),
  ],
);

export const authAccount = authSchema.table(
  "account",
  {
    id: uuid("id").primaryKey().notNull(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: uuid("user_id").notNull(),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: timestamp("access_token_expires_at", { withTimezone: true }),
    refreshTokenExpiresAt: timestamp("refresh_token_expires_at", { withTimezone: true }),
    scope: text("scope"),
    password: text("password"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    index("auth_account_user_idx").using("btree", table.userId.asc().nullsLast()),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [authUser.id],
      name: "account_user_id_fkey",
    }).onDelete("cascade"),
    unique("account_provider_id_account_id_key").on(table.providerId, table.accountId),
  ],
);

export const personalAccessToken = authSchema.table(
  "personal_access_token",
  {
    id: uuid("id").primaryKey().notNull(),
    userId: uuid("user_id")
      .notNull()
      .references(() => authUser.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    prefix: text("prefix").notNull(),
    tokenHash: text("token_hash").notNull(),
    scopes: text("scopes").array().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (table): PgTableExtraConfigValue[] => [
    unique("personal_access_token_hash_key").on(table.tokenHash),
    index("personal_access_token_user_idx").on(table.userId),
  ],
);

export const ssoProvider = authSchema.table(
  "ssoProvider",
  {
    id: text("id").primaryKey().notNull(),
    issuer: text("issuer").notNull(),
    oidcConfig: text("oidcConfig"),
    samlConfig: text("samlConfig"),
    userId: uuid("userId"),
    providerId: text("providerId").notNull(),
    organizationId: text("organizationId"),
    domain: text("domain").notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      columns: [table.userId],
      foreignColumns: [authUser.id],
      name: "ssoProvider_userId_fkey",
    }),
    unique("ssoProvider_providerId_key").on(table.providerId),
  ],
);
