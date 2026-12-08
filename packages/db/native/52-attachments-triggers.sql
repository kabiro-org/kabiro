-- Attachments triggers. Run after all Drizzle tables, indexes and foreign keys.

CREATE TRIGGER conversation_attachments AFTER INSERT ON kabiro.conversation_entry FOR EACH ROW EXECUTE FUNCTION kabiro.bind_authored_attachments();
CREATE TRIGGER feedback_attachments AFTER INSERT ON kabiro.review_message FOR EACH ROW EXECUTE FUNCTION kabiro.bind_authored_attachments();
CREATE TRIGGER knowledge_attachments AFTER INSERT ON kabiro.knowledge_revision FOR EACH ROW EXECUTE FUNCTION kabiro.bind_authored_attachments();
CREATE TRIGGER requirement_attachments AFTER INSERT ON kabiro.requirement_revision FOR EACH ROW EXECUTE FUNCTION kabiro.bind_authored_attachments();
CREATE TRIGGER ticket_attachments AFTER INSERT ON kabiro.ticket FOR EACH ROW EXECUTE FUNCTION kabiro.bind_authored_attachments();
CREATE TRIGGER ticket_revision_attachments AFTER INSERT ON kabiro.ticket_revision FOR EACH ROW WHEN (NEW.kind = 'document') EXECUTE FUNCTION kabiro.bind_authored_attachments();
