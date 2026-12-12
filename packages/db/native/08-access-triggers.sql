-- Access triggers. Run after all Drizzle tables, indexes and foreign keys.

CREATE TRIGGER check_session_access BEFORE INSERT OR UPDATE ON auth.session FOR EACH ROW EXECUTE FUNCTION kabiro.check_session_access();
CREATE TRIGGER initialize_account_access AFTER INSERT ON auth."user" FOR EACH ROW EXECUTE FUNCTION kabiro.initialize_account_access();
