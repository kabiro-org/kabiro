-- Projections routines. Run before Drizzle tables, with check_function_bodies disabled.

CREATE FUNCTION kabiro.invalidate_kabiro_reads() RETURNS trigger LANGUAGE plpgsql AS $$
<<projection>>
DECLARE nil CONSTANT uuid := '00000000-0000-0000-0000-000000000000'; record jsonb; project uuid; ticket uuid; change uuid; conversation uuid; audience text := 'shared'; person uuid; dev_only boolean := false;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    CASE TG_TABLE_NAME
      WHEN 'account_access' THEN IF (OLD.disabled_at,OLD.directory_disabled_at,OLD.disabled_by,OLD.administrator_since) IS NOT DISTINCT FROM (NEW.disabled_at,NEW.directory_disabled_at,NEW.disabled_by,NEW.administrator_since) THEN RETURN NULL; END IF;
      WHEN 'agent_turn' THEN IF (OLD.state,OLD.outcome_summary) IS NOT DISTINCT FROM (NEW.state,NEW.outcome_summary) THEN RETURN NULL; END IF;
      WHEN 'project_membership' THEN IF (OLD.role,OLD.manage_project) IS NOT DISTINCT FROM (NEW.role,NEW.manage_project) THEN RETURN NULL; END IF;
      WHEN 'project' THEN IF (OLD.name,OLD.slug,OLD.repository_url,OLD.default_branch,OLD.desktop_background_key,OLD.delivery_queue_change_id,OLD.staging_preview,COALESCE(OLD.setup_readiness,'{}'::jsonb),COALESCE(OLD.setup_state,'{}'::jsonb),COALESCE(OLD.knowledge_state,'{}'::jsonb),COALESCE(OLD.release_grants,'[]'::jsonb),OLD.otel_topology) IS NOT DISTINCT FROM (NEW.name,NEW.slug,NEW.repository_url,NEW.default_branch,NEW.desktop_background_key,NEW.delivery_queue_change_id,NEW.staging_preview,COALESCE(NEW.setup_readiness,'{}'::jsonb),COALESCE(NEW.setup_state,'{}'::jsonb),COALESCE(NEW.knowledge_state,'{}'::jsonb),COALESCE(NEW.release_grants,'[]'::jsonb),NEW.otel_topology) THEN RETURN NULL; END IF;
      WHEN 'conversation_context' THEN IF (OLD.conversation_id,OLD.kind,OLD.mode,OLD.ordinal,OLD.title,OLD.change_id,OLD.native_session_id,OLD.previous_context_id,OLD.original) IS NOT DISTINCT FROM (NEW.conversation_id,NEW.kind,NEW.mode,NEW.ordinal,NEW.title,NEW.change_id,NEW.native_session_id,NEW.previous_context_id,NEW.original) THEN RETURN NULL; END IF;
      WHEN 'candidate_review' THEN IF (OLD.state,OLD.turn_id,OLD.ui_required,OLD.supersedes_id,OLD.repair_prompted_at,OLD.completed_at,OLD.result IS NOT NULL,OLD.finding_checks IS NOT NULL) IS NOT DISTINCT FROM (NEW.state,NEW.turn_id,NEW.ui_required,NEW.supersedes_id,NEW.repair_prompted_at,NEW.completed_at,NEW.result IS NOT NULL,NEW.finding_checks IS NOT NULL) THEN RETURN NULL; END IF;
      ELSE IF (to_jsonb(OLD)-ARRAY['updated_at','session_updated_at','owner_expires_at','owner_token','lease_owner','lease_expires_at']) = (to_jsonb(NEW)-ARRAY['updated_at','session_updated_at','owner_expires_at','owner_token','lease_owner','lease_expires_at']) THEN RETURN NULL; END IF;
    END CASE;
  END IF;
  IF TG_TABLE_NAME = 'knowledge_revision' THEN
    IF TG_OP = 'DELETE' THEN SELECT project_id INTO project FROM kabiro.knowledge_page WHERE id = OLD.page_id; ELSE SELECT project_id INTO project FROM kabiro.knowledge_page WHERE id = NEW.page_id; END IF;
    IF project IS NOT NULL THEN PERFORM kabiro.notify_read_invalidation(project,'knowledge',project,'shared'); END IF; RETURN NULL;
  END IF;
  IF TG_TABLE_NAME = 'candidate_review' THEN IF TG_OP = 'DELETE' THEN change := OLD.change_id; ELSE change := NEW.change_id; END IF;
  ELSIF TG_TABLE_NAME = 'conversation_context' THEN IF TG_OP = 'DELETE' THEN conversation := OLD.conversation_id; change := OLD.change_id; dev_only := OLD.kind = 'coding'; ELSE conversation := NEW.conversation_id; change := NEW.change_id; dev_only := NEW.kind = 'coding'; END IF;
  ELSIF TG_TABLE_NAME = 'ticket_revision' THEN IF TG_OP = 'DELETE' THEN ticket := OLD.ticket_id; dev_only := OLD.kind = 'technical_design'; ELSE ticket := NEW.ticket_id; dev_only := NEW.kind = 'technical_design'; END IF;
  ELSE
    record := CASE WHEN TG_OP = 'DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END;
    IF TG_TABLE_NAME IN ('account_access','inbox_receipt') THEN
      person := (record->>'user_id')::uuid;
      IF TG_TABLE_NAME = 'account_access' THEN PERFORM pg_notify('kabiro_read_invalidation', json_build_object('kind','auth','userId',person)::text); END IF;
      PERFORM kabiro.notify_read_invalidation(p.id,'inbox',p.id,a)
      FROM kabiro.project p CROSS JOIN unnest(CASE WHEN TG_TABLE_NAME = 'account_access' THEN ARRAY[person::text,'shared'] ELSE ARRAY[person::text] END) AS a
      WHERE EXISTS(SELECT 1 FROM kabiro.project_membership m WHERE m.project_id = p.id AND m.user_id = person) OR EXISTS(SELECT 1 FROM kabiro.account_access aa WHERE aa.user_id = person AND aa.administrator_since IS NOT NULL);
      RETURN NULL;
    END IF;
    project := (CASE WHEN TG_TABLE_NAME = 'project' THEN record->>'id' WHEN record->>'scope_type' = 'project' THEN record->>'scope_id' ELSE record->>'project_id' END)::uuid;
    IF TG_TABLE_NAME = 'project_membership' THEN
      PERFORM pg_notify('kabiro_read_invalidation', json_build_object('kind','auth','userId',(record->>'user_id')::uuid)::text);
      IF project IS NOT NULL THEN PERFORM kabiro.notify_read_invalidation(nil,'projects',project,record->>'user_id'); END IF;
    END IF;
    IF TG_TABLE_NAME = 'project' THEN
      IF project IS NULL THEN RETURN NULL; END IF;
      IF TG_OP = 'DELETE' THEN PERFORM pg_notify('kabiro_read_invalidation', json_build_object('projectId',project,'scope','projects','resourceId',project,'audience','shared')::text); RETURN NULL; END IF;
      IF TG_OP = 'INSERT' THEN
        PERFORM kabiro.notify_read_invalidation(project,s,project,'shared') FROM unnest(ARRAY['inbox','lifecycle','projects']) AS s;
        PERFORM kabiro.notify_read_invalidation(nil,'projects',project,record->>'created_by');
      ELSIF TG_OP = 'UPDATE' THEN
        IF (OLD.name,OLD.slug,OLD.repository_url,OLD.default_branch) IS DISTINCT FROM (NEW.name,NEW.slug,NEW.repository_url,NEW.default_branch) THEN PERFORM kabiro.notify_read_invalidation(project,'inbox',project); END IF;
        IF (OLD.name,OLD.slug,OLD.repository_url,OLD.default_branch,OLD.desktop_background_key) IS DISTINCT FROM (NEW.name,NEW.slug,NEW.repository_url,NEW.default_branch,NEW.desktop_background_key) THEN PERFORM kabiro.notify_read_invalidation(project,'projects',project,'shared'); END IF;
        IF (OLD.delivery_queue_change_id,OLD.staging_preview,COALESCE(OLD.setup_readiness,'{}'::jsonb),COALESCE(OLD.setup_state,'{}'::jsonb)) IS DISTINCT FROM (NEW.delivery_queue_change_id,NEW.staging_preview,COALESCE(NEW.setup_readiness,'{}'::jsonb),COALESCE(NEW.setup_state,'{}'::jsonb)) THEN PERFORM kabiro.notify_read_invalidation(project,'lifecycle',project); END IF;
        IF COALESCE(OLD.knowledge_state,'{}'::jsonb) IS DISTINCT FROM COALESCE(NEW.knowledge_state,'{}'::jsonb) THEN PERFORM kabiro.notify_read_invalidation(project,'knowledge',project,'shared'); END IF;
        IF COALESCE(OLD.release_grants,'[]'::jsonb) IS DISTINCT FROM COALESCE(NEW.release_grants,'[]'::jsonb) THEN PERFORM kabiro.notify_read_invalidation(project,'releases',project,'shared'); END IF;
        IF OLD.otel_topology IS DISTINCT FROM NEW.otel_topology THEN PERFORM kabiro.notify_read_invalidation(project,'system',project); END IF;
      END IF;
      RETURN NULL;
    END IF;
    IF TG_TABLE_NAME IN ('epic','ticket_dependency') THEN IF project IS NOT NULL THEN PERFORM kabiro.notify_read_invalidation(project,'planning',project,'shared'); END IF; RETURN NULL; END IF;
    IF TG_TABLE_NAME = 'knowledge_page' THEN IF project IS NOT NULL THEN PERFORM kabiro.notify_read_invalidation(project,'knowledge',project,'shared'); END IF; RETURN NULL; END IF;
    ticket := (CASE WHEN TG_TABLE_NAME = 'ticket' THEN record->>'id' WHEN record->>'scope_type' = 'ticket' THEN record->>'scope_id' ELSE record->>'ticket_id' END)::uuid;
    change := CASE WHEN TG_TABLE_NAME = 'change' THEN (record->>'id')::uuid
      WHEN TG_TABLE_NAME = 'review_message' THEN (SELECT change_id FROM kabiro.review_feedback WHERE id = (record->>'feedback_id')::uuid)
      WHEN record->>'scope_type' = 'change' THEN (record->>'scope_id')::uuid ELSE (record->>'change_id')::uuid END;
    conversation := (CASE WHEN TG_TABLE_NAME = 'ticket_conversation' THEN record->>'id' ELSE record->>'conversation_id' END)::uuid;
    IF TG_TABLE_NAME = 'ticket_follower' THEN audience := record->>'user_id'; END IF;
  END IF;
  IF change IS NOT NULL AND TG_TABLE_NAME <> 'change' THEN SELECT project_id,ticket_id INTO project,ticket FROM kabiro.change WHERE id = projection.change;
  ELSIF conversation IS NOT NULL THEN SELECT project_id,ticket_id,CASE WHEN ticket_id IS NULL THEN created_by::text ELSE 'shared' END INTO project,ticket,audience FROM kabiro.ticket_conversation WHERE id = projection.conversation;
  ELSIF ticket IS NOT NULL AND project IS NULL THEN SELECT project_id INTO project FROM kabiro.ticket WHERE id = projection.ticket;
  END IF;
  IF TG_TABLE_NAME = 'agent_turn' AND ticket IS NULL THEN audience := record->>'created_by'; END IF;
  IF audience = 'shared' AND (dev_only OR
    (TG_TABLE_NAME = 'conversation_entry' AND (record->>'visibility' = 'developer' OR record->'payload'->>'visibility' = 'developer')) OR
    (TG_TABLE_NAME = 'agent_turn' AND (record->'authority'->>'visibility' = 'developer' OR record->'authority'->>'mode' = 'build' OR record->'input'->>'intent' IN ('technical-planning','full-planning')))
  ) THEN audience := 'developer'; END IF;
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
  IF TG_TABLE_NAME = 'runtime_attempt' AND record->>'workspace_id' IS NOT NULL THEN PERFORM kabiro.notify_read_invalidation(w.project_id,'personal-coding',w.id,w.owner_user_id::text) FROM kabiro.development_workspace w WHERE w.id = (record->>'workspace_id')::uuid AND w.kind = 'personal' AND w.owner_user_id IS NOT NULL; END IF;
  IF TG_NARGS > 0 AND TG_ARGV[0] = 'conversation' THEN PERFORM kabiro.notify_read_invalidation(project,'conversation',COALESCE(ticket,project),audience); END IF;
  IF ticket IS NOT NULL THEN PERFORM kabiro.notify_read_invalidation(project,'ticket',ticket,audience); END IF;
  IF change IS NOT NULL THEN PERFORM kabiro.notify_read_invalidation(project,'review',change,audience); END IF;
  IF (TG_NARGS > 0 AND TG_ARGV[0] = 'lifecycle') OR (change IS NOT NULL AND TG_TABLE_NAME IN ('agent_turn','audit_event')) THEN PERFORM kabiro.notify_read_invalidation(project,'lifecycle',project); END IF;
  RETURN NULL;
