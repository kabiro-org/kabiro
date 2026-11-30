-- Delivery triggers. Run after all Drizzle tables, indexes and foreign keys.

CREATE TRIGGER candidate_review_guard BEFORE UPDATE ON kabiro.candidate_review FOR EACH ROW EXECUTE FUNCTION kabiro.guard_candidate_review();

CREATE TRIGGER delivery_approval_immutable BEFORE DELETE OR UPDATE ON kabiro.delivery_approval FOR EACH ROW EXECUTE FUNCTION kabiro.reject_mutation();

CREATE TRIGGER monitoring_policy_immutable BEFORE DELETE OR UPDATE ON kabiro.monitoring_policy FOR EACH ROW EXECUTE FUNCTION kabiro.reject_mutation();

CREATE TRIGGER project_release_identity BEFORE UPDATE ON kabiro.project_release FOR EACH ROW EXECUTE FUNCTION kabiro.protect_project_release_identity();
