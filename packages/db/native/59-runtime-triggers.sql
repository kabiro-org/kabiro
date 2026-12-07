-- Runtime triggers. Run after all Drizzle tables, indexes and foreign keys.

CREATE TRIGGER runtime_attempt_identity_immutable BEFORE INSERT OR DELETE OR UPDATE ON kabiro.runtime_attempt FOR EACH ROW EXECUTE FUNCTION kabiro.protect_runtime_attempt_identity();

CREATE TRIGGER runtime_environment_intent_immutable BEFORE UPDATE ON kabiro.runtime_environment_intent FOR EACH ROW EXECUTE FUNCTION kabiro.reject_mutation();

CREATE TRIGGER substrate_source_identity BEFORE INSERT OR DELETE OR UPDATE ON kabiro.substrate_source FOR EACH ROW EXECUTE FUNCTION kabiro.protect_substrate_source();

CREATE TRIGGER substrate_provision_identity BEFORE INSERT OR DELETE OR UPDATE ON kabiro.substrate_provision FOR EACH ROW EXECUTE FUNCTION kabiro.protect_substrate_provision();
