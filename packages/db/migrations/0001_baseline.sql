-- Generated from Drizzle schema and native PostgreSQL helpers. Do not edit.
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

CREATE TABLE "kabiro"."attachment" (
	"id" uuid PRIMARY KEY,
	"project_id" uuid NOT NULL,
	"owner_id" uuid NOT NULL,
	"shared" boolean DEFAULT false NOT NULL,
	"name" text NOT NULL,
	"media_type" text NOT NULL,
	"sha256" text NOT NULL,
	"byte_length" bigint NOT NULL,
	"text_content" text DEFAULT '' NOT NULL,
	"objects" jsonb DEFAULT '[]' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "attachment_byte_length_check" CHECK ("byte_length" > 0)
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

CREATE TABLE "kabiro"."conversation_entry" (
	"id" uuid PRIMARY KEY,
	"conversation_id" uuid NOT NULL,
	"ordinal" bigint NOT NULL,
	"kind" text NOT NULL,
	"actor" text NOT NULL,
	"mode" text NOT NULL,
	"body" text NOT NULL,
	"payload" jsonb DEFAULT '{}' NOT NULL,
	"citations" jsonb DEFAULT '[]' NOT NULL,
	"in_reply_to_entry_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "conversation_entry_conversation_id_ordinal_key" UNIQUE("conversation_id","ordinal")
);

CREATE TABLE "kabiro"."epic" (
	"id" uuid PRIMARY KEY,
	"project_id" uuid NOT NULL,
	"parent_id" uuid,
	"title" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"created_by" uuid NOT NULL,
	"run_state" text DEFAULT 'idle' NOT NULL,
	"run_started_by" uuid,
	"run_updated_at" timestamp with time zone,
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
	"payload" jsonb DEFAULT '{}' NOT NULL,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "kabiro"."knowledge_page" (
	"id" uuid PRIMARY KEY,
	"project_id" uuid NOT NULL,
	"slug" text NOT NULL,
	"title" text NOT NULL,
	"version" bigint DEFAULT 1 NOT NULL,
	"current_body" text NOT NULL,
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
	"id" uuid PRIMARY KEY,
	"item_id" uuid NOT NULL,
	"scope" text NOT NULL,
	"project_id" uuid,
	"user_id" uuid,
	"role" text NOT NULL,
	"state" text NOT NULL,
	CONSTRAINT "library_choice_scope_key" UNIQUE NULLS NOT DISTINCT("item_id","scope","project_id","user_id","role")
);

CREATE TABLE "kabiro"."library_item" (
	"id" uuid PRIMARY KEY,
	"kind" text DEFAULT 'skill' NOT NULL,
	"scope" text NOT NULL,
	"owner_id" uuid,
	"project_id" uuid,
	"latest_revision" bigint DEFAULT 0 NOT NULL,
	"current_content" jsonb,
	CONSTRAINT "library_item_scope_check" CHECK ((("scope" = 'personal'::text) AND ("owner_id" IS NOT NULL) AND ("project_id" IS NULL)) OR (("scope" = 'project'::text) AND ("owner_id" IS NULL) AND ("project_id" IS NOT NULL)) OR (("scope" = 'system'::text) AND ("owner_id" IS NULL) AND ("project_id" IS NULL)))
);

CREATE TABLE "kabiro"."model_connection" (
	"id" uuid PRIMARY KEY,
	"version" bigint DEFAULT 1 NOT NULL,
	"provider" text NOT NULL,
	"endpoint" text NOT NULL,
	"label" text,
	"secret_key" text NOT NULL CONSTRAINT "model_connection_secret_key_key" UNIQUE,
	"discovered_models" jsonb DEFAULT '[]' NOT NULL,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "kabiro"."model_preference" (
	"scope_type" text,
	"scope_key" text,
	"project_id" uuid,
	"user_id" uuid,
	"version" bigint DEFAULT 1 NOT NULL,
	"connection_id" uuid,
	"settings" jsonb DEFAULT '{}' NOT NULL,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "model_preference_pkey" PRIMARY KEY("scope_type","scope_key")
);

CREATE TABLE "kabiro"."monitoring_hook" (
	"id" uuid PRIMARY KEY,
	"project_id" uuid NOT NULL,
	"name" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"secret_digest" text NOT NULL
);

CREATE TABLE "kabiro"."monitoring_incident" (
	"id" uuid PRIMARY KEY,
	"hook_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"fingerprint" text NOT NULL,
	"title" text NOT NULL,
	"occurrences" bigint DEFAULT 1 NOT NULL,
	"context" text,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "monitoring_incident_hook_id_fingerprint_key" UNIQUE("hook_id","fingerprint")
);

CREATE TABLE "auth"."personal_access_token" (
	"id" uuid PRIMARY KEY,
	"user_id" uuid NOT NULL,
	"name" text NOT NULL,
	"prefix" text NOT NULL,
	"token_hash" text NOT NULL CONSTRAINT "personal_access_token_hash_key" UNIQUE,
	"scopes" text[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone,
	"expires_at" timestamp with time zone
);

CREATE TABLE "kabiro"."project" (
	"id" uuid PRIMARY KEY,
	"slug" text NOT NULL CONSTRAINT "project_slug_key" UNIQUE,
	"name" text NOT NULL,
	"repository_url" text NOT NULL,
	"default_branch" text NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"desktop_background_key" text DEFAULT 'seaport-at-sunrise' NOT NULL,
	"otel_topology" jsonb,
	"staging_workspace_id" uuid,
	"execution_policy" jsonb,
	"environments" jsonb DEFAULT '{}' NOT NULL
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
	"version" text NOT NULL,
	"commit_sha" text NOT NULL,
	"contract" jsonb,
	"notes" text NOT NULL,
	"state" text DEFAULT 'running' NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"published_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"run_id" bigint,
	"run_url" text,
	"release_url" text,
	"provenance_bundle" jsonb,
	"runner_id" bigint,
	"runner_uuid" text,
	"runner_token" text,
	"job_handle" text,
	"publish_username" text,
	"failure" text,
	CONSTRAINT "project_release_project_id_version_key" UNIQUE("project_id","version")
);

CREATE TABLE "kabiro"."push_subscription" (
	"id" uuid PRIMARY KEY,
	"user_id" uuid NOT NULL,
	"endpoint" text NOT NULL CONSTRAINT "push_subscription_endpoint_key" UNIQUE,
	"p256dh" text NOT NULL,
	"auth" text NOT NULL,
	"device_label" text NOT NULL,
	"last_used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "kabiro"."review_feedback" (
	"id" uuid PRIMARY KEY,
	"ticket_id" uuid NOT NULL,
	"author_id" uuid NOT NULL,
	"state" text DEFAULT 'open' NOT NULL,
	"commit_sha" text NOT NULL,
	"annotation" jsonb,
	"media_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "kabiro"."review_feedback_message" (
	"id" uuid PRIMARY KEY,
	"feedback_id" uuid NOT NULL,
	"author_id" uuid NOT NULL,
	"body" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "kabiro"."review_media" (
	"id" uuid PRIMARY KEY,
	"ticket_id" uuid NOT NULL,
	"review_id" uuid,
	"created_by" uuid,
	"commit_sha" text NOT NULL,
	"workspace_id" uuid,
	"source_context" jsonb,
	"byte_length" integer,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL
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
	"current_content" text,
	"criteria_count" integer DEFAULT 0 NOT NULL,
	"state" text DEFAULT 'inbox' NOT NULL,
	"version" bigint DEFAULT 1 NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"epic_id" uuid,
	"source_ticket_id" uuid,
	"trashed_at" timestamp with time zone,
	"responsible_user_id" uuid,
	"requirement_approved_at" timestamp with time zone,
	"requirement_approved_by" uuid,
	"requirement_digest" text,
	"follower_overrides" jsonb DEFAULT '{}' NOT NULL,
	"branch_name" text,
	"base_sha" text,
	"head_sha" text,
	"pr_number" bigint,
	"merge_sha" text,
	"opencode_session_id" text,
	"coding_transcript" jsonb,
	"coding_admission" jsonb,
	"human_control" jsonb,
	"last_execution_receipt" jsonb,
	"delivery_approval" jsonb,
	"carried_approval" jsonb,
	"delivery_queued_at" timestamp with time zone,
	"human_review_required" boolean DEFAULT false NOT NULL,
	"delivery_receipt" jsonb,
	"coding_stopped_at" timestamp with time zone,
	"delivery_error" text,
	"delivered_at" timestamp with time zone,
	CONSTRAINT "ticket_criteria_count_check" CHECK ("criteria_count" >= 0),
	CONSTRAINT "ticket_state_check" CHECK ("state" IN ('inbox','backlog','ready','in-progress','cancelled','done')),
	CONSTRAINT "ticket_delivery_pair_check" CHECK (("merge_sha" IS NULL) = ("delivered_at" IS NULL)),
	CONSTRAINT "ticket_queue_active_check" CHECK (("delivery_queued_at" IS NULL) OR ("delivery_approval" IS NOT NULL AND "merge_sha" IS NULL)),
	CONSTRAINT "ticket_queue_pair_check" CHECK (("merge_sha" IS NOT NULL) OR (("delivery_approval" IS NULL) = ("delivery_queued_at" IS NULL))),
	CONSTRAINT "ticket_delivered_state_check" CHECK (("merge_sha" IS NULL) OR ("state" = 'done' AND "branch_name" IS NOT NULL)),
	CONSTRAINT "ticket_approved_content_check" CHECK (("requirement_approved_at" IS NULL) OR ("current_content" IS NOT NULL))
);

CREATE TABLE "kabiro"."ticket_conversation" (
	"id" uuid PRIMARY KEY,
	"project_id" uuid NOT NULL,
	"ticket_id" uuid,
	"title" text DEFAULT '' NOT NULL,
	"settled_at" timestamp with time zone,
	"mode" text DEFAULT 'plan' NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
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

CREATE TABLE "kabiro"."usage_operation" (
	"id" text PRIMARY KEY,
	"project_id" uuid,
	"ticket_id" uuid,
	"run_id" text,
	"user_id" uuid,
	"purpose" text NOT NULL,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"input_tokens" bigint DEFAULT 0 NOT NULL,
	"output_tokens" bigint DEFAULT 0 NOT NULL,
	"cache_read_tokens" bigint DEFAULT 0 NOT NULL,
	"duration_ms" integer DEFAULT 0 NOT NULL,
	"cost_micro_usd" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "kabiro"."usage_period_total" (
	"scope_key" text,
	"period_key" text,
	"tokens" bigint DEFAULT 0 NOT NULL,
	"cost_micro_usd" bigint DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "usage_period_total_pkey" PRIMARY KEY("scope_key","period_key")
);

CREATE TABLE "kabiro"."user_ssh_key" (
	"id" uuid PRIMARY KEY,
	"user_id" uuid NOT NULL,
	"title" text NOT NULL,
	"key_type" text NOT NULL,
	"fingerprint" text NOT NULL CONSTRAINT "user_ssh_key_fingerprint_key" UNIQUE,
	"last_used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "kabiro"."verification" (
	"id" uuid PRIMARY KEY,
	"ticket_id" uuid NOT NULL,
	"commit_sha" text NOT NULL,
	"action_run_id" bigint,
	"cancelled_at" timestamp with time zone,
	"execution_error" text,
	"runner_id" bigint,
	"runner_uuid" uuid,
	"runner_token" text,
	"runner_job_handle" text,
	"review_id" uuid CONSTRAINT "verification_review_id_key" UNIQUE,
	"review_state" text,
	"review_result" jsonb,
	"review_scenarios" jsonb DEFAULT '[]' NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	"changed_files" jsonb,
	"blast_radius" text,
	"repair_prompted_at" timestamp with time zone,
	"review_repair_prompted_at" timestamp with time zone,
	"had_retry" boolean DEFAULT false NOT NULL,
	CONSTRAINT "verification_ticket_commit_sha_key" UNIQUE("ticket_id","commit_sha")
);

CREATE TABLE "kabiro"."workspace" (
	"id" uuid PRIMARY KEY,
	"project_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"owner_user_id" uuid,
	"ticket_id" uuid,
	"branch" text NOT NULL,
	"revision" text NOT NULL,
	"atespace" text NOT NULL,
	"actor_name" text NOT NULL,
	"actor_uid" uuid CONSTRAINT "workspace_actor_uid_key" UNIQUE,
	"spec" jsonb,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "kabiro"."workspace_coding_session" (
	"id" uuid PRIMARY KEY,
	"workspace_id" uuid NOT NULL,
	"offline_title" text DEFAULT '' NOT NULL,
	"opencode_session_id" text NOT NULL,
	"admission" jsonb,
	"transcript" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE INDEX "attachment_project_idx" ON "kabiro"."attachment" ("project_id");
CREATE INDEX "attachment_sweep_idx" ON "kabiro"."attachment" ("created_at","id") WHERE "shared" = false;
CREATE INDEX "auth_account_user_idx" ON "auth"."account" ("user_id");
CREATE INDEX "external_identity_user_idx" ON "auth"."external_identity" ("user_id");
CREATE INDEX "auth_session_user_idx" ON "auth"."session" ("user_id");
CREATE INDEX "session_expires_at_idx" ON "auth"."session" ("expires_at");
CREATE INDEX "auth_verification_identifier_idx" ON "auth"."verification" ("identifier");
CREATE INDEX "auth_verification_expires_at_idx" ON "auth"."verification" ("expires_at");
CREATE INDEX "conversation_entry_conversation_kind_ordinal_idx" ON "kabiro"."conversation_entry" ("conversation_id","kind","ordinal");
CREATE UNIQUE INDEX "conversation_entry_question_answer_uidx" ON "kabiro"."conversation_entry" ("in_reply_to_entry_id") WHERE "kind" = 'answer'::text AND "in_reply_to_entry_id" IS NOT NULL;
CREATE INDEX "epic_project_parent_idx" ON "kabiro"."epic" ("project_id","parent_id");
CREATE INDEX "epic_parent_fk_idx" ON "kabiro"."epic" ("parent_id");
CREATE INDEX "epic_running_idx" ON "kabiro"."epic" ("project_id","run_updated_at","id") WHERE "run_state" = 'running'::text;
CREATE INDEX "epic_research_idx" ON "kabiro"."epic" USING gin (research_vector(title, description) tsvector_ops);
CREATE INDEX "epic_title_trgm_idx" ON "kabiro"."epic" USING gin (lower(title) kabiro.gin_trgm_ops);
CREATE INDEX "inbox_item_user_updated_idx" ON "kabiro"."inbox_item" ("user_id","updated_at");
CREATE INDEX "inbox_item_project_idx" ON "kabiro"."inbox_item" ("project_id");
CREATE INDEX "inbox_item_ticket_idx" ON "kabiro"."inbox_item" ("ticket_id");
CREATE INDEX "inbox_item_item_key_idx" ON "kabiro"."inbox_item" ("item_key");
CREATE INDEX "inbox_item_target_kind_idx" ON "kabiro"."inbox_item" ("target_id","kind") WHERE "target_id" IS NOT NULL;
CREATE INDEX "inbox_item_user_actionable_idx" ON "kabiro"."inbox_item" ("user_id") WHERE "needs_action" = true;
CREATE INDEX "inbox_item_retention_idx" ON "kabiro"."inbox_item" ("updated_at") WHERE "needs_action" = false;
CREATE INDEX "knowledge_page_parent_order" ON "kabiro"."knowledge_page" ("project_id","parent_id","sort_order","id");
CREATE INDEX "knowledge_page_parent_fk_idx" ON "kabiro"."knowledge_page" ("parent_id");
CREATE INDEX "knowledge_research_idx" ON "kabiro"."knowledge_page" USING gin (research_vector(title, current_body) tsvector_ops);
CREATE INDEX "knowledge_title_trgm_idx" ON "kabiro"."knowledge_page" USING gin (lower(title) kabiro.gin_trgm_ops);
CREATE INDEX "library_choice_project_idx" ON "kabiro"."library_choice" ("project_id") WHERE "project_id" IS NOT NULL;
CREATE INDEX "library_item_kind_scope_idx" ON "kabiro"."library_item" ("kind","scope");
CREATE INDEX "library_item_project_idx" ON "kabiro"."library_item" ("project_id");
CREATE INDEX "library_item_owner_idx" ON "kabiro"."library_item" ("owner_id");
CREATE INDEX "model_preference_project_fk_idx" ON "kabiro"."model_preference" ("project_id");
CREATE INDEX "monitoring_hook_project_idx" ON "kabiro"."monitoring_hook" ("project_id");
CREATE INDEX "monitoring_incident_project_seen_idx" ON "kabiro"."monitoring_incident" ("project_id","last_seen_at");
CREATE INDEX "personal_access_token_user_idx" ON "auth"."personal_access_token" ("user_id");
CREATE INDEX "project_membership_user_idx" ON "kabiro"."project_membership" ("user_id","project_id");
CREATE UNIQUE INDEX "project_release_one_active" ON "kabiro"."project_release" ("project_id") WHERE "state" = 'running'::text AND "ended_at" IS NULL;
CREATE INDEX "project_release_project_published_idx" ON "kabiro"."project_release" ("project_id","published_at","id");
CREATE INDEX "project_release_project_created_idx" ON "kabiro"."project_release" ("project_id","created_at","id");
CREATE INDEX "push_subscription_user_idx" ON "kabiro"."push_subscription" ("user_id");
CREATE INDEX "review_feedback_ticket_idx" ON "kabiro"."review_feedback" ("ticket_id","created_at");
CREATE INDEX "review_feedback_open_ticket_idx" ON "kabiro"."review_feedback" ("ticket_id") WHERE "state" <> 'resolved'::text;
CREATE INDEX "review_feedback_media_idx" ON "kabiro"."review_feedback" ("media_id") WHERE "media_id" IS NOT NULL;
CREATE INDEX "review_feedback_message_thread_idx" ON "kabiro"."review_feedback_message" ("feedback_id","created_at","id");
CREATE INDEX "review_media_created_at_idx" ON "kabiro"."review_media" ("created_at");
CREATE INDEX "review_media_ticket_fk_idx" ON "kabiro"."review_media" ("ticket_id");
CREATE INDEX "review_media_workspace_idx" ON "kabiro"."review_media" ("workspace_id") WHERE "workspace_id" IS NOT NULL;
CREATE INDEX "review_media_evidence_idx" ON "kabiro"."review_media" ("ticket_id","commit_sha","created_at","id") WHERE "review_id" IS NOT NULL;
CREATE INDEX "ticket_epic_idx" ON "kabiro"."ticket" ("project_id","epic_id");
CREATE INDEX "ticket_epic_fk_idx" ON "kabiro"."ticket" ("epic_id");
CREATE INDEX "ticket_source_ticket_idx" ON "kabiro"."ticket" ("source_ticket_id") WHERE "source_ticket_id" IS NOT NULL;
CREATE INDEX "ticket_project_merge_sha_idx" ON "kabiro"."ticket" ("project_id","merge_sha") WHERE "merge_sha" IS NOT NULL;
CREATE INDEX "ticket_coding_admission_idx" ON "kabiro"."ticket" ("id") WHERE "coding_admission" IS NOT NULL;
CREATE INDEX "ticket_project_updated_idx" ON "kabiro"."ticket" ("project_id","updated_at","id");
CREATE INDEX "ticket_board_active_idx" ON "kabiro"."ticket" ("project_id","updated_at","id") WHERE "trashed_at" IS NULL AND "state" NOT IN ('done','cancelled');
CREATE INDEX "ticket_board_history_idx" ON "kabiro"."ticket" ("project_id","updated_at","id") WHERE "trashed_at" IS NULL AND "state" IN ('done','cancelled');
CREATE INDEX "ticket_project_pr_idx" ON "kabiro"."ticket" ("project_id","pr_number") WHERE "pr_number" IS NOT NULL;
CREATE UNIQUE INDEX "ticket_project_branch_uidx" ON "kabiro"."ticket" ("project_id","branch_name") WHERE "branch_name" IS NOT NULL;
CREATE INDEX "ticket_merge_queue_idx" ON "kabiro"."ticket" ("project_id","delivery_queued_at","created_at","id") WHERE "delivery_approval" IS NOT NULL AND "delivery_queued_at" IS NOT NULL AND "merge_sha" IS NULL;
CREATE INDEX "ticket_active_change_idx" ON "kabiro"."ticket" ("project_id","created_at") WHERE "branch_name" IS NOT NULL AND "merge_sha" IS NULL AND "trashed_at" IS NULL;
CREATE INDEX "ticket_project_delivered_idx" ON "kabiro"."ticket" ("project_id","delivered_at","id") WHERE "delivered_at" IS NOT NULL;
CREATE INDEX "ticket_project_trashed_idx" ON "kabiro"."ticket" ("project_id","trashed_at") WHERE "trashed_at" IS NOT NULL;
CREATE INDEX "ticket_research_idx" ON "kabiro"."ticket" USING gin (research_vector(title, description || ' ' || coalesce(current_content, '')) tsvector_ops);
CREATE INDEX "ticket_title_trgm_idx" ON "kabiro"."ticket" USING gin (lower(title) kabiro.gin_trgm_ops);
CREATE INDEX "ticket_conversation_project_user_idx" ON "kabiro"."ticket_conversation" ("project_id","created_by","updated_at","id") WHERE "ticket_id" IS NULL;
CREATE UNIQUE INDEX "ticket_conversation_ticket_uidx" ON "kabiro"."ticket_conversation" ("ticket_id") WHERE "ticket_id" IS NOT NULL;
CREATE INDEX "ticket_dependency_prerequisite_idx" ON "kabiro"."ticket_dependency" ("project_id","prerequisite_id");
CREATE INDEX "ticket_dependency_ticket_fk_idx" ON "kabiro"."ticket_dependency" ("ticket_id");
CREATE INDEX "ticket_dependency_prerequisite_fk_idx" ON "kabiro"."ticket_dependency" ("prerequisite_id");
CREATE INDEX "usage_operation_scope_time_idx" ON "kabiro"."usage_operation" ("project_id","created_at");
CREATE INDEX "usage_operation_ticket_idx" ON "kabiro"."usage_operation" ("ticket_id") WHERE "ticket_id" IS NOT NULL;
CREATE INDEX "usage_operation_user_time_idx" ON "kabiro"."usage_operation" ("user_id","created_at");
CREATE INDEX "usage_operation_created_at_idx" ON "kabiro"."usage_operation" ("created_at");
CREATE INDEX "usage_operation_run_idx" ON "kabiro"."usage_operation" ("run_id") WHERE "run_id" IS NOT NULL;
CREATE INDEX "usage_operation_project_ticket_idx" ON "kabiro"."usage_operation" ("project_id","ticket_id") WHERE "ticket_id" IS NOT NULL;
CREATE INDEX "usage_period_total_period_updated_idx" ON "kabiro"."usage_period_total" ("period_key","updated_at");
CREATE INDEX "user_ssh_key_user_created_idx" ON "kabiro"."user_ssh_key" ("user_id","created_at");
CREATE INDEX "verification_ticket_created_idx" ON "kabiro"."verification" ("ticket_id","created_at");
CREATE INDEX "verification_active_runner_idx" ON "kabiro"."verification" ("ticket_id") WHERE "runner_id" IS NOT NULL;
CREATE INDEX "verification_review_running_idx" ON "kabiro"."verification" ("ticket_id") WHERE "review_state" = 'running'::text;
CREATE INDEX "workspace_project_created_idx" ON "kabiro"."workspace" ("project_id","created_at");
CREATE INDEX "workspace_active_actor_idx" ON "kabiro"."workspace" ("project_id","created_at") WHERE "actor_uid" IS NOT NULL;
CREATE UNIQUE INDEX "workspace_one_personal_uidx" ON "kabiro"."workspace" ("project_id","owner_user_id") WHERE "kind" = 'personal'::text;
CREATE UNIQUE INDEX "workspace_one_ticket_uidx" ON "kabiro"."workspace" ("ticket_id") WHERE "kind" = 'ticket'::text;
CREATE INDEX "workspace_ticket_fk_idx" ON "kabiro"."workspace" ("ticket_id");
CREATE INDEX "workspace_coding_session_workspace_idx" ON "kabiro"."workspace_coding_session" ("workspace_id","updated_at","id");
CREATE INDEX "workspace_coding_session_admission_idx" ON "kabiro"."workspace_coding_session" ("id") WHERE "admission" IS NOT NULL;
ALTER TABLE "kabiro"."attachment" ADD CONSTRAINT "attachment_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "kabiro"."project"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."attachment" ADD CONSTRAINT "attachment_owner_id_user_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "auth"."user"("id");
ALTER TABLE "auth"."account" ADD CONSTRAINT "account_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."user"("id") ON DELETE CASCADE;
ALTER TABLE "auth"."external_identity" ADD CONSTRAINT "external_identity_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."user"("id") ON DELETE CASCADE;
ALTER TABLE "auth"."session" ADD CONSTRAINT "session_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."user"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."conversation_entry" ADD CONSTRAINT "conversation_entry_conversation_id_ticket_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "kabiro"."ticket_conversation"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."conversation_entry" ADD CONSTRAINT "conversation_entry_in_reply_to_entry_id_fkey" FOREIGN KEY ("in_reply_to_entry_id") REFERENCES "kabiro"."conversation_entry"("id") ON DELETE SET NULL;
ALTER TABLE "kabiro"."epic" ADD CONSTRAINT "epic_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "kabiro"."project"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."epic" ADD CONSTRAINT "epic_created_by_user_id_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."epic" ADD CONSTRAINT "epic_run_started_by_user_id_fkey" FOREIGN KEY ("run_started_by") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."epic" ADD CONSTRAINT "epic_parent_id_fkey" FOREIGN KEY ("parent_id") REFERENCES "kabiro"."epic"("id");
ALTER TABLE "kabiro"."inbox_item" ADD CONSTRAINT "inbox_item_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."user"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."inbox_item" ADD CONSTRAINT "inbox_item_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "kabiro"."project"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."inbox_item" ADD CONSTRAINT "inbox_item_ticket_id_ticket_id_fkey" FOREIGN KEY ("ticket_id") REFERENCES "kabiro"."ticket"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."installation_setting" ADD CONSTRAINT "installation_setting_updated_by_user_id_fkey" FOREIGN KEY ("updated_by") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."knowledge_page" ADD CONSTRAINT "knowledge_page_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "kabiro"."project"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."knowledge_page" ADD CONSTRAINT "knowledge_page_created_by_user_id_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."knowledge_page" ADD CONSTRAINT "knowledge_page_updated_by_user_id_fkey" FOREIGN KEY ("updated_by") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."knowledge_page" ADD CONSTRAINT "knowledge_page_parent_id_fkey" FOREIGN KEY ("parent_id") REFERENCES "kabiro"."knowledge_page"("id") ON DELETE SET NULL;
ALTER TABLE "kabiro"."library_choice" ADD CONSTRAINT "library_choice_item_id_library_item_id_fkey" FOREIGN KEY ("item_id") REFERENCES "kabiro"."library_item"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."library_choice" ADD CONSTRAINT "library_choice_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "kabiro"."project"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."library_choice" ADD CONSTRAINT "library_choice_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."user"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."library_item" ADD CONSTRAINT "library_item_owner_id_user_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."library_item" ADD CONSTRAINT "library_item_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "kabiro"."project"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."model_connection" ADD CONSTRAINT "model_connection_updated_by_user_id_fkey" FOREIGN KEY ("updated_by") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."model_preference" ADD CONSTRAINT "model_preference_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "kabiro"."project"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."model_preference" ADD CONSTRAINT "model_preference_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."user"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."model_preference" ADD CONSTRAINT "model_preference_connection_id_model_connection_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "kabiro"."model_connection"("id");
ALTER TABLE "kabiro"."model_preference" ADD CONSTRAINT "model_preference_updated_by_user_id_fkey" FOREIGN KEY ("updated_by") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."monitoring_hook" ADD CONSTRAINT "monitoring_hook_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "kabiro"."project"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."monitoring_incident" ADD CONSTRAINT "monitoring_incident_hook_id_monitoring_hook_id_fkey" FOREIGN KEY ("hook_id") REFERENCES "kabiro"."monitoring_hook"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."monitoring_incident" ADD CONSTRAINT "monitoring_incident_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "kabiro"."project"("id") ON DELETE CASCADE;
ALTER TABLE "auth"."personal_access_token" ADD CONSTRAINT "personal_access_token_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."user"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."project" ADD CONSTRAINT "project_created_by_user_id_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."project_membership" ADD CONSTRAINT "project_membership_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "kabiro"."project"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."project_membership" ADD CONSTRAINT "project_membership_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."user"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."project_membership" ADD CONSTRAINT "project_membership_updated_by_user_id_fkey" FOREIGN KEY ("updated_by") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."project_release" ADD CONSTRAINT "project_release_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "kabiro"."project"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."project_release" ADD CONSTRAINT "project_release_created_by_user_id_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."push_subscription" ADD CONSTRAINT "push_subscription_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."user"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."review_feedback" ADD CONSTRAINT "review_feedback_ticket_id_ticket_id_fkey" FOREIGN KEY ("ticket_id") REFERENCES "kabiro"."ticket"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."review_feedback" ADD CONSTRAINT "review_feedback_author_id_user_id_fkey" FOREIGN KEY ("author_id") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."review_feedback" ADD CONSTRAINT "review_feedback_media_id_review_media_id_fkey" FOREIGN KEY ("media_id") REFERENCES "kabiro"."review_media"("id") ON DELETE SET NULL;
ALTER TABLE "kabiro"."review_feedback_message" ADD CONSTRAINT "review_feedback_message_feedback_id_review_feedback_id_fkey" FOREIGN KEY ("feedback_id") REFERENCES "kabiro"."review_feedback"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."review_feedback_message" ADD CONSTRAINT "review_feedback_message_author_id_user_id_fkey" FOREIGN KEY ("author_id") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."review_media" ADD CONSTRAINT "review_media_ticket_id_ticket_id_fkey" FOREIGN KEY ("ticket_id") REFERENCES "kabiro"."ticket"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."review_media" ADD CONSTRAINT "review_media_created_by_user_id_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."review_media" ADD CONSTRAINT "review_media_workspace_id_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "kabiro"."workspace"("id") ON DELETE SET NULL;
ALTER TABLE "auth"."ssoProvider" ADD CONSTRAINT "ssoProvider_userId_fkey" FOREIGN KEY ("userId") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."ticket" ADD CONSTRAINT "ticket_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "kabiro"."project"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."ticket" ADD CONSTRAINT "ticket_created_by_user_id_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."ticket" ADD CONSTRAINT "ticket_epic_id_epic_id_fkey" FOREIGN KEY ("epic_id") REFERENCES "kabiro"."epic"("id") ON DELETE SET NULL;
ALTER TABLE "kabiro"."ticket" ADD CONSTRAINT "ticket_responsible_user_id_user_id_fkey" FOREIGN KEY ("responsible_user_id") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."ticket" ADD CONSTRAINT "ticket_requirement_approved_by_user_id_fkey" FOREIGN KEY ("requirement_approved_by") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."ticket" ADD CONSTRAINT "ticket_source_ticket_id_fkey" FOREIGN KEY ("source_ticket_id") REFERENCES "kabiro"."ticket"("id") ON DELETE SET NULL;
ALTER TABLE "kabiro"."ticket_conversation" ADD CONSTRAINT "ticket_conversation_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "kabiro"."project"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."ticket_conversation" ADD CONSTRAINT "ticket_conversation_ticket_id_ticket_id_fkey" FOREIGN KEY ("ticket_id") REFERENCES "kabiro"."ticket"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."ticket_conversation" ADD CONSTRAINT "ticket_conversation_created_by_user_id_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."ticket_dependency" ADD CONSTRAINT "ticket_dependency_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "kabiro"."project"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."ticket_dependency" ADD CONSTRAINT "ticket_dependency_ticket_id_ticket_id_fkey" FOREIGN KEY ("ticket_id") REFERENCES "kabiro"."ticket"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."ticket_dependency" ADD CONSTRAINT "ticket_dependency_prerequisite_id_ticket_id_fkey" FOREIGN KEY ("prerequisite_id") REFERENCES "kabiro"."ticket"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."ticket_dependency" ADD CONSTRAINT "ticket_dependency_created_by_user_id_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."usage_operation" ADD CONSTRAINT "usage_operation_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "kabiro"."project"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."usage_operation" ADD CONSTRAINT "usage_operation_ticket_id_ticket_id_fkey" FOREIGN KEY ("ticket_id") REFERENCES "kabiro"."ticket"("id") ON DELETE SET NULL;
ALTER TABLE "kabiro"."usage_operation" ADD CONSTRAINT "usage_operation_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."user_ssh_key" ADD CONSTRAINT "user_ssh_key_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."user"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."verification" ADD CONSTRAINT "verification_ticket_id_ticket_id_fkey" FOREIGN KEY ("ticket_id") REFERENCES "kabiro"."ticket"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."verification" ADD CONSTRAINT "verification_created_by_user_id_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."workspace" ADD CONSTRAINT "workspace_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "kabiro"."project"("id") ON DELETE CASCADE;
ALTER TABLE "kabiro"."workspace" ADD CONSTRAINT "workspace_owner_user_id_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."workspace" ADD CONSTRAINT "workspace_ticket_id_ticket_id_fkey" FOREIGN KEY ("ticket_id") REFERENCES "kabiro"."ticket"("id") ON DELETE SET NULL;
ALTER TABLE "kabiro"."workspace" ADD CONSTRAINT "workspace_created_by_user_id_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."user"("id");
ALTER TABLE "kabiro"."workspace_coding_session" ADD CONSTRAINT "workspace_coding_session_workspace_id_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "kabiro"."workspace"("id") ON DELETE CASCADE;
COMMIT;
