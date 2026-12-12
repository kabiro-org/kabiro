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

CREATE FUNCTION kabiro.initialize_account_access() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN INSERT INTO kabiro.account_access(user_id) VALUES (NEW.id); RETURN NEW; END $$;
