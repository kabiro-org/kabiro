-- Projections routines. Run before Drizzle tables, with check_function_bodies disabled.

CREATE FUNCTION kabiro.invalidate_kabiro_reads() RETURNS trigger LANGUAGE plpgsql AS $$
<<projection>>
DECLARE record jsonb; project uuid; ticket uuid; change uuid; conversation uuid; audience text := 'shared'; person uuid;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    CASE TG_TABLE_NAME
      WHEN 'agent_turn' THEN IF (OLD.state,OLD.outcome_summary) IS NOT DISTINCT FROM (NEW.state,NEW.outcome_summary) THEN RETURN NULL; END IF;
      WHEN 'conversation_context' THEN
        -- Compare lightweight metadata directly instead of serializing multi-MB transcript/archived_session JSONB.
        IF (OLD.conversation_id,OLD.kind,OLD.mode,OLD.ordinal,OLD.title,OLD.change_id,OLD.native_session_id,OLD.previous_context_id,OLD.original)
          IS NOT DISTINCT FROM (NEW.conversation_id,NEW.kind,NEW.mode,NEW.ordinal,NEW.title,NEW.change_id,NEW.native_session_id,NEW.previous_context_id,NEW.original) THEN RETURN NULL; END IF;
      ELSE
        IF (to_jsonb(OLD)-ARRAY['updated_at','writer_updated_at','session_updated_at','owner_expires_at','owner_token']) =
           (to_jsonb(NEW)-ARRAY['updated_at','writer_updated_at','session_updated_at','owner_expires_at','owner_token']) THEN RETURN NULL; END IF;
    END CASE;
  END IF;
  record := CASE WHEN TG_OP = 'DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END;
  IF TG_TABLE_NAME IN ('account_access','inbox_receipt') THEN
    person := (record->>'user_id')::uuid;
    IF TG_TABLE_NAME = 'account_access' THEN PERFORM pg_notify('kabiro_read_invalidation', json_build_object('kind','auth','userId',person)::text); END IF;
    PERFORM kabiro.touch_read_version(p.id,'inbox',p.id,a)
    FROM kabiro.project p CROSS JOIN unnest(CASE WHEN TG_TABLE_NAME = 'account_access' THEN ARRAY[person::text,'shared'] ELSE ARRAY[person::text] END) AS a
    WHERE EXISTS(SELECT 1 FROM kabiro.project_membership m WHERE m.project_id = p.id AND m.user_id = person)
       OR EXISTS(SELECT 1 FROM kabiro.account_access aa WHERE aa.user_id = person AND aa.administrator_since IS NOT NULL);
    RETURN NULL;
  END IF;
  project := (CASE WHEN TG_TABLE_NAME = 'project' THEN record->>'id' WHEN record->>'scope_type' = 'project' THEN record->>'scope_id' ELSE record->>'project_id' END)::uuid;
  ticket := (CASE WHEN TG_TABLE_NAME = 'ticket' THEN record->>'id' WHEN record->>'scope_type' = 'ticket' THEN record->>'scope_id' ELSE record->>'ticket_id' END)::uuid;
  change := CASE WHEN TG_TABLE_NAME = 'change' THEN (record->>'id')::uuid
    WHEN TG_TABLE_NAME = 'review_message' THEN (SELECT change_id FROM kabiro.review_feedback WHERE id = (record->>'feedback_id')::uuid)
    WHEN record->>'scope_type' = 'change' THEN (record->>'scope_id')::uuid ELSE (record->>'change_id')::uuid END;
  conversation := (CASE WHEN TG_TABLE_NAME = 'ticket_conversation' THEN record->>'id' ELSE record->>'conversation_id' END)::uuid;
  IF TG_TABLE_NAME = 'ticket_follower' THEN audience := record->>'user_id'; END IF;
  IF change IS NOT NULL THEN SELECT project_id,ticket_id INTO project,ticket FROM kabiro.change WHERE id = projection.change;
  ELSIF conversation IS NOT NULL THEN SELECT project_id,ticket_id,CASE WHEN ticket_id IS NULL THEN created_by::text ELSE 'shared' END INTO project,ticket,audience FROM kabiro.ticket_conversation WHERE id = projection.conversation;
  ELSIF ticket IS NOT NULL THEN SELECT project_id INTO project FROM kabiro.ticket WHERE id = projection.ticket;
  END IF;
  IF TG_TABLE_NAME = 'agent_turn' AND ticket IS NULL THEN audience := record->>'created_by'; END IF;
  IF audience = 'shared' AND (
    (TG_TABLE_NAME = 'ticket_revision' AND record->>'kind' = 'technical_design') OR
    (TG_TABLE_NAME = 'conversation_entry' AND (record->>'visibility' = 'developer' OR record->'payload'->>'visibility' = 'developer')) OR
    (TG_TABLE_NAME = 'conversation_context' AND record->>'kind' = 'coding') OR
    (TG_TABLE_NAME = 'agent_turn' AND (record->'authority'->>'visibility' = 'developer' OR record->'authority'->>'mode' = 'build'
      OR record->'input'->>'intent' IN ('technical-planning','full-planning')))
  ) THEN audience := 'developer'; END IF;
  IF project IS NULL OR audience IS NULL THEN RETURN NULL; END IF;
  PERFORM kabiro.touch_read_version(project,'inbox',project,audience);
  IF TG_NARGS > 0 AND TG_ARGV[0] = 'conversation' THEN PERFORM kabiro.touch_read_version(project,'conversation',COALESCE(ticket,project),audience); END IF;
  IF ticket IS NOT NULL THEN PERFORM kabiro.touch_read_version(project,'ticket',ticket,audience); END IF;
  IF change IS NOT NULL THEN PERFORM kabiro.touch_read_version(project,'review',change,audience); END IF;
  IF (TG_NARGS > 0 AND TG_ARGV[0] = 'lifecycle') OR (change IS NOT NULL AND TG_TABLE_NAME IN ('agent_turn','audit_event','operation')) THEN PERFORM kabiro.touch_read_version(project,'lifecycle',project); END IF;
  IF TG_TABLE_NAME = 'knowledge_page' OR (TG_TABLE_NAME = 'operation' AND record->>'kind' = 'knowledge.generation') THEN PERFORM kabiro.touch_read_version(project,'knowledge',project); END IF;
  IF TG_TABLE_NAME = 'project' THEN
    IF TG_OP = 'UPDATE' AND OLD.otel_topology IS DISTINCT FROM NEW.otel_topology THEN PERFORM kabiro.touch_read_version(project,'system',project); END IF;
    IF TG_OP IN ('INSERT','UPDATE') AND (OLD.delivery_queue_change_id,OLD.staging_preview,COALESCE(OLD.setup_readiness,'{}'::jsonb))
      IS DISTINCT FROM (NEW.delivery_queue_change_id,NEW.staging_preview,NEW.setup_readiness) THEN PERFORM kabiro.touch_read_version(project,'lifecycle',project); END IF;
  END IF;
  RETURN NULL;
