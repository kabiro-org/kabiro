-- Projections triggers. Run after all Drizzle tables, indexes and foreign keys.

-- Core read invalidation triggers (lock-free pg_notify via kabiro.invalidate_kabiro_reads).
CREATE CONSTRAINT TRIGGER read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.account_access DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_kabiro_reads();
CREATE CONSTRAINT TRIGGER read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.agent_turn DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_kabiro_reads('conversation');
CREATE CONSTRAINT TRIGGER read_version AFTER INSERT ON kabiro.audit_event DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.kind = 'tickets.responsibility_event' AND NEW.scope_type = 'ticket') EXECUTE FUNCTION kabiro.invalidate_kabiro_reads();
CREATE CONSTRAINT TRIGGER read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.candidate_review DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_kabiro_reads('lifecycle');
CREATE CONSTRAINT TRIGGER read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.change DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_kabiro_reads('lifecycle');
CREATE CONSTRAINT TRIGGER read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.conversation_context DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_kabiro_reads('conversation');
CREATE CONSTRAINT TRIGGER read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.conversation_entry DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_kabiro_reads('conversation');
CREATE CONSTRAINT TRIGGER read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.epic DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_kabiro_reads();
CREATE CONSTRAINT TRIGGER read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.inbox_receipt DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_kabiro_reads();
CREATE CONSTRAINT TRIGGER read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.knowledge_page DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_kabiro_reads();
CREATE CONSTRAINT TRIGGER read_version AFTER INSERT OR DELETE ON kabiro.knowledge_revision DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_kabiro_reads();
CREATE CONSTRAINT TRIGGER read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.monitoring_incident DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_kabiro_reads();
CREATE CONSTRAINT TRIGGER read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.project DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_kabiro_reads();
CREATE CONSTRAINT TRIGGER read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.project_membership DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_kabiro_reads();
CREATE CONSTRAINT TRIGGER read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.requirement_revision DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_kabiro_reads('conversation');
CREATE CONSTRAINT TRIGGER read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.review_feedback DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_kabiro_reads('lifecycle');
CREATE CONSTRAINT TRIGGER read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.review_media DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_kabiro_reads('lifecycle');
CREATE CONSTRAINT TRIGGER read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.review_message DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_kabiro_reads('lifecycle');
CREATE CONSTRAINT TRIGGER read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.runtime_attempt DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_kabiro_reads('lifecycle');
CREATE CONSTRAINT TRIGGER read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.ticket DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_kabiro_reads('conversation');
CREATE CONSTRAINT TRIGGER read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.ticket_conversation DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_kabiro_reads('conversation');
CREATE CONSTRAINT TRIGGER read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.ticket_dependency DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_kabiro_reads();
CREATE CONSTRAINT TRIGGER read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.ticket_follower DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_kabiro_reads();
CREATE CONSTRAINT TRIGGER read_version AFTER INSERT OR DELETE ON kabiro.ticket_revision DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_kabiro_reads('conversation');
CREATE CONSTRAINT TRIGGER read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.verification DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_kabiro_reads('lifecycle');

-- Studio, settings and personal-coding SSE invalidation triggers (lock-free pg_notify via kabiro.invalidate_settings_reads).
CREATE CONSTRAINT TRIGGER settings_read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.deploy_promotion DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_settings_reads('system');
CREATE CONSTRAINT TRIGGER settings_read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.deploy_target DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_settings_reads('system');
CREATE CONSTRAINT TRIGGER settings_read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.library_choice DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_settings_reads();
CREATE CONSTRAINT TRIGGER settings_read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.library_item DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_settings_reads();
CREATE CONSTRAINT TRIGGER settings_read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.library_revision DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_settings_reads();
CREATE CONSTRAINT TRIGGER settings_read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.monitoring_hook DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_settings_reads('inbox','agents','system','inputs');
CREATE CONSTRAINT TRIGGER settings_read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.project_agent DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_settings_reads('agents','system');
CREATE CONSTRAINT TRIGGER settings_read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.project_agent_eval DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_settings_reads('agents');
CREATE CONSTRAINT TRIGGER settings_read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.project_agent_run DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_settings_reads('agents','prod:system','prod:inputs');
CREATE CONSTRAINT TRIGGER settings_read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.project_release DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_settings_reads('system','releases');
CREATE CONSTRAINT TRIGGER settings_read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.workspace_coding_session DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_settings_reads();
