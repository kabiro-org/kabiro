-- Conversation triggers. Run after all Drizzle tables, indexes and foreign keys.

CREATE TRIGGER conversation_entry_no_update BEFORE DELETE OR UPDATE ON kabiro.conversation_entry FOR EACH ROW EXECUTE FUNCTION kabiro.prevent_conversation_entry_mutation();
