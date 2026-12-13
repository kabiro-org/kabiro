-- Access routines. Run before Drizzle tables, with check_function_bodies disabled.

CREATE FUNCTION kabiro.initialize_account_access() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN INSERT INTO kabiro.account_access(user_id) VALUES (NEW.id); RETURN NEW; END $$;
