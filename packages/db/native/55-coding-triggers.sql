-- Coding triggers. Run after all Drizzle tables, indexes and foreign keys.

CREATE TRIGGER initialize_change_writer AFTER INSERT ON kabiro.change FOR EACH ROW EXECUTE FUNCTION kabiro.initialize_change_writer();
