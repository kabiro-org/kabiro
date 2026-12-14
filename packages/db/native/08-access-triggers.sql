-- Access routines and triggers. Run after all Drizzle tables, indexes and foreign keys.

CREATE FUNCTION kabiro.initialize_account_access() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN INSERT INTO kabiro.account_access(user_id) VALUES (NEW.id); RETURN NEW; END $$;

CREATE TRIGGER initialize_account_access AFTER INSERT ON auth."user" FOR EACH ROW EXECUTE FUNCTION kabiro.initialize_account_access();
