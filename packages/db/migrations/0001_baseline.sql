-- Generated from Drizzle models and owned native PostgreSQL protections. Do not edit.
BEGIN;
CREATE SCHEMA "auth";

CREATE SCHEMA "kabiro";

SET LOCAL search_path = kabiro, public;
-- Native 01-extensions.sql.
-- Install after the Drizzle-owned auth and kabiro schemas, before routines and tables.
CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA kabiro;

-- Native 04-planning-functions.sql.
-- Planning routines required before Drizzle functional GIN indexes.
CREATE FUNCTION kabiro.research_vector(title text, body text) RETURNS tsvector LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT setweight(to_tsvector('simple', coalesce(title, '')), 'A') || setweight(to_tsvector('simple', coalesce(body, '')), 'B');
$$;

CREATE TABLE "kabiro"."agent_turn" (
	"id" uuid PRIMARY KEY,
	"command_id" uuid NOT NULL CONSTRAINT "agent_turn_command_id_key" UNIQUE,
	"project_id" uuid NOT NULL,
	"ticket_id" uuid,
	"conversation_id" uuid,
	"change_id" uuid,
	"created_by" uuid NOT NULL,
	"input" jsonb NOT NULL,
	"authority" jsonb NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"outcome_summary" text,
	"coding_session_id" text,
	"coding_prompt_id" text CONSTRAINT "agent_turn_coding_prompt_id_key" UNIQUE,
	"coding_runtime_attempt_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"mentioned_user_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"meta" jsonb DEFAULT '{}' NOT NULL
);

CREATE TABLE "kabiro"."attachment" (
	"id" uuid PRIMARY KEY,
	"project_id" uuid NOT NULL,
	"owner_id" uuid NOT NULL,
	"draft_id" uuid,
	"shared" boolean DEFAULT false NOT NULL,
	"name" text NOT NULL,
	"media_type" text NOT NULL,
	"sha256" text NOT NULL,
	"byte_length" bigint NOT NULL,
	"reserved_bytes" bigint NOT NULL,
	"state" text NOT NULL,
	"text_content" text DEFAULT '' NOT NULL,
	"text_characters" integer,
	"objects" jsonb DEFAULT '[]' NOT NULL,
	"failure" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "attachment_byte_length_check" CHECK ("byte_length" > 0),
	CONSTRAINT "attachment_reserved_check" CHECK ("reserved_bytes" >= "byte_length")
);

CREATE TABLE "auth"."account" (
	"id" uuid PRIMARY KEY,
	"account_id" text NOT NULL,
	"provider_id" text NOT NULL,
	"user_id" uuid NOT NULL,
	"access_token" text,
	"refresh_token" text,
	"id_token" text,
	"access_token_expires_at" timestamp with time zone,
	"refresh_token_expires_at" timestamp with time zone,
	"scope" text,
	"password" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "account_provider_id_account_id_key" UNIQUE("provider_id","account_id")
);

CREATE TABLE "auth"."external_identity" (
	"id" uuid PRIMARY KEY,
	"user_id" uuid NOT NULL,
	"issuer" text NOT NULL,
	"subject" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "external_identity_issuer_subject_key" UNIQUE("issuer","subject")
);

CREATE TABLE "auth"."session" (
	"id" uuid PRIMARY KEY,
	"expires_at" timestamp with time zone NOT NULL,
	"token" text NOT NULL CONSTRAINT "session_token_key" UNIQUE,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ip_address" text,
	"user_agent" text,
	"user_id" uuid NOT NULL,
	"authenticated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"login_method" text DEFAULT 'password' NOT NULL
);

