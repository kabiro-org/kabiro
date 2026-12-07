-- Projections routines. Run before Drizzle tables, with check_function_bodies disabled.

CREATE FUNCTION kabiro.invalidate_kabiro_reads() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
<<projection>>
DECLARE
  record jsonb;
  project uuid;
  ticket uuid;
  change uuid;
  conversation uuid;
  audience text := 'shared';
  person uuid;
BEGIN
  IF TG_OP='UPDATE' THEN
    IF TG_TABLE_NAME='agent_turn' THEN
      IF (OLD.state,OLD.outcome_summary) IS NOT DISTINCT FROM (NEW.state,NEW.outcome_summary) THEN RETURN NULL; END IF;
    ELSIF TG_TABLE_NAME='conversation_context' THEN
      -- Compare lightweight metadata directly instead of serializing multi-MB transcript/archived_session JSONB.
      IF (OLD.conversation_id,OLD.kind,OLD.mode,OLD.ordinal,OLD.title,OLD.change_id,OLD.native_session_id,OLD.previous_context_id,OLD.original)
        IS NOT DISTINCT FROM
         (NEW.conversation_id,NEW.kind,NEW.mode,NEW.ordinal,NEW.title,NEW.change_id,NEW.native_session_id,NEW.previous_context_id,NEW.original)
        THEN RETURN NULL; END IF;
    ELSIF (to_jsonb(OLD)-ARRAY['updated_at','owner_expires_at','owner_token']) =
          (to_jsonb(NEW)-ARRAY['updated_at','owner_expires_at','owner_token']) THEN RETURN NULL;
    END IF;
  END IF;
  record := CASE WHEN TG_OP='DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END;

  IF TG_TABLE_NAME = 'account_access' THEN
    person := (record->>'user_id')::uuid;
    PERFORM pg_notify('kabiro_read_invalidation', json_build_object('kind','auth','userId',person)::text);
    FOR project IN
      SELECT id FROM kabiro.project WHERE EXISTS(
        SELECT 1 FROM kabiro.project_membership WHERE project_id=id AND user_id=person)
        OR EXISTS(SELECT 1 FROM kabiro.account_access WHERE user_id=person AND administrator_since IS NOT NULL)
      ORDER BY id
    LOOP
      PERFORM kabiro.touch_read_version(project,'inbox',project,person::text);
      PERFORM kabiro.touch_read_version(project,'inbox',project);
    END LOOP;
    RETURN NULL;
  END IF;

  project := (record->>'project_id')::uuid;
  ticket := (record->>'ticket_id')::uuid;
  change := (record->>'change_id')::uuid;
  conversation := (record->>'conversation_id')::uuid;
  IF TG_TABLE_NAME='project' THEN project := (record->>'id')::uuid; END IF;
  IF TG_TABLE_NAME='ticket' THEN ticket := (record->>'id')::uuid; END IF;
  IF TG_TABLE_NAME='audit_event' THEN
    IF record->>'kind'='tickets.responsibility_event' AND record->>'scope_type'='ticket' THEN
      ticket := (record->>'scope_id')::uuid;
    ELSIF record->>'kind'='access.change_editing_decision' AND record->>'scope_type'='change' THEN
      change := (record->>'scope_id')::uuid;
    ELSIF record->>'kind'='review.feedback_message' AND record->>'scope_type'='review_feedback' THEN
      SELECT change_id INTO change FROM kabiro.review_feedback WHERE id=(record->>'scope_id')::uuid;
    ELSE
      RETURN NULL;
    END IF;
  END IF;
  IF TG_TABLE_NAME='operation' THEN
    IF record->>'kind'='inbox.receipt' AND record->>'scope_type'='user' THEN
      person := (record->>'scope_id')::uuid;
      FOR project IN
        SELECT id FROM kabiro.project WHERE EXISTS(
          SELECT 1 FROM kabiro.project_membership WHERE project_id=id AND user_id=person)
          OR EXISTS(SELECT 1 FROM kabiro.account_access WHERE user_id=person AND administrator_since IS NOT NULL)
        ORDER BY id
      LOOP
        PERFORM kabiro.touch_read_version(project,'inbox',project,person::text);
      END LOOP;
      RETURN NULL;
    ELSIF record->>'kind' IN ('delivery.merge','delivery.pull_request','delivery.promotion') AND record->>'scope_type'='change' THEN
      change := (record->>'scope_id')::uuid;
    ELSIF record->>'kind'='access.change_editing_request' AND record->>'scope_type'='change' THEN
      change := (record->>'scope_id')::uuid;
      audience := record->'payload'->>'ownerId';
    ELSIF record->>'kind'='review.scenario' AND record->>'scope_type'='candidate_review' THEN
      SELECT change_id INTO change FROM kabiro.candidate_review WHERE id=(record->>'scope_id')::uuid;
    ELSIF record->>'kind' IN ('project.delivery_queue','delivery.staging_preview','knowledge.generation') AND record->>'scope_type'='project' THEN
      project := (record->>'scope_id')::uuid;
    ELSIF record->>'kind' IN ('tickets.responsibility','tickets.implementation_order') AND record->>'scope_type'='ticket' THEN
      ticket := (record->>'scope_id')::uuid;
    ELSIF record->>'kind'='tickets.follow' AND record->>'scope_type'='ticket' THEN
      ticket := (record->>'scope_id')::uuid;
      audience := record->'payload'->>'userId';
    ELSIF record->>'kind'='usage.coding_pause' AND record->>'scope_type'='agent_turn' THEN
      SELECT change_id INTO change FROM kabiro.agent_turn WHERE id=(record->>'scope_id')::uuid;
    ELSIF record->>'kind'='runtime.compute_wait' AND record->>'scope_type'='runtime_attempt' THEN
      SELECT project_id,change_id INTO project,change FROM kabiro.runtime_attempt WHERE id=(record->>'scope_id')::uuid;
    ELSE
      RETURN NULL;
    END IF;
  END IF;
  IF TG_TABLE_NAME='change' THEN change := (record->>'id')::uuid; END IF;
  IF TG_TABLE_NAME='ticket_conversation' THEN conversation := (record->>'id')::uuid; END IF;
  IF change IS NOT NULL THEN
    SELECT project_id,ticket_id INTO project,ticket FROM kabiro.change WHERE id=projection.change;
  ELSIF conversation IS NOT NULL THEN
    SELECT project_id,ticket_id,CASE WHEN ticket_id IS NULL THEN created_by::text ELSE 'shared' END
      INTO project,ticket,audience FROM kabiro.ticket_conversation WHERE id=projection.conversation;
  ELSIF ticket IS NOT NULL THEN
    SELECT project_id INTO project FROM kabiro.ticket WHERE id=projection.ticket;
  END IF;
  IF TG_TABLE_NAME='agent_turn' AND ticket IS NULL THEN audience := record->>'created_by'; END IF;
  IF audience='shared' AND (
    TG_TABLE_NAME='technical_design_revision' OR
    (TG_TABLE_NAME='conversation_entry' AND (record->>'visibility'='developer' OR record->'payload'->>'visibility'='developer')) OR
    (TG_TABLE_NAME='conversation_context' AND record->>'kind'='coding') OR
    (TG_TABLE_NAME='agent_turn' AND (
      record->'authority'->>'visibility'='developer' OR
      record->'authority'->>'mode'='build' OR
      record->'input'->>'intent' IN ('technical-planning','full-planning')))
  ) THEN audience := 'developer'; END IF;
  IF project IS NULL OR audience IS NULL THEN RETURN NULL; END IF;

  PERFORM kabiro.touch_read_version(project,'inbox',project,audience);
  IF TG_TABLE_NAME IN ('conversation_entry','conversation_context','ticket_conversation','agent_turn',
    'ticket','ticket_document_revision','requirement_revision','requirement_approval','technical_design_revision') THEN
    PERFORM kabiro.touch_read_version(project,'conversation',COALESCE(ticket,project),audience);
  END IF;
  IF ticket IS NOT NULL THEN
    PERFORM kabiro.touch_read_version(project,'ticket',ticket,audience);
  END IF;
  IF change IS NOT NULL THEN
    PERFORM kabiro.touch_read_version(project,'review',change,audience);
  END IF;
  IF TG_TABLE_NAME IN ('change','runtime_attempt','verification','candidate_review',
    'change_agent_session','change_writer',
    'delivery_approval',
    'review_feedback','review_media')
    OR (TG_TABLE_NAME='agent_turn' AND change IS NOT NULL)
    OR (TG_TABLE_NAME='audit_event' AND record->>'kind' IN ('access.change_editing_decision','review.feedback_message'))
    OR (TG_TABLE_NAME='operation' AND record->>'kind' IN ('delivery.merge','delivery.pull_request','delivery.promotion','delivery.staging_preview','project.delivery_queue','runtime.compute_wait','review.scenario','tickets.implementation_order','usage.coding_pause')) THEN
    PERFORM kabiro.touch_read_version(project,'lifecycle',project);
  END IF;
  IF TG_TABLE_NAME='knowledge_page' OR (TG_TABLE_NAME='operation' AND record->>'kind'='knowledge.generation') THEN
    PERFORM kabiro.touch_read_version(project,'knowledge',project);
  END IF;
  RETURN NULL;
