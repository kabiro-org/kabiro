-- Learning triggers. Run after all Drizzle tables, indexes and foreign keys.

CREATE TRIGGER learning_case_guard BEFORE UPDATE ON kabiro.learning_case FOR EACH ROW EXECUTE FUNCTION kabiro.guard_learning_record();

CREATE TRIGGER learning_proposal_guard BEFORE UPDATE ON kabiro.learning_proposal FOR EACH ROW EXECUTE FUNCTION kabiro.guard_learning_record();

CREATE TRIGGER learning_review_guard BEFORE UPDATE ON kabiro.learning_review FOR EACH ROW EXECUTE FUNCTION kabiro.guard_learning_record();
