-- Projections routines. Run before Drizzle tables, with check_function_bodies disabled.

CREATE FUNCTION kabiro.invalidate_kabiro_reads() RETURNS trigger LANGUAGE plpgsql AS $$
<<projection>>
DECLARE nil CONSTANT uuid := '00000000-0000-0000-0000-000000000000'; record jsonb; project uuid; ticket uuid; change uuid; conversation uuid; workspace uuid; audience text := 'shared'; person uuid; dev_only boolean := false;
BEGIN
  IF TG_TABLE_NAME = 'project' THEN
    IF TG_OP = 'DELETE' THEN IF OLD.id IS NOT NULL THEN PERFORM pg_notify('kabiro_read_invalidation', json_build_object('projectId',OLD.id,'scope','projects','resourceId',OLD.id,'audience','shared')::text); END IF; RETURN NULL; END IF;
    project := NEW.id; IF project IS NULL THEN RETURN NULL; END IF;
    IF TG_OP = 'INSERT' THEN
      PERFORM kabiro.notify_read_invalidation(project,s,project,'shared') FROM unnest(ARRAY['inbox','lifecycle','projects']) AS s;
      PERFORM kabiro.notify_read_invalidation(nil,'projects',project,NEW.created_by::text);
    ELSE
      IF (OLD.name,OLD.slug,OLD.repository_url,OLD.default_branch) IS DISTINCT FROM (NEW.name,NEW.slug,NEW.repository_url,NEW.default_branch) THEN PERFORM kabiro.notify_read_invalidation(project,'inbox',project); PERFORM kabiro.notify_read_invalidation(project,'projects',project,'shared');
      ELSIF OLD.desktop_background_key IS DISTINCT FROM NEW.desktop_background_key THEN PERFORM kabiro.notify_read_invalidation(project,'projects',project,'shared'); END IF;
      IF (OLD.delivery_queue_change_id,OLD.staging_preview,COALESCE(OLD.setup_readiness,'{}'::jsonb),COALESCE(OLD.setup_state,'{}'::jsonb)) IS DISTINCT FROM (NEW.delivery_queue_change_id,NEW.staging_preview,COALESCE(NEW.setup_readiness,'{}'::jsonb),COALESCE(NEW.setup_state,'{}'::jsonb)) THEN PERFORM kabiro.notify_read_invalidation(project,'lifecycle',project); END IF;
      IF COALESCE(OLD.knowledge_state,'{}'::jsonb) IS DISTINCT FROM COALESCE(NEW.knowledge_state,'{}'::jsonb) THEN PERFORM kabiro.notify_read_invalidation(project,'knowledge',project,'shared'); END IF;
      IF COALESCE(OLD.release_grants,'[]'::jsonb) IS DISTINCT FROM COALESCE(NEW.release_grants,'[]'::jsonb) THEN PERFORM kabiro.notify_read_invalidation(project,'releases',project,'shared'); END IF;
      IF OLD.otel_topology IS DISTINCT FROM NEW.otel_topology THEN PERFORM kabiro.notify_read_invalidation(project,'system',project); END IF;
    END IF;
    RETURN NULL;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    CASE TG_TABLE_NAME
      WHEN 'account_access' THEN IF (OLD.disabled_at,OLD.directory_disabled_at,OLD.disabled_by,OLD.administrator_since) IS NOT DISTINCT FROM (NEW.disabled_at,NEW.directory_disabled_at,NEW.disabled_by,NEW.administrator_since) THEN RETURN NULL; END IF;
      WHEN 'agent_turn' THEN IF (OLD.state,OLD.outcome_summary) IS NOT DISTINCT FROM (NEW.state,NEW.outcome_summary) THEN RETURN NULL; END IF;
      WHEN 'project_membership' THEN IF (OLD.role,OLD.manage_project) IS NOT DISTINCT FROM (NEW.role,NEW.manage_project) THEN RETURN NULL; END IF;
      WHEN 'conversation_context' THEN IF (OLD.conversation_id,OLD.kind,OLD.mode,OLD.ordinal,OLD.title,OLD.change_id,OLD.native_session_id,OLD.previous_context_id,OLD.original) IS NOT DISTINCT FROM (NEW.conversation_id,NEW.kind,NEW.mode,NEW.ordinal,NEW.title,NEW.change_id,NEW.native_session_id,NEW.previous_context_id,NEW.original) THEN RETURN NULL; END IF;
      WHEN 'candidate_review' THEN IF (OLD.state,OLD.turn_id,OLD.ui_required,OLD.supersedes_id,OLD.repair_prompted_at,OLD.completed_at,OLD.result IS NOT NULL) IS NOT DISTINCT FROM (NEW.state,NEW.turn_id,NEW.ui_required,NEW.supersedes_id,NEW.repair_prompted_at,NEW.completed_at,NEW.result IS NOT NULL) THEN RETURN NULL; END IF;
      WHEN 'inbox_receipt' THEN IF (OLD.user_id,OLD.item_id,OLD.seen_event_id,OLD.archived) IS NOT DISTINCT FROM (NEW.user_id,NEW.item_id,NEW.seen_event_id,NEW.archived) THEN RETURN NULL; END IF;
      WHEN 'ticket_follower' THEN IF (OLD.ticket_id,OLD.user_id,OLD.following) IS NOT DISTINCT FROM (NEW.ticket_id,NEW.user_id,NEW.following) THEN RETURN NULL; END IF;
      WHEN 'runtime_attempt' THEN IF (OLD.state,OLD.failure,OLD.ready_at,OLD.app_ready_at,OLD.declared_apps,OLD.stop_intended_at,OLD.deleted_at,OLD.revision,OLD.meta->>'computeWaitReason',OLD.browser_sessions,OLD.preview_desktop) IS NOT DISTINCT FROM (NEW.state,NEW.failure,NEW.ready_at,NEW.app_ready_at,NEW.declared_apps,NEW.stop_intended_at,NEW.deleted_at,NEW.revision,NEW.meta->>'computeWaitReason',NEW.browser_sessions,NEW.preview_desktop) THEN RETURN NULL; END IF;
      WHEN 'change' THEN IF (OLD.state,OLD.version,OLD.head_sha,OLD.integration_base_sha,OLD.commit_error,OLD.failure,OLD.cancel_requested_at,OLD.cancelled_at,OLD.runtime_attempt_id,OLD.session_runtime_attempt_id,OLD.opencode_session_id,OLD.session_state,OLD.session_active_turn_id,OLD.session_stop_pending,OLD.delivery_approvals,OLD.staging_promotions,OLD.meta) IS NOT DISTINCT FROM (NEW.state,NEW.version,NEW.head_sha,NEW.integration_base_sha,NEW.commit_error,NEW.failure,NEW.cancel_requested_at,NEW.cancelled_at,NEW.runtime_attempt_id,NEW.session_runtime_attempt_id,NEW.opencode_session_id,NEW.session_state,NEW.session_active_turn_id,NEW.session_stop_pending,NEW.delivery_approvals,NEW.staging_promotions,NEW.meta) THEN RETURN NULL; END IF;
      WHEN 'verification' THEN IF (OLD.state,OLD.summary,OLD.action_run_id,OLD.action_run_url,OLD.runtime_attempt_id,OLD.completed_at,OLD.meta->>'repairPromptedAt',OLD.meta->'diagnosis'->>'kind',OLD.meta->>'runnerId' IS NULL) IS NOT DISTINCT FROM (NEW.state,NEW.summary,NEW.action_run_id,NEW.action_run_url,NEW.runtime_attempt_id,NEW.completed_at,NEW.meta->>'repairPromptedAt',NEW.meta->'diagnosis'->>'kind',NEW.meta->>'runnerId' IS NULL) THEN RETURN NULL; END IF;
      WHEN 'ticket' THEN IF (OLD.title,OLD.description,OLD.state,OLD.version,OLD.epic_id,OLD.source_ticket_id,OLD.trashed_at,OLD.trashed_by,OLD.trash_stop_pending,OLD.trash_error,OLD.converted_to_epic_id,OLD.responsible_user_id,OLD.responsibility_version,OLD.requirement_approval_id,OLD.approved_requirement_revision_id,OLD.approved_technical_design_revision_id,OLD.requirement_approved_by,OLD.requirement_approved_at) IS NOT DISTINCT FROM (NEW.title,NEW.description,NEW.state,NEW.version,NEW.epic_id,NEW.source_ticket_id,NEW.trashed_at,NEW.trashed_by,NEW.trash_stop_pending,NEW.trash_error,NEW.converted_to_epic_id,NEW.responsible_user_id,NEW.responsibility_version,NEW.requirement_approval_id,NEW.approved_requirement_revision_id,NEW.approved_technical_design_revision_id,NEW.requirement_approved_by,NEW.requirement_approved_at) THEN RETURN NULL; END IF;
      WHEN 'conversation_entry' THEN IF (OLD.kind,OLD.actor,OLD.mode,OLD.body,OLD.visibility,OLD.payload,OLD.citations,OLD.in_reply_to_entry_id,OLD.requirement_revision_id) IS NOT DISTINCT FROM (NEW.kind,NEW.actor,NEW.mode,NEW.body,NEW.visibility,NEW.payload,NEW.citations,NEW.in_reply_to_entry_id,NEW.requirement_revision_id) THEN RETURN NULL; END IF;
      ELSE
        record := to_jsonb(NEW);
        IF (to_jsonb(OLD)-ARRAY['updated_at','session_updated_at','owner_expires_at','owner_token','lease_owner','lease_expires_at']) = (record-ARRAY['updated_at','session_updated_at','owner_expires_at','owner_token','lease_owner','lease_expires_at']) THEN RETURN NULL; END IF;
    END CASE;
  END IF;
  IF TG_TABLE_NAME = 'knowledge_revision' THEN
    IF TG_OP = 'DELETE' THEN SELECT project_id INTO project FROM kabiro.knowledge_page WHERE id = OLD.page_id; ELSE SELECT project_id INTO project FROM kabiro.knowledge_page WHERE id = NEW.page_id; END IF;
    IF project IS NOT NULL THEN PERFORM kabiro.notify_read_invalidation(project,'knowledge',project,'shared'); END IF; RETURN NULL;
  END IF;
  IF TG_TABLE_NAME IN ('account_access','inbox_receipt') THEN
    IF TG_OP = 'DELETE' THEN person := OLD.user_id; ELSE person := NEW.user_id; END IF;
    IF TG_TABLE_NAME = 'account_access' THEN PERFORM pg_notify('kabiro_read_invalidation', json_build_object('kind','auth','userId',person)::text); END IF;
    PERFORM kabiro.notify_read_invalidation(p.id,'inbox',p.id,a)
    FROM kabiro.project p CROSS JOIN unnest(CASE WHEN TG_TABLE_NAME = 'account_access' THEN ARRAY[person::text,'shared'] ELSE ARRAY[person::text] END) AS a
    WHERE EXISTS(SELECT 1 FROM kabiro.project_membership m WHERE m.project_id = p.id AND m.user_id = person) OR EXISTS(SELECT 1 FROM kabiro.account_access aa WHERE aa.user_id = person AND aa.administrator_since IS NOT NULL);
    RETURN NULL;
  END IF;
  IF TG_TABLE_NAME IN ('epic','ticket_dependency') THEN
    IF TG_OP = 'DELETE' THEN project := OLD.project_id; ELSE project := NEW.project_id; END IF;
    IF project IS NOT NULL THEN PERFORM kabiro.notify_read_invalidation(project,'planning',project,'shared'); END IF; RETURN NULL;
  END IF;
  IF TG_TABLE_NAME = 'knowledge_page' THEN
    IF TG_OP = 'DELETE' THEN project := OLD.project_id; ELSE project := NEW.project_id; END IF;
    IF project IS NOT NULL THEN PERFORM kabiro.notify_read_invalidation(project,'knowledge',project,'shared'); END IF; RETURN NULL;
  END IF;
  IF TG_TABLE_NAME IN ('candidate_review','verification') THEN IF TG_OP = 'DELETE' THEN change := OLD.change_id; ELSE change := NEW.change_id; END IF;
  ELSIF TG_TABLE_NAME = 'conversation_context' THEN IF TG_OP = 'DELETE' THEN conversation := OLD.conversation_id; change := OLD.change_id; dev_only := OLD.kind = 'coding'; ELSE conversation := NEW.conversation_id; change := NEW.change_id; dev_only := NEW.kind = 'coding'; END IF;
  ELSIF TG_TABLE_NAME = 'ticket_revision' THEN IF TG_OP = 'DELETE' THEN ticket := OLD.ticket_id; dev_only := OLD.kind = 'technical_design'; ELSE ticket := NEW.ticket_id; dev_only := NEW.kind = 'technical_design'; END IF;
  ELSIF TG_TABLE_NAME = 'ticket_follower' THEN IF TG_OP = 'DELETE' THEN ticket := OLD.ticket_id; audience := OLD.user_id::text; ELSE ticket := NEW.ticket_id; audience := NEW.user_id::text; END IF;
  ELSIF TG_TABLE_NAME = 'ticket' THEN IF TG_OP = 'DELETE' THEN project := OLD.project_id; ticket := OLD.id; ELSE project := NEW.project_id; ticket := NEW.id; END IF;
  ELSIF TG_TABLE_NAME = 'change' THEN IF TG_OP = 'DELETE' THEN project := OLD.project_id; ticket := OLD.ticket_id; change := OLD.id; ELSE project := NEW.project_id; ticket := NEW.ticket_id; change := NEW.id; END IF;
  ELSIF TG_TABLE_NAME = 'runtime_attempt' THEN IF TG_OP = 'DELETE' THEN project := OLD.project_id; change := OLD.change_id; workspace := OLD.workspace_id; ELSE project := NEW.project_id; change := NEW.change_id; workspace := NEW.workspace_id; END IF;
  ELSIF TG_TABLE_NAME = 'conversation_entry' THEN IF TG_OP = 'DELETE' THEN conversation := OLD.conversation_id; dev_only := OLD.visibility = 'developer' OR OLD.payload->>'visibility' = 'developer'; ELSE conversation := NEW.conversation_id; dev_only := NEW.visibility = 'developer' OR NEW.payload->>'visibility' = 'developer'; END IF;
  ELSIF TG_TABLE_NAME = 'project_membership' THEN
    IF TG_OP = 'DELETE' THEN project := OLD.project_id; person := OLD.user_id; ELSE project := NEW.project_id; person := NEW.user_id; END IF;
    PERFORM pg_notify('kabiro_read_invalidation', json_build_object('kind','auth','userId',person)::text);
    IF project IS NOT NULL THEN PERFORM kabiro.notify_read_invalidation(nil,'projects',project,person::text); END IF;
  ELSE
    IF record IS NULL THEN record := CASE WHEN TG_OP = 'DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END; END IF;
    project := (CASE WHEN record->>'scope_type' = 'project' THEN record->>'scope_id' ELSE record->>'project_id' END)::uuid;
    ticket := (CASE WHEN record->>'scope_type' = 'ticket' THEN record->>'scope_id' ELSE record->>'ticket_id' END)::uuid;
    change := CASE WHEN TG_TABLE_NAME = 'review_message' THEN (SELECT change_id FROM kabiro.review_feedback WHERE id = (record->>'feedback_id')::uuid)
      WHEN record->>'scope_type' = 'change' THEN (record->>'scope_id')::uuid ELSE (record->>'change_id')::uuid END;
    conversation := (CASE WHEN TG_TABLE_NAME = 'ticket_conversation' THEN record->>'id' ELSE record->>'conversation_id' END)::uuid;
  END IF;
  IF change IS NOT NULL AND TG_TABLE_NAME <> 'change' THEN SELECT project_id,ticket_id INTO project,ticket FROM kabiro.change WHERE id = projection.change;
  ELSIF conversation IS NOT NULL THEN SELECT project_id,ticket_id,CASE WHEN ticket_id IS NULL THEN created_by::text ELSE 'shared' END INTO project,ticket,audience FROM kabiro.ticket_conversation WHERE id = projection.conversation;
  ELSIF ticket IS NOT NULL AND project IS NULL THEN SELECT project_id INTO project FROM kabiro.ticket WHERE id = projection.ticket;
  END IF;
  IF TG_TABLE_NAME = 'agent_turn' AND ticket IS NULL THEN audience := record->>'created_by'; END IF;
  IF audience = 'shared' AND (dev_only OR (TG_TABLE_NAME = 'agent_turn' AND (record->'authority'->>'visibility' = 'developer' OR record->'authority'->>'mode' = 'build' OR record->'input'->>'intent' IN ('technical-planning','full-planning')))) THEN audience := 'developer'; END IF;
  IF project IS NULL OR audience IS NULL THEN RETURN NULL; END IF;
  PERFORM kabiro.notify_read_invalidation(project,'inbox',project,audience);
  IF TG_TABLE_NAME = 'ticket' THEN PERFORM kabiro.notify_read_invalidation(project,'planning',project,'shared'); END IF;
  IF TG_TABLE_NAME = 'project_membership' THEN PERFORM kabiro.notify_read_invalidation(project,s,project,'shared') FROM unnest(ARRAY['agents','system','releases','inputs','sources']) AS s; END IF;
  IF TG_TABLE_NAME = 'monitoring_incident' THEN PERFORM kabiro.notify_read_invalidation(project,s,project,'shared') FROM unnest(ARRAY['system','inputs']) AS s; END IF;
  IF TG_TABLE_NAME = 'change' THEN
    IF TG_OP = 'INSERT' THEN IF jsonb_array_length(NEW.staging_promotions) > 0 THEN PERFORM kabiro.notify_read_invalidation(project,'releases',project,'shared'); END IF;
    ELSIF TG_OP = 'DELETE' THEN IF jsonb_array_length(OLD.staging_promotions) > 0 THEN PERFORM kabiro.notify_read_invalidation(project,'releases',project,'shared'); END IF;
    ELSIF OLD.staging_promotions IS DISTINCT FROM NEW.staging_promotions THEN PERFORM kabiro.notify_read_invalidation(project,'releases',project,'shared'); END IF;
  END IF;
  IF workspace IS NOT NULL THEN PERFORM kabiro.notify_read_invalidation(w.project_id,'personal-coding',w.id,w.owner_user_id::text) FROM kabiro.development_workspace w WHERE w.id = workspace AND w.kind = 'personal' AND w.owner_user_id IS NOT NULL; END IF;
  IF TG_NARGS > 0 AND TG_ARGV[0] = 'conversation' THEN PERFORM kabiro.notify_read_invalidation(project,'conversation',COALESCE(ticket,project),audience); END IF;
  IF ticket IS NOT NULL THEN PERFORM kabiro.notify_read_invalidation(project,'ticket',ticket,audience); END IF;
  IF change IS NOT NULL THEN PERFORM kabiro.notify_read_invalidation(project,'review',change,audience); END IF;
  IF (TG_NARGS > 0 AND TG_ARGV[0] = 'lifecycle') OR (change IS NOT NULL AND TG_TABLE_NAME IN ('agent_turn','audit_event')) THEN PERFORM kabiro.notify_read_invalidation(project,'lifecycle',project); END IF;
  RETURN NULL;