END;
$$;

CREATE FUNCTION kabiro.invalidate_settings_reads() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  record jsonb;
  project uuid;
  library uuid;
  library_scope text;
  target_scope text;
BEGIN
  IF TG_TABLE_NAME='project_membership' THEN
    IF TG_OP='UPDATE' AND (OLD.role,OLD.manage_project) IS NOT DISTINCT FROM (NEW.role,NEW.manage_project)
      THEN RETURN NULL;
    END IF;
    project := CASE WHEN TG_OP='DELETE' THEN OLD.project_id ELSE NEW.project_id END;
    PERFORM pg_notify(
      'kabiro_read_invalidation',
      json_build_object('kind','auth','userId',CASE WHEN TG_OP='DELETE' THEN OLD.user_id ELSE NEW.user_id END)::text
    );
    -- Cached Settings capabilities must follow current Project authority even
    -- when the member remains authorized to read the same version rows.
    FOREACH target_scope IN ARRAY ARRAY['inputs','sources','releases','system','agents'] LOOP
      PERFORM kabiro.touch_read_version(project,target_scope,project);
    END LOOP;
    RETURN NULL;
  END IF;
  IF TG_OP='UPDATE' AND
    (to_jsonb(OLD)-ARRAY['updated_at','owner_expires_at','owner_token','received_window','received_count']) =
    (to_jsonb(NEW)-ARRAY['updated_at','owner_expires_at','owner_token','received_window','received_count'])
    THEN RETURN NULL;
  END IF;
  record := CASE WHEN TG_OP='DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END;
  IF TG_TABLE_NAME IN ('monitoring_hook','monitoring_incident') THEN
    project := (record->>'project_id')::uuid;
    PERFORM kabiro.touch_read_version(project,'inputs',project);
    PERFORM kabiro.touch_read_version(project,'system',project);
    RETURN NULL;
  ELSIF TG_TABLE_NAME='project_release' THEN
    project := (record->>'project_id')::uuid;
    PERFORM kabiro.touch_read_version(project,'releases',project);
    PERFORM kabiro.touch_read_version(project,'system',project);
    RETURN NULL;
  ELSIF TG_TABLE_NAME IN ('project_agent','project_agent_eval','project_agent_run') THEN
    project := (record->>'project_id')::uuid;
    PERFORM kabiro.touch_read_version(project,'agents',project);
    IF TG_TABLE_NAME='project_agent_run' AND record->>'source'='production' THEN
      PERFORM kabiro.touch_read_version(project,'system',project);
    END IF;
    RETURN NULL;
  ELSIF TG_TABLE_NAME='workspace_coding_session' THEN
    SELECT project_id INTO project FROM kabiro.development_workspace WHERE id=(record->>'workspace_id')::uuid;
    IF project IS NULL THEN RETURN NULL; END IF;
    PERFORM kabiro.touch_read_version(project,'system',project);
    PERFORM kabiro.touch_read_version(project,'agents',project);
    RETURN NULL;
  ELSIF TG_TABLE_NAME='operation' THEN
    IF record->>'kind'='releases.access' AND record->>'scope_type'='project' THEN
      project := (record->>'scope_id')::uuid;
      target_scope := 'releases';
    ELSIF record->>'kind'='releases.attempt' AND record->>'scope_type'='project_release' THEN
      SELECT project_id INTO project FROM kabiro.project_release WHERE id=(record->>'scope_id')::uuid;
      IF project IS NULL THEN RETURN NULL; END IF;
      target_scope := 'releases';
    ELSIF record->>'kind' IN ('deploy.target','deploy.promotion','system.otel_topology') AND record->>'scope_type'='project' THEN
      project := (record->>'scope_id')::uuid;
      target_scope := 'system';
    ELSIF record->>'kind' IN ('project.setup_inspection','projects.setup_readiness') AND record->>'scope_type'='project' THEN
      project := (record->>'scope_id')::uuid;
      target_scope := 'lifecycle';
    ELSIF record->>'kind'='mcp.choice' THEN
      IF record->>'scope_type'='personal' THEN RETURN NULL; END IF;
      IF record->>'scope_type'='project' THEN project := (record->>'scope_id')::uuid; END IF;
      target_scope := 'sources';
    ELSE
      RETURN NULL;
    END IF;
  ELSE
    library := COALESCE((record->>'library_id')::uuid,(record->>'id')::uuid);
    IF TG_TABLE_NAME='mcp_library' THEN
      project := (record->>'project_id')::uuid;
      library_scope := record->>'scope';
    ELSE
      SELECT scope,project_id INTO library_scope,project FROM kabiro.mcp_library WHERE id=library;
    END IF;
    IF TG_TABLE_NAME='mcp_connection' AND library_scope='personal' THEN
      FOR project IN
        SELECT DISTINCT key::uuid FROM (
          SELECT jsonb_object_keys(COALESCE(CASE WHEN TG_OP IN ('UPDATE','DELETE') THEN OLD.project_grants END,'{}'::jsonb)) AS key
          UNION
          SELECT jsonb_object_keys(COALESCE(CASE WHEN TG_OP IN ('INSERT','UPDATE') THEN NEW.project_grants END,'{}'::jsonb)) AS key
        ) keys
        WHERE key ~ '^[0-9a-f-]{36}$'
        ORDER BY 1
      LOOP
        PERFORM kabiro.touch_read_version(project,'sources',project);
      END LOOP;
      RETURN NULL;
    END IF;
    IF library_scope IS NULL OR library_scope='personal' THEN RETURN NULL; END IF;
    target_scope := 'sources';
  END IF;
  IF project IS NOT NULL THEN
    PERFORM kabiro.touch_read_version(project,target_scope,project);
  ELSE
    -- Shared Kabiro source changes invalidate authorized Project reads, not
    -- personal choices or private connection contents.
    FOR project IN SELECT id FROM kabiro.project ORDER BY id LOOP
      PERFORM kabiro.touch_read_version(project,target_scope,project);
    END LOOP;
  END IF;
  RETURN NULL;
