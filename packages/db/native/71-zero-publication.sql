-- Run after all Drizzle tables. Only these nineteen relations belong to Zero replication.

CREATE PUBLICATION kabiro_zero_publication WITH (publish = 'insert, update, delete, truncate');

ALTER PUBLICATION kabiro_zero_publication ADD TABLE ONLY kabiro.candidate_review;

ALTER PUBLICATION kabiro_zero_publication ADD TABLE ONLY kabiro.change;

ALTER PUBLICATION kabiro_zero_publication ADD TABLE ONLY kabiro.conversation_entry;

ALTER PUBLICATION kabiro_zero_publication ADD TABLE ONLY kabiro.delivery_approval;

ALTER PUBLICATION kabiro_zero_publication ADD TABLE ONLY kabiro.development_workspace;

ALTER PUBLICATION kabiro_zero_publication ADD TABLE ONLY kabiro.epic;

ALTER PUBLICATION kabiro_zero_publication ADD TABLE ONLY kabiro.knowledge_page;

ALTER PUBLICATION kabiro_zero_publication ADD TABLE ONLY kabiro.knowledge_page_outline;

ALTER PUBLICATION kabiro_zero_publication ADD TABLE ONLY kabiro.project;

ALTER PUBLICATION kabiro_zero_publication ADD TABLE ONLY kabiro.project_membership;

ALTER PUBLICATION kabiro_zero_publication ADD TABLE ONLY kabiro.requirement_approval;

ALTER PUBLICATION kabiro_zero_publication ADD TABLE ONLY kabiro.requirement_revision;

ALTER PUBLICATION kabiro_zero_publication ADD TABLE ONLY kabiro.review_feedback;

ALTER PUBLICATION kabiro_zero_publication ADD TABLE ONLY kabiro.review_message;

ALTER PUBLICATION kabiro_zero_publication ADD TABLE ONLY kabiro.runtime_attempt;

ALTER PUBLICATION kabiro_zero_publication ADD TABLE ONLY kabiro.ticket;

ALTER PUBLICATION kabiro_zero_publication ADD TABLE ONLY kabiro.ticket_conversation;

ALTER PUBLICATION kabiro_zero_publication ADD TABLE ONLY kabiro.ticket_dependency;

ALTER PUBLICATION kabiro_zero_publication ADD TABLE ONLY kabiro.verification;
