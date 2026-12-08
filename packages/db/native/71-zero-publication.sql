-- Run after all Drizzle tables. Only these seven truly rendered relations belong to Zero replication,
-- each with an explicit PostgreSQL 15+ column list matching packages/zero-schema/src/projection.ts 1:1.

CREATE PUBLICATION kabiro_zero_publication WITH (publish = 'insert, update, delete, truncate');
ALTER PUBLICATION kabiro_zero_publication ADD TABLE ONLY kabiro.epic (id, project_id, parent_id, title, description, version, created_by, created_at, updated_at);
ALTER PUBLICATION kabiro_zero_publication ADD TABLE ONLY kabiro.knowledge_page (id, project_id, slug, title, parent_id, sort_order, icon, metadata_version, state, version, current_revision_id, created_at, updated_at);
ALTER PUBLICATION kabiro_zero_publication ADD TABLE ONLY kabiro.knowledge_revision (id, page_id, ordinal, title, body, created_at);
ALTER PUBLICATION kabiro_zero_publication ADD TABLE ONLY kabiro.project (id, slug, name, desktop_background_key, repository_url, default_branch, actor_template_path, created_at, updated_at);
ALTER PUBLICATION kabiro_zero_publication ADD TABLE ONLY kabiro.project_membership (project_id, user_id, role, manage_project);
ALTER PUBLICATION kabiro_zero_publication ADD TABLE ONLY kabiro.ticket (id, project_id, epic_id, title, description, state, version, created_by, created_at, updated_at, trashed_at, converted_to_epic_id, responsible_user_id, trash_stop_pending, trash_error, requirement_approval_id, approved_requirement_revision_id, approved_technical_design_revision_id, requirement_approved_by, requirement_approved_at, approved_monitoring_incident_id, approved_monitoring_policy_id);
ALTER PUBLICATION kabiro_zero_publication ADD TABLE ONLY kabiro.ticket_dependency (project_id, ticket_id, prerequisite_id, created_by, created_at);