END $$;

CREATE FUNCTION kabiro.invalidate_settings_reads() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE record jsonb; project uuid; library_scope text; scopes text[] := ARRAY['sources'];
BEGIN
  IF TG_TABLE_NAME = 'project_membership' THEN
    IF TG_OP = 'UPDATE' AND (OLD.role,OLD.manage_project) IS NOT DISTINCT FROM (NEW.role,NEW.manage_project) THEN RETURN NULL; END IF;
    project := CASE WHEN TG_OP = 'DELETE' THEN OLD.project_id ELSE NEW.project_id END;
    PERFORM pg_notify('kabiro_read_invalidation', json_build_object('kind','auth','userId',CASE WHEN TG_OP = 'DELETE' THEN OLD.user_id ELSE NEW.user_id END)::text);
    -- Cached Settings capabilities must follow current Project authority even when read authorization stays valid.
    PERFORM kabiro.touch_read_version(project,s,project) FROM unnest(TG_ARGV) AS s;
    RETURN NULL;
  END IF;
  IF TG_OP = 'UPDATE' AND (to_jsonb(OLD)-ARRAY['updated_at','owner_expires_at','owner_token','received_window','received_count']) = (to_jsonb(NEW)-ARRAY['updated_at','owner_expires_at','owner_token','received_window','received_count']) THEN RETURN NULL; END IF;
  record := CASE WHEN TG_OP = 'DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END;
  IF TG_NARGS > 0 THEN
    project := CASE WHEN TG_TABLE_NAME = 'workspace_coding_session' THEN (SELECT project_id FROM kabiro.development_workspace WHERE id = (record->>'workspace_id')::uuid) ELSE (record->>'project_id')::uuid END;
    scopes := TG_ARGV || CASE WHEN TG_TABLE_NAME = 'project_agent_run' AND record->>'source' = 'production' THEN ARRAY['system'] ELSE ARRAY[]::text[] END;
  ELSIF TG_TABLE_NAME = 'library_choice' THEN
    IF record->>'kind' <> 'mcp' OR record->>'scope' = 'personal' THEN RETURN NULL; END IF;
    project := CASE WHEN record->>'scope' = 'project' THEN (record->>'context_id')::uuid END;
  ELSIF TG_TABLE_NAME = 'operation' THEN
    IF record->>'kind' = 'releases.attempt' THEN SELECT project_id INTO project FROM kabiro.project_release WHERE id = (record->>'scope_id')::uuid; scopes := ARRAY['releases'];
    ELSE project := (record->>'scope_id')::uuid; scopes := ARRAY['lifecycle']; END IF;
  ELSE
    IF record->>'kind' <> 'mcp' THEN RETURN NULL; END IF;
    IF TG_TABLE_NAME = 'library_item' THEN
      library_scope := record->>'scope'; project := (record->>'project_id')::uuid;
      IF library_scope = 'personal' THEN
        PERFORM kabiro.touch_read_version(k::uuid,'sources',k::uuid) FROM jsonb_object_keys(
          COALESCE(CASE WHEN TG_OP IN ('UPDATE','DELETE') THEN OLD.project_grants END,'{}'::jsonb) ||
          COALESCE(CASE WHEN TG_OP IN ('INSERT','UPDATE') THEN NEW.project_grants END,'{}'::jsonb)) AS k
        WHERE k ~ '^[0-9a-f-]{36}$';
        RETURN NULL;
      END IF;
    ELSE SELECT scope,project_id INTO library_scope,project FROM kabiro.library_item WHERE id = COALESCE((record->>'library_id')::uuid,(record->>'id')::uuid) AND kind = 'mcp'; END IF;
    IF library_scope IS NULL OR library_scope = 'personal' THEN RETURN NULL; END IF;
  END IF;
  IF project IS NOT NULL THEN PERFORM kabiro.touch_read_version(project,s,project) FROM unnest(scopes) AS s;
  ELSIF TG_NARGS = 0 AND TG_TABLE_NAME <> 'operation' THEN
    -- Shared Kabiro source changes invalidate authorized Project reads, not personal choices or private connections.
    PERFORM kabiro.touch_read_version(p.id,s,p.id) FROM kabiro.project p CROSS JOIN unnest(scopes) AS s;
  END IF;
  RETURN NULL;
END $$;

CREATE FUNCTION kabiro.touch_read_version(project uuid, target_scope text, resource uuid, target_audience text DEFAULT 'shared'::text) RETURNS void LANGUAGE sql AS $$
  -- Lock-free transactional notification: Postgres buffers NOTIFY in memory, deduplicates per tx, delivers on COMMIT.
  SELECT pg_notify('kabiro_read_invalidation', json_build_object('projectId',$1,'scope',$2,'resourceId',$3,'audience',$4)::text)
  FROM kabiro.project WHERE id = $1 AND $3 IS NOT NULL;
$$;
