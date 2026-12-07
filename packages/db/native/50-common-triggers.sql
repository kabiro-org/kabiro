-- Common triggers. Run after all Drizzle tables, indexes and foreign keys.

CREATE TRIGGER agent_untrashed_ticket BEFORE INSERT ON kabiro.agent_turn FOR EACH ROW EXECUTE FUNCTION kabiro.require_untrashed_ticket();

CREATE TRIGGER audit_event_immutable BEFORE UPDATE OR DELETE ON kabiro.audit_event FOR EACH ROW EXECUTE FUNCTION kabiro.reject_mutation();

CREATE TRIGGER guard_operation BEFORE INSERT ON kabiro.operation FOR EACH ROW WHEN (NEW.kind IN ('project.setup_inspection', 'knowledge.generation')) EXECUTE FUNCTION kabiro.guard_operation();

CREATE TRIGGER installation_admission BEFORE INSERT ON kabiro.agent_turn FOR EACH ROW EXECUTE FUNCTION kabiro.require_installation_admission();

CREATE TRIGGER runtime_untrashed_ticket BEFORE INSERT ON kabiro.runtime_attempt FOR EACH ROW EXECUTE FUNCTION kabiro.require_untrashed_ticket();
