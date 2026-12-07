-- Inputs triggers. Run after all Drizzle tables, indexes and foreign keys.

CREATE TRIGGER mcp_revision_immutable BEFORE DELETE OR UPDATE ON kabiro.mcp_revision FOR EACH ROW EXECUTE FUNCTION kabiro.reject_mutation();

CREATE TRIGGER model_connection_version_immutable BEFORE DELETE OR UPDATE ON kabiro.model_connection_version FOR EACH ROW EXECUTE FUNCTION kabiro.reject_mutation();
