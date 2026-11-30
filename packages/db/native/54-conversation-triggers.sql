-- Conversation triggers. Run after all Drizzle tables, indexes and foreign keys.

CREATE TRIGGER conversation_context_identity BEFORE UPDATE ON kabiro.conversation_context FOR EACH ROW EXECUTE FUNCTION kabiro.guard_immutable_columns('Conversation identity and archived history are immutable', 'lock-on:archived_session', 'archived_session', 'transcript');

CREATE TRIGGER conversation_entry_no_update BEFORE DELETE OR UPDATE ON kabiro.conversation_entry FOR EACH ROW EXECUTE FUNCTION kabiro.prevent_conversation_entry_mutation();
