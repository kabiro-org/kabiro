-- Verification triggers. Run after all Drizzle tables, indexes and foreign keys.

CREATE TRIGGER verification_job_binding BEFORE UPDATE ON kabiro.verification FOR EACH ROW EXECUTE FUNCTION kabiro.protect_verification_job_binding();