END;
$$;

CREATE FUNCTION kabiro.project_knowledge_page_outline() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_OP='DELETE' THEN
    DELETE FROM kabiro.knowledge_page_outline WHERE id=OLD.id;
  ELSE
    INSERT INTO kabiro.knowledge_page_outline
      SELECT NEW.id,NEW.project_id,NEW.slug,NEW.title,NEW.parent_id,NEW.sort_order,NEW.icon,
        NEW.metadata_version,NEW.state,NEW.version,NEW.current_revision_id,NEW.created_at,NEW.updated_at
    ON CONFLICT (id) DO UPDATE SET
      project_id=EXCLUDED.project_id,slug=EXCLUDED.slug,title=EXCLUDED.title,parent_id=EXCLUDED.parent_id,sort_order=EXCLUDED.sort_order,
      icon=EXCLUDED.icon,metadata_version=EXCLUDED.metadata_version,state=EXCLUDED.state,
      version=EXCLUDED.version,current_revision_id=EXCLUDED.current_revision_id,updated_at=EXCLUDED.updated_at;
  END IF;
  RETURN NULL;
END;
$$;

CREATE FUNCTION kabiro.touch_read_version(project uuid, target_scope text, resource uuid, target_audience text DEFAULT 'shared'::text) RETURNS void
    LANGUAGE plpgsql
    AS $_$
BEGIN
  IF $1 IS NULL OR $3 IS NULL OR NOT EXISTS(SELECT 1 FROM kabiro.project WHERE id=$1) THEN RETURN; END IF;
  -- Lock-free transactional notification: Postgres buffers NOTIFY in memory,
  -- deduplicates identical payloads per transaction, and delivers only on COMMIT.
  PERFORM pg_notify(
    'kabiro_read_invalidation',
    json_build_object('projectId',$1,'scope',$2,'resourceId',$3,'audience',$4)::text
  );
END;
$_$;
