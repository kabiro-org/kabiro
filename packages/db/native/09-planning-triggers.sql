-- Planning triggers. Run after all Drizzle tables, indexes and foreign keys.

CREATE TRIGGER epic_hierarchy_guard BEFORE INSERT OR UPDATE OF id, project_id, parent_id ON kabiro.epic FOR EACH ROW EXECUTE FUNCTION kabiro.guard_tree_hierarchy('Epic', 'Epic hierarchy');
CREATE TRIGGER knowledge_hierarchy_guard BEFORE INSERT OR UPDATE OF id, project_id, parent_id ON kabiro.knowledge_page FOR EACH ROW EXECUTE FUNCTION kabiro.guard_tree_hierarchy('Wiki page', 'Wiki pages');
CREATE TRIGGER ticket_dependency_guard BEFORE INSERT OR UPDATE ON kabiro.ticket_dependency FOR EACH ROW EXECUTE FUNCTION kabiro.guard_ticket_dependency();
