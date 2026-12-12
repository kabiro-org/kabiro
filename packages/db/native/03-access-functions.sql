-- Access routines. Run before Drizzle tables, with check_function_bodies disabled.

CREATE FUNCTION kabiro.check_session_access() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE access kabiro.account_access;
BEGIN
  SELECT * INTO access FROM kabiro.account_access WHERE user_id = NEW.user_id FOR SHARE;
  IF NOT FOUND OR access.disabled_at IS NOT NULL OR access.directory_disabled_at IS NOT NULL THEN
    RAISE EXCEPTION 'Account access is disabled' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION kabiro.enqueue_access_revocation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE targets uuid[]; updated uuid[]; skipped uuid[]; notify_id uuid;
BEGIN
  IF TG_TABLE_NAME = 'project' THEN
    SELECT ARRAY(SELECT user_id FROM kabiro.account_access WHERE administrator_since IS NOT NULL
      UNION SELECT user_id FROM kabiro.project_membership WHERE project_id = NEW.id) INTO targets;
    notify_id := NEW.id;
  ELSIF TG_TABLE_NAME = 'account_access' THEN
    IF NEW.disabled_at IS NOT DISTINCT FROM OLD.disabled_at
      AND NEW.directory_disabled_at IS NOT DISTINCT FROM OLD.directory_disabled_at
      AND NOT (OLD.administrator_since IS NOT NULL AND NEW.administrator_since IS NULL) THEN
      RETURN NEW;
    END IF;
    notify_id := NEW.user_id; targets := ARRAY[notify_id];
    IF NEW.disabled_at IS NOT NULL OR NEW.directory_disabled_at IS NOT NULL THEN DELETE FROM auth.session WHERE user_id = notify_id; END IF;
  ELSE
    IF TG_OP = 'UPDATE' AND NEW.role = OLD.role AND NEW.manage_project = OLD.manage_project THEN RETURN NEW; END IF;
    notify_id := COALESCE(NEW.user_id, OLD.user_id); targets := ARRAY[notify_id];
  END IF;
  IF targets IS NOT NULL AND cardinality(targets) > 0 THEN
    WITH locked AS (SELECT user_id FROM kabiro.account_access WHERE user_id = ANY(targets) ORDER BY user_id FOR NO KEY UPDATE SKIP LOCKED),
    bumped AS (
      UPDATE kabiro.account_access a
      SET revocation = jsonb_build_object('state','pending','version',COALESCE((a.revocation->>'version')::bigint,0)+1,'processedVersion',COALESCE((a.revocation->>'processedVersion')::bigint,0),'updatedAt',now()::text,'completedAt',NULL)
      FROM locked WHERE a.user_id = locked.user_id RETURNING a.user_id
    )
    SELECT ARRAY(SELECT user_id FROM bumped) INTO updated;
    SELECT ARRAY(SELECT u FROM unnest(targets) AS u WHERE NOT (u = ANY(COALESCE(updated, ARRAY[]::uuid[])))) INTO skipped;
    IF skipped IS NOT NULL AND cardinality(skipped) > 0 THEN
      INSERT INTO kabiro.installation_setting(key,state,payload,updated_at)
      SELECT 'access_revocation_deferred','pending',jsonb_object_agg(u::text,1),now() FROM unnest(skipped) AS u
      ON CONFLICT(key) DO UPDATE SET state = 'pending', updated_at = now(),
        payload = kabiro.installation_setting.payload || (SELECT jsonb_object_agg(u::text,COALESCE((kabiro.installation_setting.payload->>u::text)::bigint,0)+1) FROM unnest(skipped) AS u);
    END IF;
  END IF;
  PERFORM pg_notify('kabiro_access_revoked', notify_id::text);
  RETURN COALESCE(NEW, OLD);
END $$;

CREATE FUNCTION kabiro.initialize_account_access() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN INSERT INTO kabiro.account_access(user_id) VALUES (NEW.id); RETURN NEW; END $$;