END $$;

CREATE FUNCTION kabiro.invalidate_settings_reads() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE nil CONSTANT uuid := '00000000-0000-0000-0000-000000000000'; project uuid; resource uuid; audience text := 'shared'; item_scope text; item_owner uuid; grants jsonb; grant_project text; is_prod boolean := false; i int;
BEGIN
  IF TG_TABLE_NAME IN ('library_item','library_revision','library_choice') THEN
    IF (TG_OP = 'DELETE' AND OLD.kind <> 'mcp') OR (TG_OP <> 'DELETE' AND NEW.kind <> 'mcp') THEN RETURN NULL; END IF;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    CASE TG_TABLE_NAME
      WHEN 'monitoring_hook' THEN IF (OLD.project_id,OLD.name,OLD.version,OLD.enabled,OLD.secret_digest,OLD.policy_id,OLD.delegated_by,OLD.delegation,OLD.instructions,OLD.capture_otel_payloads,OLD.source_ids) IS NOT DISTINCT FROM (NEW.project_id,NEW.name,NEW.version,NEW.enabled,NEW.secret_digest,NEW.policy_id,NEW.delegated_by,NEW.delegation,NEW.instructions,NEW.capture_otel_payloads,NEW.source_ids) THEN RETURN NULL; END IF;
      WHEN 'project_agent' THEN IF (OLD.slug,OLD.name,OLD.description,OLD.instructions,OLD.model_id,OLD.reasoning_effort,OLD.memory_enabled,OLD.sub_agent_ids,OLD.skills,OLD.knowledge_docs,OLD.capabilities,OLD.revisions,OLD.published_branch,OLD.published_pr_url,OLD.published_at) IS NOT DISTINCT FROM (NEW.slug,NEW.name,NEW.description,NEW.instructions,NEW.model_id,NEW.reasoning_effort,NEW.memory_enabled,NEW.sub_agent_ids,NEW.skills,NEW.knowledge_docs,NEW.capabilities,NEW.revisions,NEW.published_branch,NEW.published_pr_url,NEW.published_at) THEN RETURN NULL; END IF;
      WHEN 'project_agent_run' THEN IF (OLD.source,OLD.status,OLD.feedback_score,OLD.error_message,OLD.duration_ms,OLD.input_tokens,OLD.output_tokens,OLD.environment,OLD.prompt_version,OLD.model_id,OLD.entity_name,OLD.agent_id) IS NOT DISTINCT FROM (NEW.source,NEW.status,NEW.feedback_score,NEW.error_message,NEW.duration_ms,NEW.input_tokens,NEW.output_tokens,NEW.environment,NEW.prompt_version,NEW.model_id,NEW.entity_name,NEW.agent_id) THEN RETURN NULL; END IF;
      WHEN 'workspace_coding_session' THEN IF (OLD.workspace_id,OLD.space,OLD.title,OLD.runtime_attempt_id,OLD.opencode_session_id,OLD.state,OLD.active_prompt_id,OLD.model_id,OLD.coding_reasoning,OLD.last_error,OLD.last_checkpoint_tree) IS NOT DISTINCT FROM (NEW.workspace_id,NEW.space,NEW.title,NEW.runtime_attempt_id,NEW.opencode_session_id,NEW.state,NEW.active_prompt_id,NEW.model_id,NEW.coding_reasoning,NEW.last_error,NEW.last_checkpoint_tree) THEN RETURN NULL; END IF;
      ELSE IF (to_jsonb(OLD)-ARRAY['updated_at','owner_expires_at','owner_token','lease_owner','lease_expires_at']) = (to_jsonb(NEW)-ARRAY['updated_at','owner_expires_at','owner_token','lease_owner','lease_expires_at']) THEN RETURN NULL; END IF;
    END CASE;
  END IF;
  IF TG_TABLE_NAME = 'workspace_coding_session' THEN
    IF TG_OP = 'DELETE' THEN resource := OLD.workspace_id; ELSE resource := NEW.workspace_id; END IF;
    IF resource IS NULL THEN RETURN NULL; END IF;
    SELECT project_id, owner_user_id::text INTO project, audience FROM kabiro.development_workspace WHERE id = resource AND kind = 'personal';
    IF project IS NOT NULL AND audience IS NOT NULL THEN PERFORM kabiro.notify_read_invalidation(project,'personal-coding',resource,audience); END IF;
    RETURN NULL;
  END IF;
  IF TG_TABLE_NAME = 'library_choice' THEN
    IF TG_OP = 'DELETE' THEN item_scope := OLD.scope; project := CASE WHEN item_scope = 'system' THEN nil ELSE OLD.context_id END; audience := CASE WHEN item_scope = 'personal' THEN OLD.user_id::text ELSE 'shared' END;
    ELSE item_scope := NEW.scope; project := CASE WHEN item_scope = 'system' THEN nil ELSE NEW.context_id END; audience := CASE WHEN item_scope = 'personal' THEN NEW.user_id::text ELSE 'shared' END; END IF;
    PERFORM kabiro.notify_read_invalidation(project,'sources',project,audience); RETURN NULL;
  END IF;
  IF TG_TABLE_NAME IN ('library_item','library_revision') THEN
    IF TG_TABLE_NAME = 'library_revision' THEN
      IF TG_OP = 'DELETE' THEN SELECT scope,project_id,owner_id,project_grants INTO item_scope,project,item_owner,grants FROM kabiro.library_item WHERE id = OLD.library_id;
      ELSE SELECT scope,project_id,owner_id,project_grants INTO item_scope,project,item_owner,grants FROM kabiro.library_item WHERE id = NEW.library_id; END IF;
    ELSIF TG_OP = 'DELETE' THEN item_scope := OLD.scope; project := OLD.project_id; item_owner := OLD.owner_id; grants := COALESCE(OLD.project_grants,'{}'::jsonb);
    ELSIF TG_OP = 'INSERT' THEN item_scope := NEW.scope; project := NEW.project_id; item_owner := NEW.owner_id; grants := COALESCE(NEW.project_grants,'{}'::jsonb);
    ELSE item_scope := NEW.scope; project := NEW.project_id; item_owner := NEW.owner_id; grants := COALESCE(OLD.project_grants,'{}'::jsonb) || COALESCE(NEW.project_grants,'{}'::jsonb); END IF;
    IF item_scope = 'system' THEN PERFORM kabiro.notify_read_invalidation(nil,'sources',nil,'shared');
    ELSIF item_scope = 'project' AND project IS NOT NULL THEN PERFORM kabiro.notify_read_invalidation(project,'sources',project,'shared');
    ELSIF item_scope = 'personal' AND item_owner IS NOT NULL THEN
      PERFORM kabiro.notify_read_invalidation(nil,'sources',nil,item_owner::text);
      FOR grant_project IN SELECT jsonb_object_keys(COALESCE(grants,'{}'::jsonb)) LOOP
        PERFORM kabiro.notify_read_invalidation(grant_project::uuid,'sources',grant_project::uuid,'shared');
        PERFORM kabiro.notify_read_invalidation(grant_project::uuid,'inputs',grant_project::uuid,'shared');
      END LOOP;
    END IF;
    RETURN NULL;
  END IF;
  IF TG_OP = 'DELETE' THEN project := OLD.project_id; ELSE project := NEW.project_id; END IF;
  IF project IS NULL THEN RETURN NULL; END IF;
  IF TG_TABLE_NAME = 'project_agent_run' THEN IF TG_OP = 'DELETE' THEN is_prod := OLD.source = 'production'; ELSE is_prod := NEW.source = 'production'; END IF; END IF;
  FOR i IN 0..TG_NARGS-1 LOOP
    IF TG_ARGV[i] LIKE 'prod:%' THEN IF is_prod THEN PERFORM kabiro.notify_read_invalidation(project,substring(TG_ARGV[i] FROM 6),project,'shared'); END IF;
    ELSE PERFORM kabiro.notify_read_invalidation(project,TG_ARGV[i],project,'shared'); END IF;
  END LOOP;
  RETURN NULL;
END $$;

CREATE FUNCTION kabiro.notify_read_invalidation(project uuid, target_scope text, resource uuid, target_audience text DEFAULT 'shared'::text) RETURNS void LANGUAGE sql AS $$
  -- Lock-free transactional notification: Postgres buffers NOTIFY in memory, deduplicates per tx, delivers on COMMIT.
  SELECT pg_notify('kabiro_read_invalidation', json_build_object('projectId',$1,'scope',$2,'resourceId',$3,'audience',$4)::text)
  WHERE $1 IS NOT NULL AND $3 IS NOT NULL;
$$;
