-- Usage triggers. Run after all Drizzle tables, indexes and foreign keys.

CREATE TRIGGER guard_usage_entry BEFORE UPDATE ON kabiro.usage_entry FOR EACH ROW EXECUTE FUNCTION kabiro.reject_mutation();