END $$;

CREATE FUNCTION kabiro.invalidate_settings_reads() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE nil CONSTANT uuid := '00000000-0000-0000-0000-000000000000'; row_data jsonb; project uuid; resource uuid; audience text := 'shared'; item_scope text; item_owner uuid; grants jsonb; grant_project text; is_prod boolean := false; i int;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    CASE TG_TABLE_NAME
      WHEN 'monitoring_hook' THEN IF (OLD.project_id,OLD.name,OLD.version,OLD.enabled,OLD.secret_digest,OLD.policy_id,OLD.delegated_by,OLD.delegation,OLD.instructions,OLD.capture_otel_payloads,OLD.source_ids) IS NOT DISTINCT FROM (NEW.project_id,NEW.name,NEW.version,NEW.enabled,NEW.secret_digest,NEW.policy_id,NEW.delegated_by,NEW.delegation,NEW.instructions,NEW.capture_otel_payloads,NEW.source_ids) THEN RETURN NULL; END IF;
      WHEN 'project_agent' THEN IF (OLD.slug,OLD.name,OLD.description,OLD.instructions,OLD.model_id,OLD.reasoning_effort,OLD.memory_enabled,OLD.published_branch,OLD.published_pr_url,OLD.published_at,OLD.updated_at) IS NOT DISTINCT FROM (NEW.slug,NEW.name,NEW.description,NEW.instructions,NEW.model_id,NEW.reasoning_effort,NEW.memory_enabled,NEW.published_branch,NEW.published_pr_url,NEW.published_at,NEW.updated_at) THEN RETURN NULL; END IF;
      WHEN 'project_agent_run' THEN IF (OLD.source,OLD.status,OLD.feedback_score,OLD.error_message,OLD.duration_ms,OLD.input_tokens,OLD.output_tokens,OLD.environment,OLD.prompt_version,OLD.model_id,OLD.entity_name,OLD.agent_id) IS NOT DISTINCT FROM (NEW.source,NEW.status,NEW.feedback_score,NEW.error_message,NEW.duration_ms,NEW.input_tokens,NEW.output_tokens,NEW.environment,NEW.prompt_version,NEW.model_id,NEW.entity_name,NEW.agent_id) THEN RETURN NULL; END IF;
      WHEN 'workspace_coding_session' THEN IF (OLD.workspace_id,OLD.space,OLD.title,OLD.runtime_attempt_id,OLD.opencode_session_id,OLD.state,OLD.active_prompt_id,OLD.model_id,OLD.coding_reasoning,OLD.last_error,OLD.last_checkpoint_tree,OLD.updated_at) IS NOT DISTINCT FROM (NEW.workspace_id,NEW.space,NEW.title,NEW.runtime_attempt_id,NEW.opencode_session_id,NEW.state,NEW.active_prompt_id,NEW.model_id,NEW.coding_reasoning,NEW.last_error,NEW.last_checkpoint_tree,NEW.updated_at) THEN RETURN NULL; END IF;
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
  IF TG_TABLE_NAME IN ('library_item','library_revision','library_choice') THEN
    row_data := CASE WHEN TG_OP = 'DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END;
    IF row_data->>'kind' <> 'mcp' THEN RETURN NULL; END IF;
    IF TG_TABLE_NAME = 'library_choice' THEN
      item_scope := row_data->>'scope'; project := CASE WHEN item_scope = 'system' THEN nil ELSE (row_data->>'context_id')::uuid END;
      audience := CASE WHEN item_scope = 'personal' THEN row_data->>'user_id' ELSE 'shared' END;
      PERFORM kabiro.notify_read_invalidation(project,'sources',project,audience); RETURN NULL;
    END IF;
    IF TG_TABLE_NAME = 'library_revision' THEN
      SELECT scope,project_id,owner_id,project_grants INTO item_scope,project,item_owner,grants FROM kabiro.library_item WHERE id = (row_data->>'library_id')::uuid;
    ELSE
      item_scope := row_data->>'scope'; project := (row_data->>'project_id')::uuid; item_owner := (row_data->>'owner_id')::uuid;
      grants := COALESCE(CASE WHEN TG_OP = 'INSERT' THEN '{}'::jsonb ELSE to_jsonb(OLD)->'project_grants' END,'{}'::jsonb) || COALESCE(CASE WHEN TG_OP = 'DELETE' THEN '{}'::jsonb ELSE to_jsonb(NEW)->'project_grants' END,'{}'::jsonb);
    END IF;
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
  WHERE $3 IS NOT NULL AND ($1 = '00000000-0000-0000-0000-000000000000'::uuid OR EXISTS(SELECT 1 FROM kabiro.project WHERE id = $1));
$$;
