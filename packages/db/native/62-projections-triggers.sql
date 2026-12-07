-- Projections triggers. Run after all Drizzle tables, indexes and foreign keys.

-- Core read invalidation triggers (lock-free pg_notify via kabiro.invalidate_kabiro_reads).
CREATE CONSTRAINT TRIGGER read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.account_access DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_kabiro_reads();
CREATE CONSTRAINT TRIGGER read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.agent_turn DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_kabiro_reads();
CREATE CONSTRAINT TRIGGER read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.agent_turn_coding_pause DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_kabiro_reads();
CREATE CONSTRAINT TRIGGER read_version AFTER INSERT ON kabiro.audit_event DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN ((NEW.kind = 'tickets.responsibility_event' AND NEW.scope_type = 'ticket') OR (NEW.kind = 'access.change_editing_decision' AND NEW.scope_type = 'change')) EXECUTE FUNCTION kabiro.invalidate_kabiro_reads();
CREATE CONSTRAINT TRIGGER read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.candidate_review DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_kabiro_reads();
CREATE CONSTRAINT TRIGGER read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.change DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_kabiro_reads();
CREATE CONSTRAINT TRIGGER read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.change_agent_session DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_kabiro_reads();
CREATE CONSTRAINT TRIGGER read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.change_editing_request DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_kabiro_reads();
CREATE CONSTRAINT TRIGGER read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.change_writer DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_kabiro_reads();
CREATE CONSTRAINT TRIGGER read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.conversation_context DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_kabiro_reads();
CREATE CONSTRAINT TRIGGER read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.conversation_entry DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_kabiro_reads();
CREATE CONSTRAINT TRIGGER read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.delivery_approval DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_kabiro_reads();
CREATE CONSTRAINT TRIGGER read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.inbox_receipt DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_kabiro_reads();
CREATE CONSTRAINT TRIGGER read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.knowledge_page DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_kabiro_reads();
CREATE CONSTRAINT TRIGGER read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.monitoring_hook DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_kabiro_reads();
CREATE CONSTRAINT TRIGGER read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.monitoring_incident DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_kabiro_reads();
CREATE CONSTRAINT TRIGGER read_version_write AFTER INSERT OR UPDATE ON kabiro.operation DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.kind IN ('delivery.merge','delivery.pull_request','knowledge.generation','tickets.implementation_order')) EXECUTE FUNCTION kabiro.invalidate_kabiro_reads();
CREATE CONSTRAINT TRIGGER read_version_delete AFTER DELETE ON kabiro.operation DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (OLD.kind IN ('delivery.merge','delivery.pull_request','knowledge.generation','tickets.implementation_order')) EXECUTE FUNCTION kabiro.invalidate_kabiro_reads();
CREATE CONSTRAINT TRIGGER read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.project DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_kabiro_reads();
CREATE CONSTRAINT TRIGGER read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.project_membership DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_kabiro_reads();
CREATE CONSTRAINT TRIGGER read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.requirement_approval DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_kabiro_reads();
CREATE CONSTRAINT TRIGGER read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.requirement_revision DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_kabiro_reads();
CREATE CONSTRAINT TRIGGER read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.review_feedback DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_kabiro_reads();
CREATE CONSTRAINT TRIGGER read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.review_media DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_kabiro_reads();
CREATE CONSTRAINT TRIGGER read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.review_message DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_kabiro_reads();
CREATE CONSTRAINT TRIGGER read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.review_scenario DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_kabiro_reads();
CREATE CONSTRAINT TRIGGER read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.runtime_attempt DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_kabiro_reads();
CREATE CONSTRAINT TRIGGER read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.staging_promotion DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_kabiro_reads();
CREATE CONSTRAINT TRIGGER read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.technical_design_revision DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_kabiro_reads();
CREATE CONSTRAINT TRIGGER read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.ticket DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_kabiro_reads();
CREATE CONSTRAINT TRIGGER read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.ticket_conversation DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_kabiro_reads();
CREATE CONSTRAINT TRIGGER read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.ticket_document_revision DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_kabiro_reads();
CREATE CONSTRAINT TRIGGER read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.ticket_follower DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_kabiro_reads();
CREATE CONSTRAINT TRIGGER read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.verification DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_kabiro_reads();

-- Settings/system/agents invalidation triggers (via kabiro.invalidate_settings_reads).
CREATE CONSTRAINT TRIGGER settings_read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.deploy_promotion DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_settings_reads();
CREATE CONSTRAINT TRIGGER settings_read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.deploy_target DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_settings_reads();
CREATE CONSTRAINT TRIGGER settings_read_version_mcp_choice AFTER INSERT OR DELETE OR UPDATE ON kabiro.mcp_choice DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_settings_reads();
CREATE CONSTRAINT TRIGGER settings_read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.mcp_connection DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_settings_reads();
CREATE CONSTRAINT TRIGGER settings_read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.mcp_library DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_settings_reads();
CREATE CONSTRAINT TRIGGER settings_read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.mcp_revision DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_settings_reads();
CREATE CONSTRAINT TRIGGER settings_read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.monitoring_hook DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_settings_reads();
CREATE CONSTRAINT TRIGGER settings_read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.monitoring_incident DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_settings_reads();
CREATE CONSTRAINT TRIGGER settings_read_version_write AFTER INSERT OR UPDATE ON kabiro.operation DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.kind IN ('releases.attempt','project.setup_inspection')) EXECUTE FUNCTION kabiro.invalidate_settings_reads();
CREATE CONSTRAINT TRIGGER settings_read_version_delete AFTER DELETE ON kabiro.operation DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (OLD.kind IN ('releases.attempt','project.setup_inspection')) EXECUTE FUNCTION kabiro.invalidate_settings_reads();
CREATE CONSTRAINT TRIGGER settings_read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.project_agent DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_settings_reads();
CREATE CONSTRAINT TRIGGER settings_read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.project_agent_eval DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_settings_reads();
CREATE CONSTRAINT TRIGGER settings_read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.project_agent_run DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_settings_reads();
CREATE CONSTRAINT TRIGGER settings_read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.project_membership DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_settings_reads();
CREATE CONSTRAINT TRIGGER settings_read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.project_release DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_settings_reads();
CREATE CONSTRAINT TRIGGER settings_read_version_project_setup_readiness AFTER INSERT OR DELETE OR UPDATE ON kabiro.project_setup_readiness DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_settings_reads();
CREATE CONSTRAINT TRIGGER settings_read_version_release_access_grant AFTER INSERT OR DELETE OR UPDATE ON kabiro.release_access_grant DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_settings_reads();
CREATE CONSTRAINT TRIGGER settings_read_version AFTER INSERT OR DELETE OR UPDATE ON kabiro.workspace_coding_session DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kabiro.invalidate_settings_reads();
