-- Delivery triggers. Run after all Drizzle tables, indexes and foreign keys.

CREATE TRIGGER delivery_approval_immutable BEFORE DELETE OR UPDATE ON kabiro.delivery_approval FOR EACH ROW EXECUTE FUNCTION kabiro.reject_mutation();
