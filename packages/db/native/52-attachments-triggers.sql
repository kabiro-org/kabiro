-- Attachments triggers. Run after all Drizzle tables, indexes and foreign keys.

CREATE TRIGGER attachment_identity BEFORE UPDATE ON kabiro.attachment FOR EACH ROW EXECUTE FUNCTION kabiro.protect_attachment_identity();

CREATE TRIGGER attachment_reference_immutable BEFORE DELETE OR UPDATE ON kabiro.attachment_reference FOR EACH ROW EXECUTE FUNCTION kabiro.reject_mutation();

CREATE TRIGGER conversation_attachments AFTER INSERT ON kabiro.conversation_entry FOR EACH ROW EXECUTE FUNCTION kabiro.bind_authored_attachments();

CREATE TRIGGER feedback_attachments AFTER INSERT ON kabiro.audit_event FOR EACH ROW WHEN (NEW.kind = 'review.feedback_message') EXECUTE FUNCTION kabiro.bind_authored_attachments();

CREATE TRIGGER knowledge_attachments AFTER INSERT ON kabiro.knowledge_revision FOR EACH ROW EXECUTE FUNCTION kabiro.bind_authored_attachments();

CREATE TRIGGER requirement_attachments AFTER INSERT ON kabiro.requirement_revision FOR EACH ROW EXECUTE FUNCTION kabiro.bind_authored_attachments();

CREATE TRIGGER ticket_attachments AFTER INSERT ON kabiro.ticket FOR EACH ROW EXECUTE FUNCTION kabiro.bind_authored_attachments();

CREATE TRIGGER ticket_document_attachments AFTER INSERT ON kabiro.ticket_document_revision FOR EACH ROW EXECUTE FUNCTION kabiro.bind_authored_attachments();