CREATE TABLE "auth"."user" (
	"id" uuid PRIMARY KEY,
	"name" text NOT NULL,
	"email" text NOT NULL CONSTRAINT "user_email_key" UNIQUE,
	"email_verified" boolean DEFAULT false NOT NULL,
	"image" text,
	"disabled_at" timestamp with time zone,
	"disabled_by" uuid,
	"administrator_since" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "auth"."verification" (
	"id" uuid PRIMARY KEY,
	"identifier" text NOT NULL,
	"value" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "kabiro"."browser_session" (
	"id" uuid PRIMARY KEY,
	"runtime_attempt_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"turn_id" uuid NOT NULL,
	"change_id" uuid NOT NULL,
	"generation" bigint NOT NULL,
	"agent_session_id" text NOT NULL,
	"owner_id" text NOT NULL,
	"ordinal" integer NOT NULL,
	"state" text NOT NULL,
	"meta" jsonb DEFAULT '{}' NOT NULL,
	"native" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "browser_session_turn_ordinal_key" UNIQUE("turn_id","ordinal")
);

CREATE TABLE "kabiro"."candidate_review" (
	"id" uuid PRIMARY KEY,
	"verification_id" uuid NOT NULL,
	"ordinal" integer DEFAULT 1 NOT NULL,
	"supersedes_id" uuid CONSTRAINT "candidate_review_supersedes_id_key" UNIQUE,
	"focus_review_id" uuid,
	"change_id" uuid NOT NULL,
	"commit_sha" text NOT NULL,
	"base_sha" text NOT NULL,
	"created_by" uuid NOT NULL,
	"turn_id" uuid CONSTRAINT "candidate_review_turn_id_key" UNIQUE,
	"state" text DEFAULT 'pending' NOT NULL,
	"result" jsonb,
	"evidence" jsonb DEFAULT '[]' NOT NULL,
	"scenarios" jsonb DEFAULT '[]' NOT NULL,
	"repair_command_id" uuid DEFAULT gen_random_uuid() NOT NULL CONSTRAINT "candidate_review_repair_command_id_key" UNIQUE,
	"repair_prompted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "candidate_review_verification_id_ordinal_key" UNIQUE("verification_id","ordinal")
);

CREATE TABLE "kabiro"."change" (
	"id" uuid PRIMARY KEY,
	"project_id" uuid NOT NULL,
	"ticket_id" uuid NOT NULL,
	"approved_requirement_revision_id" uuid NOT NULL CONSTRAINT "change_approved_requirement_revision_id_key" UNIQUE,
	"branch_name" text NOT NULL,
	"base_sha" text NOT NULL,
	"head_sha" text,
	"integration_base_sha" text,
	"state" text NOT NULL,
	"version" bigint DEFAULT 1 NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"cancel_requested_at" timestamp with time zone,
	"cancelled_at" timestamp with time zone,
	"failure" text,
	"runtime_attempt_id" uuid CONSTRAINT "change_runtime_attempt_id_key" UNIQUE,
	"session_runtime_attempt_id" uuid,
	"opencode_session_id" text,
	"session_state" text,
	"session_created_by" uuid,
	"session_updated_at" timestamp with time zone,
	"session_active_turn_id" uuid,
	"meta" jsonb DEFAULT '{}' NOT NULL,
	"delivery_approval" jsonb,
	"staging_promotion" jsonb,
	CONSTRAINT "change_project_id_branch_name_key" UNIQUE("project_id","branch_name"),
	CONSTRAINT "change_branch_name_check" CHECK ("branch_name" ~ '^kabiro/change-[0-9a-f]{12}$'::text)
);

CREATE TABLE "kabiro"."conversation_context" (
	"id" uuid PRIMARY KEY,
	"conversation_id" uuid NOT NULL,
	"command_id" uuid NOT NULL CONSTRAINT "conversation_context_command_id_key" UNIQUE,
	"kind" text NOT NULL,
	"mode" text NOT NULL,
	"ordinal" integer NOT NULL,
	"title" text NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"change_id" uuid,
	"native_session_id" text,
	"previous_context_id" uuid,
	"original" boolean DEFAULT false NOT NULL,
	"archived_session" jsonb,
	"transcript" jsonb DEFAULT '[]',
	CONSTRAINT "conversation_context_conv_ordinal_key" UNIQUE("conversation_id","ordinal")
);

CREATE TABLE "kabiro"."conversation_entry" (
	"id" uuid PRIMARY KEY,
	"conversation_id" uuid NOT NULL,
	"ordinal" bigint NOT NULL,
	"kind" text NOT NULL,
	"actor" text NOT NULL,
	"mode" text NOT NULL,
	"body" text NOT NULL,
	"visibility" text DEFAULT 'all' NOT NULL,
	"payload" jsonb DEFAULT '{}' NOT NULL,
	"citations" jsonb DEFAULT '[]' NOT NULL,
	"in_reply_to_entry_id" uuid,
	"requirement_revision_id" uuid,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"mentioned_user_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	CONSTRAINT "conversation_entry_conversation_id_ordinal_key" UNIQUE("conversation_id","ordinal")
);

CREATE TABLE "kabiro"."development_workspace" (
	"id" uuid PRIMARY KEY,
	"project_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"owner_user_id" uuid,
	"ticket_id" uuid,
	"change_id" uuid,
	"source_branch" text NOT NULL,
	"source_revision" text NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "development_workspace_kind_check" CHECK ((("kind" = 'personal'::text) AND ("owner_user_id" IS NOT NULL) AND ("ticket_id" IS NULL) AND ("change_id" IS NULL)) OR (("kind" = 'ticket'::text) AND ("owner_user_id" IS NULL) AND ("ticket_id" IS NOT NULL) AND ("change_id" IS NOT NULL)))
);

CREATE TABLE "kabiro"."epic" (
	"id" uuid PRIMARY KEY,
	"project_id" uuid NOT NULL,
	"parent_id" uuid,
	"title" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"version" bigint DEFAULT 1 NOT NULL,
	"confirmation_command_id" uuid CONSTRAINT "epic_confirmation_command_id_key" UNIQUE,
	"confirmation_proposal_entry_id" uuid CONSTRAINT "epic_confirmation_proposal_entry_id_key" UNIQUE,
	"confirmation" jsonb,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "epic_not_own_parent" CHECK ("parent_id" IS DISTINCT FROM "id")
);

CREATE TABLE "kabiro"."inbox_item" (
	"id" uuid PRIMARY KEY,
	"user_id" uuid NOT NULL,
	"item_key" text NOT NULL,
	"kind" text NOT NULL,
	"event_id" text NOT NULL,
	"project_id" uuid NOT NULL,
	"ticket_id" uuid,
	"title" text NOT NULL,
	"preview" text DEFAULT '' NOT NULL,
	"target" text NOT NULL,
	"target_id" text,
	"context_id" text,
	"needs_action" boolean DEFAULT false NOT NULL,
	"unread" boolean DEFAULT true NOT NULL,
	"archived" boolean DEFAULT false NOT NULL,
	"updates" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inbox_item_user_key_unique" UNIQUE("user_id","item_key")
);

CREATE TABLE "kabiro"."installation_setting" (
	"key" text PRIMARY KEY,
	"state" text NOT NULL,
	"payload" jsonb DEFAULT '{}' NOT NULL,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "auth"."jwks" (
	"id" text PRIMARY KEY,
	"publicKey" text NOT NULL,
	"privateKey" text NOT NULL,
	"createdAt" timestamp with time zone NOT NULL,
	"expiresAt" timestamp with time zone,
	"alg" text,
	"crv" text
);

CREATE TABLE "kabiro"."knowledge_page" (
	"id" uuid PRIMARY KEY,
	"project_id" uuid NOT NULL,
	"slug" text NOT NULL,
	"title" text NOT NULL,
	"state" text DEFAULT 'active' NOT NULL,
	"version" bigint DEFAULT 1 NOT NULL,
	"current_revision_id" uuid,
	"current_body" text NOT NULL,
	"generated_body" text NOT NULL,
	"source_commit_sha" text NOT NULL,
	"citations" jsonb DEFAULT '[]' NOT NULL,
	"created_by" uuid NOT NULL,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"parent_id" uuid,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"icon" text DEFAULT 'knowledge' NOT NULL,
	CONSTRAINT "knowledge_page_project_id_slug_key" UNIQUE("project_id","slug"),
	CONSTRAINT "knowledge_page_not_own_parent" CHECK ("parent_id" IS DISTINCT FROM "id")
);

CREATE TABLE "kabiro"."library_choice" (
	"item_kind" text,
	"item_id" uuid,
	"scope" text,
	"context_id" uuid,
	"user_id" uuid,
	"role" text,
	"state" text NOT NULL,
	"revision_id" uuid,
	"version" bigint DEFAULT 0 NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "library_choice_pkey" PRIMARY KEY("item_kind","item_id","scope","context_id","user_id","role")
);

CREATE TABLE "kabiro"."mcp_server" (
	"id" uuid PRIMARY KEY,
	"scope" text NOT NULL,
	"owner_id" uuid,
	"project_id" uuid,
	"cover_key" text,
	"latest_revision" bigint DEFAULT 0 NOT NULL,
	"current_revision_id" uuid,
	"current_content" jsonb,
	"current_content_digest" text,
	"current_created_by" uuid,
	"current_created_at" timestamp with time zone,
	"connection_revision_id" uuid,
	"connection_state" text,
	"connection_version" bigint DEFAULT 0 NOT NULL,
	"secret_key" text,
	"tools" jsonb DEFAULT '[]' NOT NULL,
	"allowed_tools" jsonb DEFAULT '[]' NOT NULL,
	"project_grants" jsonb DEFAULT '{}' NOT NULL,
	"authorized_by" uuid,
	"connection_updated_at" timestamp with time zone,
	CONSTRAINT "mcp_server_scope_check" CHECK ((("scope" = 'personal'::text) AND ("owner_id" IS NOT NULL) AND ("project_id" IS NULL)) OR (("scope" = 'project'::text) AND ("owner_id" IS NULL) AND ("project_id" IS NOT NULL)) OR (("scope" = 'system'::text) AND ("owner_id" IS NULL) AND ("project_id" IS NULL)))
);

CREATE TABLE "kabiro"."model_connection" (
	"id" uuid,
	"version" bigint,
	"provider" text NOT NULL,
	"endpoint" text NOT NULL,
	"secret_key" text NOT NULL CONSTRAINT "model_connection_secret_key_key" UNIQUE,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "model_connection_pkey" PRIMARY KEY("id","version")
);

CREATE TABLE "kabiro"."model_preference" (
	"scope_type" text,
	"scope_key" text,
	"project_id" uuid,
	"user_id" uuid,
	"version" bigint DEFAULT 1 NOT NULL,
	"connection_id" uuid,
	"connection_version" bigint,
	"settings" jsonb DEFAULT '{}' NOT NULL,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "model_preference_pkey" PRIMARY KEY("scope_type","scope_key"),
	CONSTRAINT "model_preference_connection_pair_check" CHECK (("connection_id" IS NULL) = ("connection_version" IS NULL))
);

CREATE TABLE "kabiro"."monitoring_hook" (
	"id" uuid PRIMARY KEY,
	"project_id" uuid NOT NULL,
	"name" text NOT NULL,
	"version" bigint DEFAULT 1 NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"secret_digest" text NOT NULL,
	"delegated_by" uuid NOT NULL,
	"instructions" text,
	"capture_otel_payloads" boolean DEFAULT false NOT NULL,
	"source_assignments" jsonb DEFAULT '[]' NOT NULL
);

CREATE TABLE "kabiro"."monitoring_incident" (
	"id" uuid PRIMARY KEY,
	"hook_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"fingerprint" text NOT NULL,
	"title" text NOT NULL,
	"reference" text,
	"occurrences" bigint DEFAULT 1 NOT NULL,
	"state" text DEFAULT 'queued' NOT NULL,
	"reason" text,
	"model_id" text,
	"ticket_id" uuid,
	"payload_digest" text,
	"context" text,
	"diagnosis" jsonb,
	"model_connection" jsonb,
	"skill_assignment" jsonb,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"settled_at" timestamp with time zone,
	CONSTRAINT "monitoring_incident_hook_id_fingerprint_key" UNIQUE("hook_id","fingerprint")
);

CREATE TABLE "auth"."oauthAccessToken" (
	"id" text PRIMARY KEY,
	"token" text CONSTRAINT "oauthAccessToken_token_key" UNIQUE,
	"clientId" text NOT NULL,
	"sessionId" uuid,
	"userId" uuid,
	"referenceId" text,
	"authorizationCodeId" text,
	"resources" text[],
	"requestedUserInfoClaims" text[],
	"refreshId" text,
	"expiresAt" timestamp with time zone,
	"createdAt" timestamp with time zone,
	"revoked" timestamp with time zone,
	"confirmation" jsonb,
	"scopes" text[] NOT NULL
);

CREATE TABLE "auth"."oauthClient" (
	"id" text PRIMARY KEY,
	"clientId" text NOT NULL CONSTRAINT "oauthClient_clientId_key" UNIQUE,
	"clientSecret" text,
	"clientDiscoveryId" text,
	"disabled" boolean DEFAULT false,
	"skipConsent" boolean,
	"enableEndSession" boolean,
	"subjectType" text,
	"scopes" text[],
	"clientCredentialsScopes" text[] DEFAULT '{}'::text[],
	"userId" uuid,
	"createdAt" timestamp with time zone,
	"updatedAt" timestamp with time zone,
	"name" text,
	"uri" text,
	"icon" text,
	"contacts" text[],
	"tos" text,
	"policy" text,
	"softwareId" text,
	"softwareVersion" text,
	"softwareStatement" text,
	"redirectUris" text[] NOT NULL,
	"postLogoutRedirectUris" text[],
	"backchannelLogoutUri" text,
	"backchannelLogoutSessionRequired" boolean,
	"tokenEndpointAuthMethod" text,
	"applicationType" text,
	"jwks" text,
	"jwksUri" text,
	"grantTypes" text[],
	"responseTypes" text[],
	"requirePKCE" boolean,
	"dpopBoundAccessTokens" boolean DEFAULT false,
	"referenceId" text,
	"metadata" jsonb
);

CREATE TABLE "auth"."oauthClientAssertion" (
	"id" text PRIMARY KEY,
	"expiresAt" timestamp with time zone NOT NULL
);

CREATE TABLE "auth"."oauthClientResource" (
	"id" text PRIMARY KEY,
	"clientId" text NOT NULL,
	"resourceId" text NOT NULL,
	"metadata" jsonb,
	"createdAt" timestamp with time zone
);

CREATE TABLE "auth"."oauthConsent" (
	"id" text PRIMARY KEY,
	"clientId" text NOT NULL,
	"userId" uuid,
	"referenceId" text,
	"resources" text[],
	"requestedUserInfoClaims" text[],
	"scopes" text[] NOT NULL,
	"createdAt" timestamp with time zone,
	"updatedAt" timestamp with time zone
);

CREATE TABLE "auth"."oauthRefreshToken" (
	"id" text PRIMARY KEY,
	"token" text NOT NULL CONSTRAINT "oauthRefreshToken_token_key" UNIQUE,
	"clientId" text NOT NULL,
	"sessionId" uuid,
	"userId" uuid NOT NULL,
	"referenceId" text,
	"authorizationCodeId" text,
	"resources" text[],
	"requestedUserInfoClaims" text[],
	"expiresAt" timestamp with time zone,
	"createdAt" timestamp with time zone,
	"revoked" timestamp with time zone,
	"rotatedAt" timestamp with time zone,
	"rotationReplayResponse" text,
	"rotationReplayExpiresAt" timestamp with time zone,
	"authTime" timestamp with time zone,
	"confirmation" jsonb,
	"scopes" text[] NOT NULL
);

CREATE TABLE "auth"."oauthResource" (
	"id" text PRIMARY KEY,
	"identifier" text NOT NULL CONSTRAINT "oauthResource_identifier_key" UNIQUE,
	"name" text NOT NULL,
	"accessTokenTtl" integer,
	"refreshTokenTtl" integer,
	"signingAlgorithm" text,
	"signingKeyId" text,
	"allowedScopes" text[],
	"customClaims" jsonb,
	"dpopBoundAccessTokensRequired" boolean DEFAULT false,
	"disabled" boolean DEFAULT false,
	"createdAt" timestamp with time zone,
	"updatedAt" timestamp with time zone,
	"policyVersion" integer DEFAULT 1,
	"metadata" jsonb
);

CREATE TABLE "kabiro"."project" (
	"id" uuid PRIMARY KEY,
	"slug" text NOT NULL CONSTRAINT "project_slug_key" UNIQUE,
	"name" text NOT NULL,
	"repository_url" text NOT NULL,
	"default_branch" text NOT NULL,
	"actor_template_path" text NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"desktop_background_key" text DEFAULT 'seaport-at-sunrise' NOT NULL,
	"otel_topology" jsonb,
	"delivery_queue_change_id" uuid CONSTRAINT "project_delivery_queue_change_id_key" UNIQUE,
	"staging_preview" jsonb,
	"setup_readiness" jsonb DEFAULT '{}' NOT NULL,
	"setup_state" jsonb DEFAULT '{}' NOT NULL,
	"knowledge_state" jsonb DEFAULT '{}' NOT NULL,
	"execution_policy" jsonb,
	"environments" jsonb DEFAULT '{}' NOT NULL,
	CONSTRAINT "project_actor_template_path_check" CHECK (("actor_template_path" <> ''::text) AND ("actor_template_path" !~ '(^/|(^|/)\.\.(/|$))'::text))
);

CREATE TABLE "kabiro"."project_agent_eval_result" (
	"id" uuid PRIMARY KEY,
	"project_id" uuid NOT NULL,
	"agent_slug" text NOT NULL,
	"eval_key" text NOT NULL,
	"last_status" text DEFAULT 'pending' NOT NULL,
	"last_score" double precision,
	"last_output" text,
	"last_reason" text,
	"last_duration_ms" integer,
	"last_tools" jsonb DEFAULT '[]' NOT NULL,
	"last_run_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_agent_eval_result_key" UNIQUE("project_id","agent_slug","eval_key")
);

CREATE TABLE "kabiro"."project_agent_run" (
	"id" uuid PRIMARY KEY,
	"project_id" uuid NOT NULL,
	"agent_slug" text NOT NULL,
	"thread_id" text,
	"source" text DEFAULT 'studio' NOT NULL,
	"environment" text,
	"prompt_version" text,
	"feedback_score" double precision,
	"trace_id" text,
	"kind" text NOT NULL,
	"entity_name" text NOT NULL,
	"status" text NOT NULL,
	"input_text" text NOT NULL,
	"output_text" text DEFAULT '' NOT NULL,
	"error_message" text,
	"model_id" text,
	"duration_ms" integer DEFAULT 0 NOT NULL,
	"input_tokens" integer,
	"output_tokens" integer,
	"steps" jsonb DEFAULT '[]' NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "kabiro"."project_membership" (
	"project_id" uuid,
	"user_id" uuid,
	"role" text NOT NULL,
	"updated_by" uuid NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"manage_project" boolean DEFAULT false NOT NULL,
	CONSTRAINT "project_membership_pkey" PRIMARY KEY("project_id","user_id")
);

CREATE TABLE "kabiro"."project_release" (
	"id" uuid PRIMARY KEY,
	"project_id" uuid NOT NULL,
	"command_id" uuid NOT NULL CONSTRAINT "project_release_command_id_key" UNIQUE,
	"version" text NOT NULL,
	"commit_sha" text NOT NULL,
	"contract" jsonb,
	"notes" text NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"published_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"run_id" bigint,
	"run_url" text,
	"release_url" text,
	"artifacts" jsonb DEFAULT '[]' NOT NULL,
	"attempt" jsonb,
	"failure" text,
	CONSTRAINT "project_release_project_id_version_key" UNIQUE("project_id","version")
);

CREATE TABLE "kabiro"."project_release_grant" (
	"id" uuid PRIMARY KEY,
	"project_id" uuid NOT NULL,
	"active_key" text,
	"state" text NOT NULL,
	"name" text NOT NULL,
	"scope" text NOT NULL,
	"username" text NOT NULL,
	"secret_key" text NOT NULL,
	"created_by" uuid,
	"release_id" uuid,
	"token_id" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "kabiro"."review_feedback" (
	"id" uuid PRIMARY KEY,
	"change_id" uuid NOT NULL,
	"author_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"state" text DEFAULT 'open' NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"commit_sha" text NOT NULL,
	"annotation" jsonb,
	"mentioned_user_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"media_id" uuid,
	"resolved_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "kabiro"."review_feedback_message" (
	"id" uuid PRIMARY KEY,
	"feedback_id" uuid NOT NULL,
	"author_id" uuid NOT NULL,
	"body" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);

CREATE TABLE "kabiro"."review_media" (
	"id" uuid PRIMARY KEY,
	"change_id" uuid NOT NULL,
	"review_id" uuid,
	"browser_session_id" uuid,
	"created_by" uuid,
	"kind" text NOT NULL,
	"commit_sha" text NOT NULL,
	"runtime_attempt_id" uuid,
	"source_context" jsonb,
	"state" text NOT NULL,
	"byte_length" integer,
	"sha256" text,
	"duration_ms" integer,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"completed_at" timestamp with time zone,
	"deleted_at" timestamp with time zone,
	"object_deleted_at" timestamp with time zone,
	CONSTRAINT "review_media_browser_session_id_kind_key" UNIQUE("browser_session_id","kind")
);

CREATE TABLE "kabiro"."runtime_attempt" (
	"id" uuid PRIMARY KEY,
	"project_id" uuid NOT NULL,
	"change_id" uuid,
	"workspace_id" uuid,
	"generation" bigint NOT NULL,
	"revision" text NOT NULL,
	"state" text NOT NULL,
	"failure" text,
	"declared_apps" jsonb DEFAULT '[]' NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"isolated_kind" text,
	"isolated_owner_id" uuid,
	"verification_id" uuid,
	"ready_at" timestamp with time zone,
	"app_ready_at" jsonb DEFAULT '{}' NOT NULL,
	"atespace" text,
	"actor_uid" uuid CONSTRAINT "runtime_attempt_actor_uid_key" UNIQUE,
	"cpu_milli" integer DEFAULT 1500 NOT NULL,
	"memory_mib" integer DEFAULT 1024 NOT NULL,
	"deleted_at" timestamp with time zone,
	"observation" jsonb,
	"meta" jsonb DEFAULT '{}' NOT NULL,
	"provision_intent" jsonb,
	"preview_desktop" jsonb,
	CONSTRAINT "runtime_attempt_native_owner" CHECK ((
        ("workspace_id" IS NOT NULL AND "isolated_kind" IS NULL AND "verification_id" IS NULL AND "isolated_owner_id" IS NULL)
        OR ("workspace_id" IS NULL AND "change_id" IS NULL AND (
          ("isolated_kind" = 'verification'::text AND "verification_id" IS NOT NULL AND "isolated_owner_id" IS NULL)
          OR ("isolated_kind" = ANY (ARRAY['staging'::text, 'publication'::text]) AND "verification_id" IS NULL AND "isolated_owner_id" IS NOT NULL)
        ))
      ) IS TRUE)
);

CREATE TABLE "kabiro"."schema_migration" (
	"version" integer PRIMARY KEY,
	"applied_at" timestamp with time zone DEFAULT now() NOT NULL,
	"source_digest" text NOT NULL
);

CREATE TABLE "kabiro"."skill" (
	"id" uuid PRIMARY KEY,
	"scope" text NOT NULL,
	"owner_id" uuid,
	"project_id" uuid,
	"cover_key" text,
	"latest_revision" bigint DEFAULT 0 NOT NULL,
	"current_revision_id" uuid,
	"current_content" jsonb,
	"current_content_digest" text,
	"current_created_by" uuid,
	"current_created_at" timestamp with time zone,
	CONSTRAINT "skill_scope_check" CHECK ((("scope" = 'personal'::text) AND ("owner_id" IS NOT NULL) AND ("project_id" IS NULL)) OR (("scope" = 'project'::text) AND ("owner_id" IS NULL) AND ("project_id" IS NOT NULL)) OR (("scope" = 'system'::text) AND ("owner_id" IS NULL) AND ("project_id" IS NULL)))
);

CREATE TABLE "auth"."ssoProvider" (
	"id" text PRIMARY KEY,
	"issuer" text NOT NULL,
	"oidcConfig" text,
	"samlConfig" text,
	"userId" uuid,
	"providerId" text NOT NULL CONSTRAINT "ssoProvider_providerId_key" UNIQUE,
	"organizationId" text,
	"domain" text NOT NULL
);

CREATE TABLE "kabiro"."ticket" (
	"id" uuid PRIMARY KEY,
	"project_id" uuid NOT NULL,
	"title" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"state" text DEFAULT 'inbox' NOT NULL,
	"version" bigint DEFAULT 1 NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"epic_id" uuid,
	"source_ticket_id" uuid,
	"trashed_at" timestamp with time zone,
	"trashed_by" uuid,
	"trash_stop_pending" boolean DEFAULT false NOT NULL,
	"trash_error" text,
	"converted_to_epic_id" uuid,
	"responsible_user_id" uuid,
	"approved_requirement_revision_id" uuid,
	"approved_technical_design_revision_id" uuid,
	"requirement_approved_by" uuid,
	"requirement_approved_at" timestamp with time zone,
	"follower_overrides" jsonb DEFAULT '{}' NOT NULL,
	"follow_up_source" jsonb
);

CREATE TABLE "kabiro"."ticket_conversation" (
	"id" uuid PRIMARY KEY,
	"project_id" uuid NOT NULL,
	"ticket_id" uuid,
	"space" text DEFAULT 'project' NOT NULL,
	"mode" text DEFAULT 'plan' NOT NULL,
	"version" bigint DEFAULT 1 NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"active_coding_context_id" uuid
);

CREATE TABLE "kabiro"."ticket_dependency" (
	"project_id" uuid,
	"ticket_id" uuid,
	"prerequisite_id" uuid,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ticket_dependency_pkey" PRIMARY KEY("project_id","ticket_id","prerequisite_id"),
	CONSTRAINT "ticket_dependency_check" CHECK ("ticket_id" <> "prerequisite_id")
);

CREATE TABLE "kabiro"."ticket_revision" (
	"id" uuid PRIMARY KEY,
	"ticket_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"ordinal" integer NOT NULL,
	"requirement_revision_id" uuid,
	"previous_revision_id" uuid,
	"canonical_content" text NOT NULL,
	"content_digest" text NOT NULL,
	"author_kind" text DEFAULT 'human' NOT NULL,
	"proposal_entry_id" uuid CONSTRAINT "ticket_revision_proposal_entry_id_key" UNIQUE,
	"turn_id" uuid CONSTRAINT "ticket_revision_turn_id_key" UNIQUE,
	"planning_turn_id" uuid,
	"meta" jsonb DEFAULT '{}' NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ticket_revision_ticket_kind_ordinal_key" UNIQUE("ticket_id","kind","ordinal"),
	CONSTRAINT "ticket_revision_requirement_kind_check" CHECK ("kind" <> 'requirement'::text OR "requirement_revision_id" IS NULL)
);

CREATE TABLE "kabiro"."usage_operation" (
	"id" text PRIMARY KEY,
	"project_id" uuid,
	"user_id" uuid,
	"purpose" text NOT NULL,
	"engine" text NOT NULL,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"steps" integer DEFAULT 0 NOT NULL,
	"input_tokens" bigint DEFAULT 0 NOT NULL,
	"output_tokens" bigint DEFAULT 0 NOT NULL,
	"cache_read_tokens" bigint DEFAULT 0 NOT NULL,
	"cache_write_tokens" bigint DEFAULT 0 NOT NULL,
	"has_unknown" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"settled_at" timestamp with time zone,
	"outcome" text
);

CREATE TABLE "kabiro"."user_ssh_key" (
	"id" uuid PRIMARY KEY,
	"user_id" uuid NOT NULL,
	"title" text NOT NULL,
	"key_type" text NOT NULL,
	"public_key" text NOT NULL,
	"fingerprint" text NOT NULL CONSTRAINT "user_ssh_key_fingerprint_key" UNIQUE,
	"last_used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "kabiro"."verification" (
	"id" uuid PRIMARY KEY,
	"change_id" uuid NOT NULL,
	"commit_sha" text NOT NULL,
	"pull_request_number" bigint NOT NULL,
	"action_run_id" bigint,
	"action_run_url" text,
	"runtime_attempt_id" uuid CONSTRAINT "verification_runtime_attempt_id_key" UNIQUE,
	"state" text DEFAULT 'pending' NOT NULL,
	"summary" text,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	"meta" jsonb DEFAULT '{}' NOT NULL,
	CONSTRAINT "verification_change_id_commit_sha_key" UNIQUE("change_id","commit_sha")
);

CREATE TABLE "kabiro"."workspace_coding_session" (
	"id" uuid PRIMARY KEY,
	"workspace_id" uuid NOT NULL,
	"space" text DEFAULT 'ide' NOT NULL,
	"title" text DEFAULT '' NOT NULL,
	"runtime_attempt_id" uuid,
	"opencode_session_id" text NOT NULL,
	"state" text DEFAULT 'idle' NOT NULL,
	"active_prompt_id" text,
	"model_id" text,
	"model_connection" jsonb,
	"coding_reasoning" text,
	"last_error" text,
	"last_checkpoint_tree" text,
	"cached_messages" jsonb DEFAULT '[]' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE INDEX "agent_turn_change_id_idx" ON "kabiro"."agent_turn" ("change_id","created_at","id");
CREATE INDEX "agent_turn_conversation_id_idx" ON "kabiro"."agent_turn" ("conversation_id");
CREATE INDEX "agent_turn_ticket_id_idx" ON "kabiro"."agent_turn" ("ticket_id");
CREATE INDEX "agent_turn_project_state_idx" ON "kabiro"."agent_turn" ("project_id","state");
CREATE INDEX "agent_turn_project_created_by_idx" ON "kabiro"."agent_turn" ("project_id","created_by");
CREATE INDEX "agent_turn_mentioned_user_ids_idx" ON "kabiro"."agent_turn" USING gin ("mentioned_user_ids");
CREATE INDEX "agent_turn_coding_runtime_attempt_idx" ON "kabiro"."agent_turn" ("coding_runtime_attempt_id") WHERE "coding_runtime_attempt_id" IS NOT NULL;
CREATE UNIQUE INDEX "agent_turn_active_boundary_uidx" ON "kabiro"."agent_turn" ("project_id",(CASE WHEN "change_id" IS NULL AND ("input" ->> 'contextId'::text) IS NOT NULL THEN 'context:'::text || ("input" ->> 'contextId'::text) ELSE COALESCE("ticket_id"::text, 'draft:'::text || "created_by"::text) END)) WHERE "state" = ANY (ARRAY['pending'::text, 'dispatching'::text, 'running'::text]);
CREATE UNIQUE INDEX "agent_turn_unresolved_change_boundary_uidx" ON "kabiro"."agent_turn" ("project_id","ticket_id") WHERE "change_id" IS NOT NULL AND "state" = ANY (ARRAY['pending'::text, 'dispatching'::text, 'running'::text]);
CREATE INDEX "attachment_project_storage" ON "kabiro"."attachment" ("project_id","state");
CREATE INDEX "attachment_sweep_idx" ON "kabiro"."attachment" ("created_at","id") WHERE "state" <> 'deleted'::text;
CREATE INDEX "auth_account_user_idx" ON "auth"."account" ("user_id");
CREATE INDEX "external_identity_user_idx" ON "auth"."external_identity" ("user_id");
CREATE INDEX "auth_session_user_idx" ON "auth"."session" ("user_id");
CREATE INDEX "session_expires_at_idx" ON "auth"."session" ("expires_at");
CREATE INDEX "auth_verification_identifier_idx" ON "auth"."verification" ("identifier");
CREATE INDEX "auth_verification_expires_at_idx" ON "auth"."verification" ("expires_at");
CREATE UNIQUE INDEX "browser_session_one_open_per_turn_uidx" ON "kabiro"."browser_session" ("turn_id") WHERE "state" <> 'closed'::text;
CREATE INDEX "browser_session_attempt_state_idx" ON "kabiro"."browser_session" ("runtime_attempt_id","state");
CREATE INDEX "browser_session_change_open_idx" ON "kabiro"."browser_session" ("change_id") WHERE "state" <> 'closed'::text;
CREATE INDEX "browser_session_open_native_idx" ON "kabiro"."browser_session" ("project_id") WHERE "native" IS NOT NULL AND ("native"->>'actorDeletedAt') IS NULL;
CREATE INDEX "candidate_review_change_idx" ON "kabiro"."candidate_review" ("change_id");
CREATE INDEX "change_project_created_idx" ON "kabiro"."change" ("project_id","created_at");
CREATE INDEX "change_project_state_idx" ON "kabiro"."change" ("project_id","state");
CREATE INDEX "change_ticket_id_idx" ON "kabiro"."change" ("ticket_id");
CREATE INDEX "change_reconcilable_idx" ON "kabiro"."change" ("created_at","id") WHERE "head_sha" IS NOT NULL AND "state" NOT IN ('delivered'::text, 'cancelled'::text);
CREATE UNIQUE INDEX "change_one_active_per_ticket" ON "kabiro"."change" ("ticket_id") WHERE "state" = ANY (ARRAY['starting'::text, 'active'::text, 'cancelling'::text]);
CREATE UNIQUE INDEX "change_opencode_session_uidx" ON "kabiro"."change" ("opencode_session_id") WHERE "opencode_session_id" IS NOT NULL;
CREATE INDEX "conversation_context_conv_idx" ON "kabiro"."conversation_context" ("conversation_id","ordinal");
CREATE INDEX "conversation_entry_conversation_kind_ordinal_idx" ON "kabiro"."conversation_entry" ("conversation_id","kind","ordinal");
CREATE INDEX "conversation_entry_created_by_idx" ON "kabiro"."conversation_entry" ("created_by") WHERE "created_by" IS NOT NULL;
CREATE INDEX "conversation_entry_mentioned_user_ids_idx" ON "kabiro"."conversation_entry" USING gin ("mentioned_user_ids");
CREATE UNIQUE INDEX "conversation_entry_question_answer_uidx" ON "kabiro"."conversation_entry" ("in_reply_to_entry_id") WHERE "kind" = 'answer'::text AND "in_reply_to_entry_id" IS NOT NULL;
CREATE UNIQUE INDEX "conversation_entry_requirement_uidx" ON "kabiro"."conversation_entry" ("requirement_revision_id") WHERE "requirement_revision_id" IS NOT NULL;
CREATE UNIQUE INDEX "development_workspace_one_per_ticket" ON "kabiro"."development_workspace" ("ticket_id") WHERE "kind" = 'ticket'::text;
CREATE UNIQUE INDEX "development_workspace_one_personal_per_user_project" ON "kabiro"."development_workspace" ("project_id","owner_user_id") WHERE "kind" = 'personal'::text;
CREATE INDEX "development_workspace_personal_owner_idx" ON "kabiro"."development_workspace" ("owner_user_id") WHERE "kind" = 'personal'::text;
CREATE INDEX "epic_project_parent_idx" ON "kabiro"."epic" ("project_id","parent_id");
CREATE INDEX "epic_research_idx" ON "kabiro"."epic" USING gin (research_vector(title, description) tsvector_ops);
CREATE INDEX "epic_title_trgm_idx" ON "kabiro"."epic" USING gin (lower(title) gin_trgm_ops);
CREATE INDEX "inbox_item_user_updated_idx" ON "kabiro"."inbox_item" ("user_id","updated_at");
CREATE INDEX "inbox_item_project_idx" ON "kabiro"."inbox_item" ("project_id");
CREATE INDEX "inbox_item_ticket_idx" ON "kabiro"."inbox_item" ("ticket_id");
CREATE INDEX "knowledge_page_parent_order" ON "kabiro"."knowledge_page" ("project_id","parent_id","sort_order","id");
CREATE INDEX "knowledge_research_idx" ON "kabiro"."knowledge_page" USING gin (research_vector(title, current_body) tsvector_ops);
CREATE INDEX "knowledge_title_trgm_idx" ON "kabiro"."knowledge_page" USING gin (lower(title) gin_trgm_ops);
CREATE INDEX "library_choice_item_idx" ON "kabiro"."library_choice" ("item_kind","item_id");
CREATE INDEX "library_choice_context_idx" ON "kabiro"."library_choice" ("context_id");
CREATE INDEX "mcp_server_project_idx" ON "kabiro"."mcp_server" ("project_id");
CREATE INDEX "mcp_server_owner_idx" ON "kabiro"."mcp_server" ("owner_id");
CREATE INDEX "mcp_server_current_revision_idx" ON "kabiro"."mcp_server" ("current_revision_id");
CREATE INDEX "monitoring_hook_project_idx" ON "kabiro"."monitoring_hook" ("project_id");
CREATE INDEX "monitoring_incident_project_seen_idx" ON "kabiro"."monitoring_incident" ("project_id","last_seen_at");
CREATE INDEX "monitoring_pending" ON "kabiro"."monitoring_incident" ("project_id","received_at","id") WHERE "state" = ANY (ARRAY['queued'::text, 'diagnosing'::text]);
CREATE UNIQUE INDEX "monitoring_ticket" ON "kabiro"."monitoring_incident" ("ticket_id") WHERE "ticket_id" IS NOT NULL;
CREATE UNIQUE INDEX "monitoring_incident_project_diagnosing_idx" ON "kabiro"."monitoring_incident" ("project_id") WHERE "state" = 'diagnosing'::text;
CREATE INDEX "oauthAccessToken_authorizationCodeId_idx" ON "auth"."oauthAccessToken" ("authorizationCodeId");
CREATE INDEX "oauthAccessToken_clientId_idx" ON "auth"."oauthAccessToken" ("clientId");
CREATE INDEX "oauthAccessToken_refreshId_idx" ON "auth"."oauthAccessToken" ("refreshId");
CREATE INDEX "oauthAccessToken_sessionId_idx" ON "auth"."oauthAccessToken" ("sessionId");
CREATE INDEX "oauthAccessToken_userId_idx" ON "auth"."oauthAccessToken" ("userId");
CREATE INDEX "oauthClient_userId_idx" ON "auth"."oauthClient" ("userId");
CREATE UNIQUE INDEX "oauthClientResource_clientId_resourceId_idx" ON "auth"."oauthClientResource" ("clientId","resourceId");
CREATE INDEX "oauthClientResource_resourceId_idx" ON "auth"."oauthClientResource" ("resourceId");
CREATE INDEX "oauthConsent_clientId_idx" ON "auth"."oauthConsent" ("clientId");
CREATE INDEX "oauthConsent_userId_idx" ON "auth"."oauthConsent" ("userId");
CREATE INDEX "oauthRefreshToken_authorizationCodeId_idx" ON "auth"."oauthRefreshToken" ("authorizationCodeId");
CREATE INDEX "oauthRefreshToken_clientId_idx" ON "auth"."oauthRefreshToken" ("clientId");
CREATE INDEX "oauthRefreshToken_sessionId_idx" ON "auth"."oauthRefreshToken" ("sessionId");
CREATE INDEX "oauthRefreshToken_userId_idx" ON "auth"."oauthRefreshToken" ("userId");
CREATE INDEX "project_agent_eval_result_project_slug_idx" ON "kabiro"."project_agent_eval_result" ("project_id","agent_slug");
CREATE INDEX "project_agent_run_project_slug_created_idx" ON "kabiro"."project_agent_run" ("project_id","agent_slug","created_at");
CREATE INDEX "project_agent_run_project_source_created_idx" ON "kabiro"."project_agent_run" ("project_id","source","created_at");
CREATE INDEX "project_agent_run_trace_idx" ON "kabiro"."project_agent_run" ("project_id","trace_id");
CREATE INDEX "project_agent_run_source_created_idx" ON "kabiro"."project_agent_run" ("created_at") WHERE "source" = 'production'::text;
CREATE INDEX "project_membership_user_idx" ON "kabiro"."project_membership" ("user_id","project_id");
CREATE UNIQUE INDEX "project_release_one_active" ON "kabiro"."project_release" ("project_id") WHERE "state" = ANY (ARRAY['pending'::text, 'dispatching'::text, 'running'::text, 'checking'::text, 'publishing'::text]) AND "ended_at" IS NULL;
CREATE INDEX "project_release_active_attempt_idx" ON "kabiro"."project_release" ("id") WHERE "attempt" IS NOT NULL AND ("attempt"->>'completedAt') IS NULL;
CREATE INDEX "project_release_project_published_idx" ON "kabiro"."project_release" ("project_id","published_at","id");
CREATE INDEX "project_release_grant_project_idx" ON "kabiro"."project_release_grant" ("project_id","created_at");
CREATE UNIQUE INDEX "project_release_grant_active_key_uidx" ON "kabiro"."project_release_grant" ("project_id","active_key") WHERE "active_key" IS NOT NULL;
CREATE INDEX "review_feedback_change_idx" ON "kabiro"."review_feedback" ("change_id","created_at");
CREATE INDEX "review_feedback_mentioned_user_ids_idx" ON "kabiro"."review_feedback" USING gin ("mentioned_user_ids");
CREATE INDEX "review_feedback_message_feedback_idx" ON "kabiro"."review_feedback_message" ("feedback_id","created_at","id");
CREATE INDEX "review_media_retention" ON "kabiro"."review_media" ("change_id","kind","state");
CREATE INDEX "review_media_sweep_idx" ON "kabiro"."review_media" ("state","kind","created_at") WHERE "object_deleted_at" IS NULL;
CREATE INDEX "runtime_attempt_active_isolated_idx" ON "kabiro"."runtime_attempt" ("project_id","isolated_kind","state") WHERE "isolated_kind" IS NOT NULL AND "state" = ANY (ARRAY['starting'::text, 'ready'::text]);
CREATE UNIQUE INDEX "runtime_attempt_change_generation_uidx" ON "kabiro"."runtime_attempt" ("change_id","generation") WHERE "change_id" IS NOT NULL;
CREATE UNIQUE INDEX "runtime_attempt_one_active_per_change" ON "kabiro"."runtime_attempt" ("change_id") WHERE "change_id" IS NOT NULL AND "state" <> ALL (ARRAY['stopped'::text, 'failed'::text]);
CREATE UNIQUE INDEX "runtime_attempt_one_active_per_workspace" ON "kabiro"."runtime_attempt" ("workspace_id") WHERE "workspace_id" IS NOT NULL AND "state" <> ALL (ARRAY['stopped'::text, 'failed'::text]);
CREATE UNIQUE INDEX "runtime_attempt_workspace_generation_uidx" ON "kabiro"."runtime_attempt" ("workspace_id","generation") WHERE "workspace_id" IS NOT NULL;
CREATE UNIQUE INDEX "runtime_attempt_verification_generation_uidx" ON "kabiro"."runtime_attempt" ("verification_id","generation") WHERE "verification_id" IS NOT NULL;
CREATE UNIQUE INDEX "runtime_attempt_isolated_owner_generation_uidx" ON "kabiro"."runtime_attempt" ("isolated_owner_id","isolated_kind","generation") WHERE "isolated_owner_id" IS NOT NULL;
CREATE INDEX "runtime_attempt_state_updated_at_idx" ON "kabiro"."runtime_attempt" ("state","updated_at");
CREATE INDEX "runtime_attempt_project_created_at_idx" ON "kabiro"."runtime_attempt" ("project_id","created_at");
CREATE INDEX "runtime_attempt_project_state_created_at_idx" ON "kabiro"."runtime_attempt" ("project_id","state","created_at");
CREATE INDEX "runtime_attempt_active_alloc_idx" ON "kabiro"."runtime_attempt" ("project_id") WHERE "atespace" IS NOT NULL AND "deleted_at" IS NULL AND "state" <> 'paused'::text;
CREATE INDEX "runtime_attempt_preview_desktop_open_idx" ON "kabiro"."runtime_attempt" ("project_id") WHERE "preview_desktop" IS NOT NULL AND (("preview_desktop"->>'actorDeletedAt') IS NULL OR ("preview_desktop"->>'templateDeletedAt') IS NULL);
CREATE INDEX "skill_project_idx" ON "kabiro"."skill" ("project_id");
CREATE INDEX "skill_owner_idx" ON "kabiro"."skill" ("owner_id");
CREATE INDEX "skill_current_revision_idx" ON "kabiro"."skill" ("current_revision_id");
CREATE INDEX "ticket_epic_idx" ON "kabiro"."ticket" ("project_id","epic_id");
CREATE INDEX "ticket_source_ticket_idx" ON "kabiro"."ticket" ("source_ticket_id") WHERE "source_ticket_id" IS NOT NULL;
CREATE INDEX "ticket_project_updated_idx" ON "kabiro"."ticket" ("project_id","updated_at","id");
CREATE INDEX "ticket_active_board_idx" ON "kabiro"."ticket" ("project_id","updated_at","id") WHERE "trashed_at" IS NULL AND "converted_to_epic_id" IS NULL AND "state" NOT IN ('done'::text, 'cancelled'::text);
CREATE INDEX "ticket_research_idx" ON "kabiro"."ticket" USING gin (research_vector(title, description) tsvector_ops);
CREATE INDEX "ticket_title_trgm_idx" ON "kabiro"."ticket" USING gin (lower(title) gin_trgm_ops);
CREATE INDEX "ticket_conversation_project_ticket_idx" ON "kabiro"."ticket_conversation" ("project_id") WHERE "ticket_id" IS NOT NULL;
CREATE UNIQUE INDEX "ticket_conversation_project_draft_uidx" ON "kabiro"."ticket_conversation" ("project_id","created_by","space") WHERE "ticket_id" IS NULL;
CREATE UNIQUE INDEX "ticket_conversation_ticket_uidx" ON "kabiro"."ticket_conversation" ("ticket_id") WHERE "ticket_id" IS NOT NULL;
CREATE INDEX "ticket_dependency_prerequisite_idx" ON "kabiro"."ticket_dependency" ("project_id","prerequisite_id");
CREATE INDEX "ticket_revision_research_idx" ON "kabiro"."ticket_revision" USING gin (research_vector((meta ->> 'title'::text), canonical_content) tsvector_ops) WHERE "kind" IN ('document'::text, 'requirement'::text);
CREATE INDEX "usage_operation_scope_time_idx" ON "kabiro"."usage_operation" ("project_id","created_at");
CREATE INDEX "usage_operation_user_time_idx" ON "kabiro"."usage_operation" ("user_id","created_at");
CREATE INDEX "usage_operation_created_at_idx" ON "kabiro"."usage_operation" ("created_at");
CREATE INDEX "user_ssh_key_user_created_idx" ON "kabiro"."user_ssh_key" ("user_id","created_at");
CREATE UNIQUE INDEX "verification_one_active_per_change" ON "kabiro"."verification" ("change_id") WHERE "state" = ANY (ARRAY['pending'::text, 'runner-starting'::text, 'running'::text]);
CREATE INDEX "workspace_coding_session_workspace_space_idx" ON "kabiro"."workspace_coding_session" ("workspace_id","space","updated_at");
ALTER TABLE "kabiro"."agent_turn" ADD CONSTRAINT "agent_turn_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "kabiro"."project"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."agent_turn" ADD CONSTRAINT "agent_turn_ticket_id_ticket_id_fkey" FOREIGN KEY ("ticket_id") REFERENCES "kabiro"."ticket"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."agent_turn" ADD CONSTRAINT "agent_turn_conversation_id_ticket_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "kabiro"."ticket_conversation"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."agent_turn" ADD CONSTRAINT "agent_turn_created_by_user_id_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."agent_turn" ADD CONSTRAINT "agent_turn_change_id_fkey" FOREIGN KEY ("change_id") REFERENCES "kabiro"."change"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."agent_turn" ADD CONSTRAINT "agent_turn_coding_runtime_attempt_id_fkey" FOREIGN KEY ("coding_runtime_attempt_id") REFERENCES "kabiro"."runtime_attempt"("id");
ALTER TABLE "kabiro"."attachment" ADD CONSTRAINT "attachment_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "kabiro"."project"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."attachment" ADD CONSTRAINT "attachment_owner_id_user_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "auth"."user"("id");
ALTER TABLE "auth"."account" ADD CONSTRAINT "account_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."user"("id") ON DELETE CASCADE;
ALTER TABLE "auth"."external_identity" ADD CONSTRAINT "external_identity_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."user"("id") ON DELETE CASCADE;
ALTER TABLE "auth"."session" ADD CONSTRAINT "session_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."user"("id") ON DELETE CASCADE;
ALTER TABLE "auth"."user" ADD CONSTRAINT "user_disabled_by_fkey" FOREIGN KEY ("disabled_by") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."browser_session" ADD CONSTRAINT "browser_session_runtime_attempt_id_runtime_attempt_id_fkey" FOREIGN KEY ("runtime_attempt_id") REFERENCES "kabiro"."runtime_attempt"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."browser_session" ADD CONSTRAINT "browser_session_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "kabiro"."project"("id");
ALTER TABLE "kabiro"."browser_session" ADD CONSTRAINT "browser_session_turn_id_agent_turn_id_fkey" FOREIGN KEY ("turn_id") REFERENCES "kabiro"."agent_turn"("id");
ALTER TABLE "kabiro"."browser_session" ADD CONSTRAINT "browser_session_change_id_change_id_fkey" FOREIGN KEY ("change_id") REFERENCES "kabiro"."change"("id");
ALTER TABLE "kabiro"."candidate_review" ADD CONSTRAINT "candidate_review_verification_id_verification_id_fkey" FOREIGN KEY ("verification_id") REFERENCES "kabiro"."verification"("id");
ALTER TABLE "kabiro"."candidate_review" ADD CONSTRAINT "candidate_review_change_id_change_id_fkey" FOREIGN KEY ("change_id") REFERENCES "kabiro"."change"("id");
ALTER TABLE "kabiro"."candidate_review" ADD CONSTRAINT "candidate_review_created_by_user_id_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."candidate_review" ADD CONSTRAINT "candidate_review_turn_id_agent_turn_id_fkey" FOREIGN KEY ("turn_id") REFERENCES "kabiro"."agent_turn"("id");
ALTER TABLE "kabiro"."candidate_review" ADD CONSTRAINT "candidate_review_focus_fkey" FOREIGN KEY ("focus_review_id") REFERENCES "kabiro"."candidate_review"("id");
ALTER TABLE "kabiro"."candidate_review" ADD CONSTRAINT "candidate_review_supersedes_id_fkey" FOREIGN KEY ("supersedes_id") REFERENCES "kabiro"."candidate_review"("id");
ALTER TABLE "kabiro"."change" ADD CONSTRAINT "change_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "kabiro"."project"("id");
ALTER TABLE "kabiro"."change" ADD CONSTRAINT "change_ticket_id_ticket_id_fkey" FOREIGN KEY ("ticket_id") REFERENCES "kabiro"."ticket"("id");
ALTER TABLE "kabiro"."change" ADD CONSTRAINT "change_approved_requirement_revision_id_ticket_revision_id_fkey" FOREIGN KEY ("approved_requirement_revision_id") REFERENCES "kabiro"."ticket_revision"("id");
ALTER TABLE "kabiro"."change" ADD CONSTRAINT "change_created_by_user_id_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."change" ADD CONSTRAINT "change_session_created_by_user_id_fkey" FOREIGN KEY ("session_created_by") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."change" ADD CONSTRAINT "change_runtime_attempt_id_fkey" FOREIGN KEY ("runtime_attempt_id") REFERENCES "kabiro"."runtime_attempt"("id");
ALTER TABLE "kabiro"."change" ADD CONSTRAINT "change_session_runtime_attempt_id_fkey" FOREIGN KEY ("session_runtime_attempt_id") REFERENCES "kabiro"."runtime_attempt"("id");
ALTER TABLE "kabiro"."change" ADD CONSTRAINT "change_session_active_turn_id_fkey" FOREIGN KEY ("session_active_turn_id") REFERENCES "kabiro"."agent_turn"("id");
ALTER TABLE "kabiro"."conversation_context" ADD CONSTRAINT "conversation_context_B1ovFRavZsK8_fkey" FOREIGN KEY ("conversation_id") REFERENCES "kabiro"."ticket_conversation"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."conversation_context" ADD CONSTRAINT "conversation_context_created_by_user_id_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."conversation_entry" ADD CONSTRAINT "conversation_entry_conversation_id_ticket_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "kabiro"."ticket_conversation"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."conversation_entry" ADD CONSTRAINT "conversation_entry_dTH2aLSulPUR_fkey" FOREIGN KEY ("requirement_revision_id") REFERENCES "kabiro"."ticket_revision"("id") ON DELETE RESTRICT;
ALTER TABLE "kabiro"."conversation_entry" ADD CONSTRAINT "conversation_entry_created_by_user_id_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."conversation_entry" ADD CONSTRAINT "conversation_entry_in_reply_to_entry_id_fkey" FOREIGN KEY ("in_reply_to_entry_id") REFERENCES "kabiro"."conversation_entry"("id") ON DELETE RESTRICT;
ALTER TABLE "kabiro"."development_workspace" ADD CONSTRAINT "development_workspace_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "kabiro"."project"("id");
ALTER TABLE "kabiro"."development_workspace" ADD CONSTRAINT "development_workspace_owner_user_id_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."development_workspace" ADD CONSTRAINT "development_workspace_ticket_id_ticket_id_fkey" FOREIGN KEY ("ticket_id") REFERENCES "kabiro"."ticket"("id");
ALTER TABLE "kabiro"."development_workspace" ADD CONSTRAINT "development_workspace_change_id_change_id_fkey" FOREIGN KEY ("change_id") REFERENCES "kabiro"."change"("id");
ALTER TABLE "kabiro"."development_workspace" ADD CONSTRAINT "development_workspace_created_by_user_id_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."epic" ADD CONSTRAINT "epic_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "kabiro"."project"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."epic" ADD CONSTRAINT "epic_created_by_user_id_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."epic" ADD CONSTRAINT "epic_parent_id_fkey" FOREIGN KEY ("parent_id") REFERENCES "kabiro"."epic"("id");
ALTER TABLE "kabiro"."inbox_item" ADD CONSTRAINT "inbox_item_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."user"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."inbox_item" ADD CONSTRAINT "inbox_item_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "kabiro"."project"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."inbox_item" ADD CONSTRAINT "inbox_item_ticket_id_ticket_id_fkey" FOREIGN KEY ("ticket_id") REFERENCES "kabiro"."ticket"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."installation_setting" ADD CONSTRAINT "installation_setting_updated_by_user_id_fkey" FOREIGN KEY ("updated_by") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."knowledge_page" ADD CONSTRAINT "knowledge_page_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "kabiro"."project"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."knowledge_page" ADD CONSTRAINT "knowledge_page_created_by_user_id_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."knowledge_page" ADD CONSTRAINT "knowledge_page_updated_by_user_id_fkey" FOREIGN KEY ("updated_by") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."knowledge_page" ADD CONSTRAINT "knowledge_page_parent_id_fkey" FOREIGN KEY ("parent_id") REFERENCES "kabiro"."knowledge_page"("id");
ALTER TABLE "kabiro"."library_choice" ADD CONSTRAINT "library_choice_created_by_user_id_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."mcp_server" ADD CONSTRAINT "mcp_server_owner_id_user_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."mcp_server" ADD CONSTRAINT "mcp_server_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "kabiro"."project"("id");
ALTER TABLE "kabiro"."mcp_server" ADD CONSTRAINT "mcp_server_current_created_by_user_id_fkey" FOREIGN KEY ("current_created_by") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."mcp_server" ADD CONSTRAINT "mcp_server_authorized_by_user_id_fkey" FOREIGN KEY ("authorized_by") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."model_connection" ADD CONSTRAINT "model_connection_updated_by_user_id_fkey" FOREIGN KEY ("updated_by") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."model_preference" ADD CONSTRAINT "model_preference_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "kabiro"."project"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."model_preference" ADD CONSTRAINT "model_preference_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."user"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."model_preference" ADD CONSTRAINT "model_preference_updated_by_user_id_fkey" FOREIGN KEY ("updated_by") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."model_preference" ADD CONSTRAINT "model_preference_connection_fkey" FOREIGN KEY ("connection_id","connection_version") REFERENCES "kabiro"."model_connection"("id","version");
ALTER TABLE "kabiro"."monitoring_hook" ADD CONSTRAINT "monitoring_hook_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "kabiro"."project"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."monitoring_hook" ADD CONSTRAINT "monitoring_hook_delegated_by_user_id_fkey" FOREIGN KEY ("delegated_by") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."monitoring_incident" ADD CONSTRAINT "monitoring_incident_hook_id_monitoring_hook_id_fkey" FOREIGN KEY ("hook_id") REFERENCES "kabiro"."monitoring_hook"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."monitoring_incident" ADD CONSTRAINT "monitoring_incident_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "kabiro"."project"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."monitoring_incident" ADD CONSTRAINT "monitoring_incident_ticket_id_ticket_id_fkey" FOREIGN KEY ("ticket_id") REFERENCES "kabiro"."ticket"("id") ON DELETE SET NULL;
ALTER TABLE "auth"."oauthAccessToken" ADD CONSTRAINT "oauthAccessToken_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "auth"."oauthClient"("clientId");
ALTER TABLE "auth"."oauthAccessToken" ADD CONSTRAINT "oauthAccessToken_refreshId_fkey" FOREIGN KEY ("refreshId") REFERENCES "auth"."oauthRefreshToken"("id");
ALTER TABLE "auth"."oauthAccessToken" ADD CONSTRAINT "oauthAccessToken_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "auth"."session"("id") ON DELETE SET NULL;
ALTER TABLE "auth"."oauthAccessToken" ADD CONSTRAINT "oauthAccessToken_userId_fkey" FOREIGN KEY ("userId") REFERENCES "auth"."user"("id");
ALTER TABLE "auth"."oauthClient" ADD CONSTRAINT "oauthClient_userId_fkey" FOREIGN KEY ("userId") REFERENCES "auth"."user"("id");
ALTER TABLE "auth"."oauthClientResource" ADD CONSTRAINT "oauthClientResource_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "auth"."oauthClient"("clientId") ON DELETE CASCADE;
ALTER TABLE "auth"."oauthClientResource" ADD CONSTRAINT "oauthClientResource_resourceId_fkey" FOREIGN KEY ("resourceId") REFERENCES "auth"."oauthResource"("identifier") ON DELETE CASCADE;
ALTER TABLE "auth"."oauthConsent" ADD CONSTRAINT "oauthConsent_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "auth"."oauthClient"("clientId");
ALTER TABLE "auth"."oauthConsent" ADD CONSTRAINT "oauthConsent_userId_fkey" FOREIGN KEY ("userId") REFERENCES "auth"."user"("id");
ALTER TABLE "auth"."oauthRefreshToken" ADD CONSTRAINT "oauthRefreshToken_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "auth"."oauthClient"("clientId");
ALTER TABLE "auth"."oauthRefreshToken" ADD CONSTRAINT "oauthRefreshToken_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "auth"."session"("id") ON DELETE SET NULL;
ALTER TABLE "auth"."oauthRefreshToken" ADD CONSTRAINT "oauthRefreshToken_userId_fkey" FOREIGN KEY ("userId") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."project" ADD CONSTRAINT "project_created_by_user_id_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."project_agent_eval_result" ADD CONSTRAINT "project_agent_eval_result_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "kabiro"."project"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."project_agent_run" ADD CONSTRAINT "project_agent_run_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "kabiro"."project"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."project_agent_run" ADD CONSTRAINT "project_agent_run_created_by_user_id_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."project_membership" ADD CONSTRAINT "project_membership_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "kabiro"."project"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."project_membership" ADD CONSTRAINT "project_membership_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."user"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."project_membership" ADD CONSTRAINT "project_membership_updated_by_user_id_fkey" FOREIGN KEY ("updated_by") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."project_release" ADD CONSTRAINT "project_release_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "kabiro"."project"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."project_release" ADD CONSTRAINT "project_release_created_by_user_id_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."project_release_grant" ADD CONSTRAINT "project_release_grant_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "kabiro"."project"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."project_release_grant" ADD CONSTRAINT "project_release_grant_created_by_user_id_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."project_release_grant" ADD CONSTRAINT "project_release_grant_release_id_project_release_id_fkey" FOREIGN KEY ("release_id") REFERENCES "kabiro"."project_release"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."review_feedback" ADD CONSTRAINT "review_feedback_change_id_change_id_fkey" FOREIGN KEY ("change_id") REFERENCES "kabiro"."change"("id");
ALTER TABLE "kabiro"."review_feedback" ADD CONSTRAINT "review_feedback_author_id_user_id_fkey" FOREIGN KEY ("author_id") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."review_feedback" ADD CONSTRAINT "review_feedback_media_id_review_media_id_fkey" FOREIGN KEY ("media_id") REFERENCES "kabiro"."review_media"("id");
ALTER TABLE "kabiro"."review_feedback" ADD CONSTRAINT "review_feedback_resolved_by_user_id_fkey" FOREIGN KEY ("resolved_by") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."review_feedback_message" ADD CONSTRAINT "review_feedback_message_feedback_id_review_feedback_id_fkey" FOREIGN KEY ("feedback_id") REFERENCES "kabiro"."review_feedback"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."review_feedback_message" ADD CONSTRAINT "review_feedback_message_author_id_user_id_fkey" FOREIGN KEY ("author_id") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."review_media" ADD CONSTRAINT "review_media_change_id_change_id_fkey" FOREIGN KEY ("change_id") REFERENCES "kabiro"."change"("id");
ALTER TABLE "kabiro"."review_media" ADD CONSTRAINT "review_media_review_id_candidate_review_id_fkey" FOREIGN KEY ("review_id") REFERENCES "kabiro"."candidate_review"("id");
ALTER TABLE "kabiro"."review_media" ADD CONSTRAINT "review_media_created_by_user_id_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."review_media" ADD CONSTRAINT "review_media_runtime_attempt_id_runtime_attempt_id_fkey" FOREIGN KEY ("runtime_attempt_id") REFERENCES "kabiro"."runtime_attempt"("id");
ALTER TABLE "kabiro"."runtime_attempt" ADD CONSTRAINT "runtime_attempt_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "kabiro"."project"("id");
ALTER TABLE "kabiro"."runtime_attempt" ADD CONSTRAINT "runtime_attempt_created_by_user_id_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."runtime_attempt" ADD CONSTRAINT "runtime_attempt_change_id_fkey" FOREIGN KEY ("change_id") REFERENCES "kabiro"."change"("id");
ALTER TABLE "kabiro"."runtime_attempt" ADD CONSTRAINT "runtime_attempt_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "kabiro"."development_workspace"("id");
ALTER TABLE "kabiro"."runtime_attempt" ADD CONSTRAINT "runtime_attempt_verification_id_fkey" FOREIGN KEY ("verification_id") REFERENCES "kabiro"."verification"("id");
ALTER TABLE "kabiro"."skill" ADD CONSTRAINT "skill_owner_id_user_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."skill" ADD CONSTRAINT "skill_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "kabiro"."project"("id");
ALTER TABLE "kabiro"."skill" ADD CONSTRAINT "skill_current_created_by_user_id_fkey" FOREIGN KEY ("current_created_by") REFERENCES "auth"."user"("id");
ALTER TABLE "auth"."ssoProvider" ADD CONSTRAINT "ssoProvider_userId_fkey" FOREIGN KEY ("userId") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."ticket" ADD CONSTRAINT "ticket_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "kabiro"."project"("id");
ALTER TABLE "kabiro"."ticket" ADD CONSTRAINT "ticket_created_by_user_id_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."ticket" ADD CONSTRAINT "ticket_epic_id_epic_id_fkey" FOREIGN KEY ("epic_id") REFERENCES "kabiro"."epic"("id");
ALTER TABLE "kabiro"."ticket" ADD CONSTRAINT "ticket_trashed_by_user_id_fkey" FOREIGN KEY ("trashed_by") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."ticket" ADD CONSTRAINT "ticket_converted_to_epic_id_epic_id_fkey" FOREIGN KEY ("converted_to_epic_id") REFERENCES "kabiro"."epic"("id");
ALTER TABLE "kabiro"."ticket" ADD CONSTRAINT "ticket_responsible_user_id_user_id_fkey" FOREIGN KEY ("responsible_user_id") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."ticket" ADD CONSTRAINT "ticket_requirement_approved_by_user_id_fkey" FOREIGN KEY ("requirement_approved_by") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."ticket" ADD CONSTRAINT "ticket_source_ticket_id_fkey" FOREIGN KEY ("source_ticket_id") REFERENCES "kabiro"."ticket"("id") ON DELETE SET NULL;
ALTER TABLE "kabiro"."ticket" ADD CONSTRAINT "ticket_approved_requirement_revision_id_fkey" FOREIGN KEY ("approved_requirement_revision_id") REFERENCES "kabiro"."ticket_revision"("id");
ALTER TABLE "kabiro"."ticket" ADD CONSTRAINT "ticket_approved_technical_design_revision_id_fkey" FOREIGN KEY ("approved_technical_design_revision_id") REFERENCES "kabiro"."ticket_revision"("id");
ALTER TABLE "kabiro"."ticket_conversation" ADD CONSTRAINT "ticket_conversation_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "kabiro"."project"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."ticket_conversation" ADD CONSTRAINT "ticket_conversation_ticket_id_ticket_id_fkey" FOREIGN KEY ("ticket_id") REFERENCES "kabiro"."ticket"("id") ON DELETE RESTRICT;
ALTER TABLE "kabiro"."ticket_conversation" ADD CONSTRAINT "ticket_conversation_created_by_user_id_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."ticket_dependency" ADD CONSTRAINT "ticket_dependency_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "kabiro"."project"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."ticket_dependency" ADD CONSTRAINT "ticket_dependency_ticket_id_ticket_id_fkey" FOREIGN KEY ("ticket_id") REFERENCES "kabiro"."ticket"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."ticket_dependency" ADD CONSTRAINT "ticket_dependency_prerequisite_id_ticket_id_fkey" FOREIGN KEY ("prerequisite_id") REFERENCES "kabiro"."ticket"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."ticket_dependency" ADD CONSTRAINT "ticket_dependency_created_by_user_id_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."ticket_revision" ADD CONSTRAINT "ticket_revision_created_by_user_id_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."ticket_revision" ADD CONSTRAINT "ticket_revision_ticket_id_fkey" FOREIGN KEY ("ticket_id") REFERENCES "kabiro"."ticket"("id");
ALTER TABLE "kabiro"."ticket_revision" ADD CONSTRAINT "ticket_revision_previous_revision_id_fkey" FOREIGN KEY ("previous_revision_id") REFERENCES "kabiro"."ticket_revision"("id");
ALTER TABLE "kabiro"."ticket_revision" ADD CONSTRAINT "ticket_revision_requirement_revision_id_fkey" FOREIGN KEY ("requirement_revision_id") REFERENCES "kabiro"."ticket_revision"("id");
ALTER TABLE "kabiro"."ticket_revision" ADD CONSTRAINT "ticket_revision_proposal_entry_id_fkey" FOREIGN KEY ("proposal_entry_id") REFERENCES "kabiro"."conversation_entry"("id");
ALTER TABLE "kabiro"."ticket_revision" ADD CONSTRAINT "ticket_revision_turn_id_fkey" FOREIGN KEY ("turn_id") REFERENCES "kabiro"."agent_turn"("id");
ALTER TABLE "kabiro"."ticket_revision" ADD CONSTRAINT "ticket_revision_planning_turn_id_fkey" FOREIGN KEY ("planning_turn_id") REFERENCES "kabiro"."agent_turn"("id");
ALTER TABLE "kabiro"."usage_operation" ADD CONSTRAINT "usage_operation_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "kabiro"."project"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."usage_operation" ADD CONSTRAINT "usage_operation_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."user_ssh_key" ADD CONSTRAINT "user_ssh_key_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."user"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."verification" ADD CONSTRAINT "verification_change_id_change_id_fkey" FOREIGN KEY ("change_id") REFERENCES "kabiro"."change"("id");
ALTER TABLE "kabiro"."verification" ADD CONSTRAINT "verification_created_by_user_id_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."verification" ADD CONSTRAINT "verification_runtime_attempt_id_fkey" FOREIGN KEY ("runtime_attempt_id") REFERENCES "kabiro"."runtime_attempt"("id");
ALTER TABLE "kabiro"."workspace_coding_session" ADD CONSTRAINT "workspace_coding_session_Fv99Dk5FV1Jv_fkey" FOREIGN KEY ("workspace_id") REFERENCES "kabiro"."development_workspace"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."workspace_coding_session" ADD CONSTRAINT "workspace_coding_session_runtime_attempt_id_fkey" FOREIGN KEY ("runtime_attempt_id") REFERENCES "kabiro"."runtime_attempt"("id") ON DELETE SET NULL;
-- Baseline registration.
INSERT INTO kabiro.schema_migration(version,source_digest) VALUES(1,'f2d9cabcecbdc85150d13c556284cea6ae822872ca33c0c18013a38ca9ce1655');
COMMIT;
