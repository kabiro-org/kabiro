-- Access triggers. Run after all Drizzle tables, indexes and foreign keys.

CREATE TRIGGER initialize_account_access AFTER INSERT ON auth."user" FOR EACH ROW EXECUTE FUNCTION kabiro.initialize_account_access();
